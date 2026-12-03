import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQueueAdd = vi.fn();
const mockRunSync = vi.fn();

let capturedProcessor: ((job: unknown) => Promise<unknown>) | null = null;

class FakeQueue {
  add = mockQueueAdd;
  close = vi.fn().mockResolvedValue(undefined);
  removeJobScheduler = vi.fn().mockResolvedValue(true);
  constructor(
    public name: string,
    public opts: unknown,
  ) {}
}

class FakeWorker {
  close = vi.fn().mockResolvedValue(undefined);
  on = vi.fn();
  constructor(
    public name: string,
    processor: (job: unknown) => Promise<unknown>,
    public opts: unknown,
  ) {
    capturedProcessor = processor;
  }
}

class FakeUnrecoverableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnrecoverableError';
  }
}

vi.mock('bullmq', () => ({
  Queue: FakeQueue,
  Worker: FakeWorker,
  UnrecoverableError: FakeUnrecoverableError,
}));

vi.mock('../../../config.js', () => ({
  env: { REDIS_URL: 'redis://localhost:6379' },
}));

vi.mock('../../../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('./sync.js', () => ({ runSync: mockRunSync }));

async function processJob(error: unknown) {
  mockRunSync.mockRejectedValueOnce(error);
  const { initSyncWorker } = await import('./worker.js');
  initSyncWorker();

  return capturedProcessor!({ id: 'job-1', data: { connectionId: 7, trigger: 'manual' } })
    .then(() => null)
    .catch((e: Error) => e);
}

describe('plaid sync worker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedProcessor = null;
    vi.resetModules();
  });

  it('owns its own queue, so a job cannot land on another provider', async () => {
    const { SYNC_QUEUE_NAME, enqueueSyncJob } = await import('./worker.js');
    await enqueueSyncJob(42, 'manual');

    expect(SYNC_QUEUE_NAME).toBe('plaid-sync');
    expect(mockQueueAdd).toHaveBeenCalledWith(
      'plaid-manual-42',
      { connectionId: 42, trigger: 'manual' },
      expect.objectContaining({ attempts: 3 }),
    );
  });

  // Plaid has no refresh token to try first, so this is terminal where the
  // accounting connectors would retry: only the owner re-running Link fixes it.
  it('stops retrying once the bank needs Link run again', async () => {
    const { PlaidItemLoginRequiredError } = await import('./errors.js');
    const caught = await processJob(new PlaidItemLoginRequiredError());

    expect(caught).toBeInstanceOf(FakeUnrecoverableError);
    expect(caught?.message).toContain('re-authorized');
  });

  it('stops retrying a deleted connection', async () => {
    const { PlaidConnectionNotFoundError } = await import('./errors.js');
    const caught = await processJob(new PlaidConnectionNotFoundError(7));

    expect(caught).toBeInstanceOf(FakeUnrecoverableError);
    expect(caught?.message).toContain('Connection 7 not found');
  });

  // Deliberately absent from the terminal list. An invalidated cursor recovers
  // by discarding it and starting over, which is runSync's job on the retry, so
  // calling it terminal here would kill a connection that can heal itself.
  it('leaves an invalidated cursor retryable', async () => {
    const { PlaidCursorInvalidError } = await import('./errors.js');
    const err = new PlaidCursorInvalidError();
    const caught = await processJob(err);

    expect(caught).toBe(err);
    expect(caught).not.toBeInstanceOf(FakeUnrecoverableError);
  });

  it('lets a rate limit through unchanged so the backoff gets it', async () => {
    const { PlaidRetryableError } = await import('./errors.js');
    const err = new PlaidRetryableError('rate limited', 429, 'RATE_LIMIT');
    const caught = await processJob(err);

    expect(caught).toBe(err);
  });
});
