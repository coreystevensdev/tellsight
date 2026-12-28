import type { Server } from 'node:http';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mockAudit = vi.fn();
const mockDeleteAccount = vi.fn();

vi.mock('../services/audit/auditService.js', () => ({ audit: mockAudit }));
vi.mock('../services/auth/accountDeletion.js', () => ({ deleteAccount: mockDeleteAccount }));
vi.mock('../config.js', () => ({ env: { NODE_ENV: 'test' } }));
vi.mock('../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const express = (await import('express')).default;
const { accountRouter } = await import('./account.js');
const { errorHandler } = await import('../middleware/errorHandler.js');
const { ConflictError } = await import('../lib/appError.js');

let server: Server;
let accountUrl: string;

beforeAll(async () => {
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, { user: { sub: '1', org_id: 7, role: 'owner', isAdmin: false } });
    next();
  });
  app.use('/account', accountRouter);
  app.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  accountUrl = `http://127.0.0.1:${address.port}/account`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => vi.clearAllMocks());

describe('DELETE /account', () => {
  it('leaves no audit entry and keeps the session when the deletion is refused', async () => {
    mockDeleteAccount.mockRejectedValueOnce(new ConflictError('You are the only owner'));

    const res = await fetch(accountUrl, { method: 'DELETE' });

    expect(res.status).toBe(409);
    expect(mockAudit).not.toHaveBeenCalled();
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it('records the deletion against an org that outlives the account', async () => {
    mockDeleteAccount.mockResolvedValueOnce({ deletedOrgIds: [], leftOrgIds: [7] });

    const res = await fetch(accountUrl, { method: 'DELETE' });

    expect(res.status).toBe(200);
    // The user row is gone by now, so naming it would break the foreign key.
    expect(mockAudit).toHaveBeenCalledWith(expect.anything(), {
      orgId: 7,
      userId: null,
      action: 'account.deleted',
    });
  });

  it('writes nothing for an org that was deleted with the account', async () => {
    mockDeleteAccount.mockResolvedValueOnce({ deletedOrgIds: [7], leftOrgIds: [] });

    const res = await fetch(accountUrl, { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(mockAudit).not.toHaveBeenCalled();
  });
});
