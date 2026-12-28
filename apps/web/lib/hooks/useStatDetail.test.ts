import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useStatDetail } from './useStatDetail';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useStatDetail', () => {
  it('starts idle when datasetId or statId is null', () => {
    const { result } = renderHook(() => useStatDetail(null, null));
    expect(result.current.status).toBe('idle');
    expect(result.current.data).toBeNull();
  });

  it('transitions loading -> done on a successful fetch', async () => {
    const data = { statType: 'total', value: 100, detail: { kind: 'formula', expression: '$100', terms: [] } };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data }),
    } as Response);

    const { result } = renderHook(() => useStatDetail(1, '1:total:Sales:category'));

    expect(result.current.status).toBe('loading');

    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.data).toEqual(data);
    expect(result.current.error).toBeNull();
  });

  it('transitions loading -> error on a failed fetch', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: () => Promise.resolve({ error: { message: 'This citation is no longer available' } }),
    } as Response);

    const { result } = renderHook(() => useStatDetail(1, '1:total:Sales:category'));

    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.error).toBe('This citation is no longer available');
    expect(result.current.data).toBeNull();
  });

  it('encodes the statId before building the fetch URL', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: {} }),
    } as Response);

    renderHook(() => useStatDetail(1, '1:total:Travel/Meals:category'));

    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/ai-summaries/1/stats/1%3Atotal%3ATravel%2FMeals%3Acategory',
        expect.objectContaining({ credentials: 'include' }),
      ),
    );
  });

  // The access cookie lasts fifteen minutes, so anyone who reads for a while
  // before opening a source has let it lapse.
  it('renews a lapsed session instead of showing the refusal', async () => {
    const data = { statType: 'total', value: 100, detail: { kind: 'formula', expression: '$100', terms: [] } };
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: { message: 'Missing access token' } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ data: {} }))
      .mockResolvedValueOnce(Response.json({ data }));

    const { result } = renderHook(() => useStatDetail(1, '1:total:Sales:category'));

    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.data).toEqual(data);
    expect(fetchSpy.mock.calls[1]![0]).toBe('/api/auth/refresh');
  });

  it('says the session ended when it cannot be renewed', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(Response.json({ error: { message: 'Missing access token' } }, { status: 401 })),
    );

    const { result } = renderHook(() => useStatDetail(1, '1:total:Sales:category'));

    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.error).toBe('Your session ended. Sign in again to see where this figure comes from.');
  });

  it('keeps quiet about a request it cancelled itself', async () => {
    const data = { statType: 'total', value: 100, detail: { kind: 'formula', expression: '$100', terms: [] } };
    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            // jsdom's own signal.reason isn't an instance of the global DOMException.
            const aborted = new DOMException('The operation was aborted.', 'AbortError');
            init!.signal!.addEventListener('abort', () => setTimeout(() => reject(aborted), 20));
          }),
      )
      .mockResolvedValueOnce(Response.json({ data }));

    const { result, rerender } = renderHook(({ statId }) => useStatDetail(1, statId), {
      initialProps: { statId: 'a' },
    });
    rerender({ statId: 'b' });
    await waitFor(() => expect(result.current.status).toBe('done'));

    await act(() => new Promise((resolve) => setTimeout(resolve, 40)));
    expect(result.current).toEqual({ status: 'done', data, error: null });
  });

  it('cancels the stale request when the statId changes', async () => {
    const signals: AbortSignal[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      signals.push((init as RequestInit).signal!);
      return new Promise(() => {}); // never resolves, superseded by the next id
    });

    const { rerender } = renderHook(({ statId }) => useStatDetail(1, statId), {
      initialProps: { statId: 'a' },
    });

    rerender({ statId: 'b' });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
  });
});
