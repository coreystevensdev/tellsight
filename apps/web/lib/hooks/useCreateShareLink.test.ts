import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

vi.mock('@/lib/analytics', () => ({
  trackClientEvent: vi.fn(),
}));

import { useCreateShareLink } from './useCreateShareLink';
import { trackClientEvent } from '@/lib/analytics';

const mockWriteText = vi.fn().mockResolvedValue(undefined);
Object.assign(navigator, { clipboard: { writeText: mockWriteText } });

beforeEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('useCreateShareLink', () => {
  it('starts in idle state with no URL', () => {
    const { result } = renderHook(() => useCreateShareLink());

    expect(result.current.status).toBe('idle');
    expect(result.current.shareUrl).toBeNull();
  });

  it('creates a share link, copies to clipboard, and transitions to done', async () => {
    const shareData = { url: 'http://localhost:3000/share/abc123', token: 'abc123', expiresAt: '2026-04-24' };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: shareData }),
    } as Response);

    const { result } = renderHook(() => useCreateShareLink());

    await act(async () => {
      await result.current.createLink(5);
    });

    expect(result.current.status).toBe('done');
    expect(result.current.shareUrl).toBe(shareData.url);
    expect(mockWriteText).toHaveBeenCalledWith(shareData.url);
  });

  it('calls POST /api/shares with correct body', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { url: 'http://x/share/t' } }),
    } as Response);

    const { result } = renderHook(() => useCreateShareLink());

    await act(async () => {
      await result.current.createLink(7);
    });

    expect(fetchSpy).toHaveBeenCalledWith('/api/shares', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ datasetId: 7 }),
    }));
  });

  it('renews a session whose 15 minutes are up and still makes the link', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ data: { url: 'http://x/share/t' } }));

    const { result } = renderHook(() => useCreateShareLink());

    await act(async () => {
      await result.current.createLink(5);
    });

    expect(result.current.shareUrl).toBe('http://x/share/t');
    expect(fetchSpy.mock.calls[1]![0]).toBe('/api/auth/refresh');
  });

  it('fires SHARE_LINK_CREATED analytics event on success', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { url: 'http://x/share/t' } }),
    } as Response);

    const { result } = renderHook(() => useCreateShareLink());

    await act(async () => {
      await result.current.createLink(5);
    });

    expect(trackClientEvent).toHaveBeenCalledWith('share_link.created', { datasetId: 5 });
  });

  it('still transitions to done and exposes URL when clipboard fails', async () => {
    mockWriteText.mockRejectedValueOnce(new Error('Clipboard permission denied'));
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { url: 'http://localhost:3000/share/abc' } }),
    } as Response);

    const { result } = renderHook(() => useCreateShareLink());

    await act(async () => {
      await result.current.createLink(5);
    });

    expect(result.current.status).toBe('done');
    expect(result.current.shareUrl).toBe('http://localhost:3000/share/abc');
    expect(result.current.clipboardFailed).toBe(true);
  });

  it('exposes error message from API on failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ error: { message: 'No cached summary' } }),
    } as Response);

    const { result } = renderHook(() => useCreateShareLink());

    await act(async () => {
      await result.current.createLink(5);
    });

    expect(result.current.status).toBe('error');
    expect(result.current.errorMsg).toBe('No cached summary');
  });

  it('transitions to error on API failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ error: { message: 'No summary' } }),
    } as Response);

    const { result } = renderHook(() => useCreateShareLink());

    await act(async () => {
      await result.current.createLink(5);
    });

    expect(result.current.status).toBe('error');
    expect(result.current.shareUrl).toBeNull();
  });

  it('transitions to error on network failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('Network error'));

    const { result } = renderHook(() => useCreateShareLink());

    await act(async () => {
      await result.current.createLink(5);
    });

    expect(result.current.status).toBe('error');
  });

  // ShareOptions shows "Link copied!" on this value alone.
  it('resolves true once the link is on the clipboard', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { url: 'http://x/share/t' } }),
    } as Response);

    const { result } = renderHook(() => useCreateShareLink());

    let copied: boolean | undefined;
    await act(async () => {
      copied = await result.current.createLink(5);
    });

    expect(copied).toBe(true);
  });

  it('resolves false when the link was created but the clipboard refused it', async () => {
    mockWriteText.mockRejectedValueOnce(new Error('Clipboard permission denied'));
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { url: 'http://x/share/t' } }),
    } as Response);

    const { result } = renderHook(() => useCreateShareLink());

    let copied: boolean | undefined;
    await act(async () => {
      copied = await result.current.createLink(5);
    });

    expect(copied).toBe(false);
  });

  it('resolves false when the request fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: () => Promise.resolve({ error: { message: 'Internal error' } }),
    } as Response);

    const { result } = renderHook(() => useCreateShareLink());

    let copied: boolean | undefined;
    await act(async () => {
      copied = await result.current.createLink(5);
    });

    expect(copied).toBe(false);
  });

  it('reports a lost session as signed_out rather than an error', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ error: { message: 'Missing access token' } }, { status: 401 }));

    const { result } = renderHook(() => useCreateShareLink());
    await act(async () => {
      await result.current.createLink(42);
    });

    expect(result.current.status).toBe('signed_out');
  });

  it('reports a dataset with no cached summary as no_summary rather than an error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: () =>
        Promise.resolve({
          error: {
            code: 'SUMMARY_NOT_CACHED',
            message: 'Generate an AI summary first, no cached summary exists for this dataset',
          },
        }),
    } as Response);

    const { result } = renderHook(() => useCreateShareLink());

    let copied: boolean | undefined;
    await act(async () => {
      copied = await result.current.createLink(5);
    });

    expect(result.current.status).toBe('no_summary');
    expect(result.current.shareUrl).toBeNull();
    expect(copied).toBe(false);
  });

  it('forgets a failed request along with its message', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: () => Promise.resolve({ error: { message: 'Internal error' } }),
    } as Response);

    const { result } = renderHook(() => useCreateShareLink());
    await act(async () => {
      await result.current.createLink(5);
    });

    act(() => result.current.forgetLink());

    expect(result.current.status).toBe('idle');
    expect(result.current.errorMsg).toBeNull();
  });

  it.each([
    ['takes', null],
    ['refuses', new Error('Clipboard permission denied')],
  ])('stays forgotten when the clipboard %s the link after a forget', async (_, refusal) => {
    const write = Promise.withResolvers<void>();
    mockWriteText.mockReturnValueOnce(write.promise);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { url: 'http://x/share/t' } }),
    } as Response);

    const { result } = renderHook(() => useCreateShareLink());
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = result.current.createLink(5);
      await vi.waitFor(() => expect(mockWriteText).toHaveBeenCalled());
    });

    act(() => result.current.forgetLink());
    let copied: boolean | undefined;
    await act(async () => {
      if (refusal) write.reject(refusal);
      else write.resolve();
      copied = await pending;
    });

    expect(copied).toBe(false);
    expect(result.current.status).toBe('idle');
    expect(result.current.shareUrl).toBeNull();
    expect(result.current.clipboardFailed).toBe(false);
  });
});
