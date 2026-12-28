// @vitest-environment node

import { describe, it, expect, beforeEach, vi } from 'vitest';

// Most component tests replace this module with a stand-in, so they can't see it
// break.

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

interface ClientError {
  status: number;
  code: string | null;
  message: string;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Module state (refreshPromise) has to start clean for the de-dup tests.
async function freshClient() {
  vi.resetModules();
  return import('./api-client');
}

beforeEach(() => {
  fetchMock.mockReset();
});

describe('apiClient', () => {
  it('returns the parsed body and does not refresh on success', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: { id: 7 } }));
    const { apiClient } = await freshClient();

    await expect(apiClient('/datasets')).resolves.toEqual({ data: { id: 7 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends cookies and the JSON content type', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: null }));
    const { apiClient } = await freshClient();

    await apiClient('/datasets');

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/datasets');
    expect(init.credentials).toBe('include');
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/json' });
  });

  it('lets a caller override the content type', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: null }));
    const { apiClient } = await freshClient();

    await apiClient('/x', { headers: { 'Content-Type': 'text/csv' } });

    expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({ 'Content-Type': 'text/csv' });
  });
});

describe('apiClient 401 recovery', () => {
  it('refreshes and replays the original request', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ error: { code: 'AUTH', message: 'expired' } }, 401))
      .mockResolvedValueOnce(new Response(null, { status: 200 })) // the refresh
      .mockResolvedValueOnce(json({ data: { id: 7 } }));
    const { apiClient } = await freshClient();

    await expect(apiClient('/datasets')).resolves.toEqual({ data: { id: 7 } });

    const urls = fetchMock.mock.calls.map((c) => c[0]);
    expect(urls).toEqual(['/api/datasets', '/api/auth/refresh', '/api/datasets']);
  });

  it('replays with the original method and body, not a bare GET', async () => {
    fetchMock
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(json({ data: 'ok' }));
    const { apiClient } = await freshClient();

    await apiClient('/datasets', { method: 'POST', body: '{"name":"x"}' });

    const [, retryInit] = fetchMock.mock.calls[2]!;
    expect(retryInit.method).toBe('POST');
    expect(retryInit.body).toBe('{"name":"x"}');
  });

  it('replays the request after a 409, since another tab may have newer cookies', async () => {
    // Reading the 409 as a failed refresh is what logged people out.
    fetchMock
      .mockResolvedValueOnce(json({ error: { code: 'AUTH', message: 'expired' } }, 401))
      .mockResolvedValueOnce(json({ error: { code: 'REFRESH_RACE', message: 'raced' } }, 409))
      .mockResolvedValueOnce(json({ data: { id: 9 } }));
    const { apiClient } = await freshClient();

    await expect(apiClient('/datasets')).resolves.toEqual({ data: { id: 9 } });

    const urls = fetchMock.mock.calls.map((c) => c[0]);
    expect(urls).toEqual(['/api/datasets', '/api/auth/refresh', '/api/datasets']);
  });

  it('refreshes once and no more when the replay after a 409 fails too', async () => {
    // The replay still gets a 401 if the session was signed out. A loop here
    // would present the spent token until the API reads it as theft.
    fetchMock
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(json({ error: { code: 'REFRESH_RACE', message: 'raced' } }, 409))
      .mockResolvedValueOnce(json({ error: { code: 'AUTH', message: 'still expired' } }, 401));
    const { apiClient, ApiClientError } = await freshClient();

    await expect(apiClient('/datasets')).rejects.toThrow(ApiClientError);

    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes('/auth/refresh'))).toHaveLength(1);
  });

  it('throws the original 401 when the refresh fails', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ error: { code: 'AUTH_EXPIRED', message: 'expired' } }, 401))
      .mockResolvedValueOnce(new Response(null, { status: 401 })); // refresh rejected
    const { apiClient, ApiClientError } = await freshClient();

    const err = await apiClient('/datasets').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApiClientError);
    expect((err as InstanceType<typeof ApiClientError>).status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('treats a thrown refresh as a failed refresh rather than propagating it', async () => {
    fetchMock
      .mockResolvedValueOnce(json({}, 401))
      .mockRejectedValueOnce(new Error('network down'));
    const { apiClient, ApiClientError } = await freshClient();

    await expect(apiClient('/datasets')).rejects.toBeInstanceOf(ApiClientError);
  });

  // The original 401 would tell someone who is still signed in that they aren't.
  it.each([
    ['is rate limited', () => Promise.resolve(json({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } }, 429))],
    ['hits a server error', () => Promise.resolve(new Response('<html>502</html>', { status: 502 }))],
    ['never arrives', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('reports a passing problem, not a lost session, when the renewal %s', async (_label, renewal) => {
    fetchMock
      .mockResolvedValueOnce(json({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'expired' } }, 401))
      .mockImplementationOnce(renewal);
    const { apiClient } = await freshClient();

    const err = (await apiClient('/datasets').catch((e: unknown) => e)) as ClientError;

    expect(err.status).toBe(503);
    expect(err.message).toMatch(/wait a minute, then try again/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops waiting for a renewal that hangs, and sends no second one while it is out', async () => {
    vi.useFakeTimers();
    try {
      let answerRenewal!: (res: Response) => void;
      fetchMock.mockImplementation((url: string) =>
        url === '/api/auth/refresh'
          ? new Promise((resolve) => { answerRenewal = resolve; })
          : Promise.resolve(json({}, 401)),
      );
      const { fetchWithSession } = await freshClient();

      const first = fetchWithSession('/api/a');
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await first).status).toBe(503);

      const second = fetchWithSession('/api/b');
      await vi.advanceTimersByTimeAsync(0);
      fetchMock.mockImplementation(async () => json({ data: 'b' }));
      answerRenewal(json({}));

      expect(await (await second).json()).toEqual({ data: 'b' });
      expect(fetchMock.mock.calls.filter(([url]) => url === '/api/auth/refresh')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not refresh on a non-401 failure', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { code: 'BOOM', message: 'server' } }, 500));
    const { apiClient } = await freshClient();

    await expect(apiClient('/datasets')).rejects.toThrow('server');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // Without the shared promise, five widgets loading at once against an expired
  // access token would spend five of the ten refreshes a minute allows.
  it('collapses concurrent 401s into a single refresh', async () => {
    let refreshCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/refresh') {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return new Response(null, { status: 200 });
      }
      return refreshCalls > 0 ? json({ data: 'ok' }) : json({}, 401);
    });
    const { apiClient } = await freshClient();

    const results = await Promise.all([
      apiClient('/a'),
      apiClient('/b'),
      apiClient('/c'),
      apiClient('/d'),
      apiClient('/e'),
    ]);

    expect(refreshCalls).toBe(1);
    expect(results).toEqual(Array(5).fill({ data: 'ok' }));
  });

  // The shared promise has to be released afterwards, or the first refresh of
  // the session would be the only one that ever runs.
  it('refreshes again on a later, separate 401', async () => {
    fetchMock
      .mockResolvedValueOnce(json({}, 401)) // /a
      .mockResolvedValueOnce(new Response(null, { status: 200 })) // first refresh
      .mockResolvedValueOnce(json({ data: 'a' })) // /a replayed
      .mockResolvedValueOnce(json({}, 401)) // /b
      .mockResolvedValueOnce(new Response(null, { status: 200 })) // second refresh
      .mockResolvedValueOnce(json({ data: 'b' })); // /b replayed
    const { apiClient } = await freshClient();

    await expect(apiClient('/a')).resolves.toEqual({ data: 'a' });
    await expect(apiClient('/b')).resolves.toEqual({ data: 'b' });

    const refreshes = fetchMock.mock.calls.filter((c) => c[0] === '/api/auth/refresh');
    expect(refreshes).toHaveLength(2);
  });
});

