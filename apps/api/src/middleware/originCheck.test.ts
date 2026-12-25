import { describe, it, expect, vi } from 'vitest';
import type { Request, Response } from 'express';
import { AUTH } from 'shared/constants';

vi.mock('../config.js', () => ({ env: { APP_URL: 'https://app.example.com' } }));

const { originCheck } = await import('./originCheck.js');

const session = { [AUTH.COOKIE_NAMES.ACCESS_TOKEN]: 'token' };

function run(method: string, origin: string | undefined, cookies: Record<string, string> = session) {
  const next = vi.fn();
  const req = { method, headers: origin ? { origin } : {}, cookies } as unknown as Request;
  originCheck(req, {} as Response, next);
  return next;
}

describe('originCheck', () => {
  it('lets the app write to itself', () => {
    expect(run('POST', 'https://app.example.com')).toHaveBeenCalledOnce();
  });

  it.each(['https://other.example.com', 'https://evil.test', 'null'])(
    'refuses a signed-in write from %s',
    (origin) => {
      expect(() => run('POST', origin)).toThrow('Cross-origin request rejected');
    },
  );

  it('refuses when only the refresh cookie is present', () => {
    const cookies = { [AUTH.COOKIE_NAMES.REFRESH_TOKEN]: 'token' };
    expect(() => run('DELETE', 'https://evil.test', cookies)).toThrow('Cross-origin request rejected');
  });

  it('leaves reads alone', () => {
    expect(run('GET', 'https://evil.test')).toHaveBeenCalledOnce();
  });

  it('leaves callers without an Origin alone', () => {
    expect(run('POST', undefined)).toHaveBeenCalledOnce();
  });

  it('leaves anonymous writes alone', () => {
    expect(run('POST', 'https://evil.test', {})).toHaveBeenCalledOnce();
  });
});
