import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCookiesGet = vi.fn();
const mockCookiesToString = vi.fn();
const mockRedirect = vi.fn();
const mockApiServer = vi.fn();

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => mockCookiesGet(name),
    toString: () => mockCookiesToString(),
  }),
}));

vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    mockRedirect(url);
    throw new Error('NEXT_REDIRECT');
  },
}));

vi.mock('@/lib/api-server', () => ({
  apiServer: (...args: unknown[]) => mockApiServer(...args),
}));

vi.mock('./AlertRules', () => ({
  default: () => null,
}));

const { default: AlertRulesPage } = await import('./page');

interface RscNode {
  props: { initial: unknown[] | null; isOwner: boolean };
}

beforeEach(() => {
  mockCookiesGet.mockReset();
  mockCookiesToString.mockReset();
  mockRedirect.mockReset();
  mockApiServer.mockReset();
});

describe('AlertRulesPage (RSC)', () => {
  it('redirects to /login?redirect=/settings/alerts when access-token cookie is missing', async () => {
    mockCookiesGet.mockReturnValueOnce(undefined);

    await expect(AlertRulesPage()).rejects.toThrow('NEXT_REDIRECT');

    expect(mockRedirect).toHaveBeenCalledWith('/login?redirect=/settings/alerts');
    expect(mockApiServer).not.toHaveBeenCalled();
  });

  it('renders with server-fetched rules when the cookie is present', async () => {
    mockCookiesGet.mockReturnValueOnce({ value: 'jwt-abc' });
    mockCookiesToString.mockReturnValueOnce('access_token=jwt-abc');
    mockApiServer.mockResolvedValueOnce({
      data: [{ id: 1, kind: 'runway_runs_short', threshold: { months: 3 }, enabled: true, muteUntil: null, createdAt: '2026-07-01T00:00:00.000Z' }],
    });

    const tree = (await AlertRulesPage()) as unknown as RscNode;

    expect(mockApiServer).toHaveBeenCalledWith(
      '/org/alert-rules',
      expect.objectContaining({ cookies: 'access_token=jwt-abc' }),
    );
    expect(tree.props.initial).toHaveLength(1);
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it('tells the client the rules did not load when the upstream fetch throws', async () => {
    mockCookiesGet.mockReturnValueOnce({ value: 'jwt-abc' });
    mockCookiesToString.mockReturnValueOnce('access_token=jwt-abc');
    mockApiServer.mockRejectedValueOnce(new Error('upstream 502'));

    const tree = (await AlertRulesPage()) as unknown as RscNode;

    expect(tree.props.initial).toBeNull();
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  it.each([
    ['owner', true],
    ['member', false],
  ])('reads the %s role from the access token', async (role, isOwner) => {
    const claims = Buffer.from(JSON.stringify({ role })).toString('base64url');
    mockCookiesGet.mockReturnValueOnce({ value: `eyJhbGciOiJIUzI1NiJ9.${claims}.sig` });
    mockApiServer.mockResolvedValueOnce({ data: [] });

    const tree = (await AlertRulesPage()) as unknown as RscNode;

    expect(tree.props.isOwner).toBe(isOwner);
  });
});