describe('fetchWithSession', () => {
  it('renews the session and sends the same request again', async () => {
    fetchMock
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ data: 'second answer' }));
    const { fetchWithSession } = await freshClient();

    const res = await fetchWithSession('/api/account', { method: 'DELETE' });

    expect(await res.json()).toEqual({ data: 'second answer' });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/account', '/api/auth/refresh', '/api/account']);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/account', { method: 'DELETE' });
  });

  it('hands back the first answer, still unread, when the session cannot be renewed', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ error: { message: 'signed out' } }, 401))
      .mockResolvedValueOnce(json({}, 401));
    const { fetchWithSession } = await freshClient();

    const res = await fetchWithSession('/api/account');

    expect(await res.json()).toEqual({ error: { message: 'signed out' } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('apiClient error shaping', () => {
  it('lifts the code and message off the error envelope', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { code: 'RATE_LIMITED', message: 'slow down' } }, 429));
    const { apiClient } = await freshClient();

    const err = (await apiClient('/x').catch((e: unknown) => e)) as ClientError;

    expect(err.status).toBe(429);
    expect(err.code).toBe('RATE_LIMITED');
    expect(err.message).toBe('slow down');
  });

  // Gateway timeouts and proxy errors come back as HTML, so the parse has to
  // fail softly rather than replacing the status with a JSON syntax error.
  it('falls back to a readable message when the body is not JSON', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>502</html>', { status: 502 }));
    const { apiClient } = await freshClient();

    const err = (await apiClient('/x').catch((e: unknown) => e)) as ClientError;

    expect(err.status).toBe(502);
    expect(err.code).toBeNull();
    // Was "API error: 502". 41 call sites render err.message into the page, so
    // this string is read by a person; the status is still on the error.
    expect(err.message).toBe('The server could not complete that request.');
  });

  // A dropped connection, a DNS failure and a blocked request all reject fetch
  // with a TypeError. That used to escape apiClient untouched, and since the
  // call sites render `err instanceof Error ? err.message : ...`, the reader
  // got "Failed to fetch" where an explanation belonged.
  describe('network failure', () => {
    it('does not let the raw fetch TypeError reach the caller', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const { apiClient } = await freshClient();

      const err = (await apiClient('/x').catch((e: unknown) => e)) as ClientError;

      expect(err.message).not.toMatch(/failed to fetch/i);
      expect(err.message).toBe('Could not reach the server. Check your connection and try again.');
    });

    it('marks it so a caller can tell a network drop from a server reply', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const { apiClient } = await freshClient();

      const err = (await apiClient('/x').catch((e: unknown) => e)) as ClientError;

      expect(err.code).toBe('NETWORK_ERROR');
      expect(err.status).toBe(0);
    });

    // The retry after a silent refresh is a second fetch and can drop too.
    it('covers the post-refresh retry as well', async () => {
      fetchMock
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const { apiClient } = await freshClient();

      const err = (await apiClient('/x').catch((e: unknown) => e)) as ClientError;

      expect(err.code).toBe('NETWORK_ERROR');
    });
  });
});
