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

// Four of these wiring modules exist and differ only in label, queue name and
// which errors they call terminal. Square's and QuickBooks' classifiers are
// tested through services/integrations/worker.test.ts; Xero's and Plaid's, the
// two connectors actually synced in production, had no test either side of the
// classifier.
async function processJob(error: unknown) {
  mockRunSync.mockRejectedValueOnce(error);
  const { initSyncWorker } = await import('./worker.js');
  initSyncWorker();

  return capturedProcessor!({ id: 'job-1', data: { connectionId: 7, trigger: 'manual' } })
    .then(() => null)
    .catch((e: Error) => e);
}

describe('xero sync worker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedProcessor = null;
    vi.resetModules();
  });

  it('owns its own queue, so a job cannot land on another provider', async () => {
    const { SYNC_QUEUE_NAME, enqueueSyncJob } = await import('./worker.js');
    await enqueueSyncJob(42, 'manual');

    expect(SYNC_QUEUE_NAME).toBe('xero-sync');
    expect(mockQueueAdd).toHaveBeenCalledWith(
      'xero-manual-42',
      { connectionId: 42, trigger: 'manual' },
      expect.objectContaining({ attempts: 3 }),
    );
  });

  it('stops retrying a revoked token', async () => {
    const { XeroTokenRevokedError } = await import('./errors.js');
    const caught = await processJob(new XeroTokenRevokedError());

    expect(caught).toBeInstanceOf(FakeUnrecoverableError);
    expect(caught?.message).toContain('Token revoked');
  });

  // The one Xero has that the other connectors do not. Consent on a practice
  // account leaves nothing to sync, and no number of retries changes which
  // tenant the owner picked.
  it('stops retrying when consent landed on no organisation tenant', async () => {
    const { XeroNoTenantError } = await import('./errors.js');
    const caught = await processJob(new XeroNoTenantError());

    expect(caught).toBeInstanceOf(FakeUnrecoverableError);
    expect(caught?.message).toContain('No Xero organisation');
  });

  it('stops retrying a deleted connection', async () => {
    const { XeroConnectionNotFoundError } = await import('./errors.js');
    const caught = await processJob(new XeroConnectionNotFoundError(7));

    expect(caught).toBeInstanceOf(FakeUnrecoverableError);
    expect(caught?.message).toContain('Connection 7 not found');
  });

  it('lets a rate limit through unchanged so the backoff gets it', async () => {
    const { XeroRetryableError } = await import('./errors.js');
    const err = new XeroRetryableError('rate limited', 429, undefined, 30);
    const caught = await processJob(err);

    expect(caught).toBe(err);
    expect(caught).not.toBeInstanceOf(FakeUnrecoverableError);
  });
});
