import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { stripAllDisplayTags } from 'shared/constants';
import { streamReducer, stripStatTags, stripCiteTags, stripDisplayTags, useAiStream, type StreamState } from './useAiStream';
import { parseSseLines, splitParagraphs, type StreamAction } from './aiStreamProtocol';

const idle: StreamState = {
  status: 'idle',
  text: '',
  rawText: '',
  metadata: null,
  error: null,
  code: null,
  retryable: false,
  retryCount: 0,
};

describe('streamReducer', () => {
  it('START transitions from idle to connecting', () => {
    const next = streamReducer(idle, { type: 'START' });
    expect(next.status).toBe('connecting');
    expect(next.text).toBe('');
    expect(next.error).toBeNull();
    expect(next.retryCount).toBe(0);
  });

  it('START with isRetry increments retryCount', () => {
    const error: StreamState = { ...idle, status: 'error', retryCount: 1 };
    const next = streamReducer(error, { type: 'START', isRetry: true });
    expect(next.status).toBe('connecting');
    expect(next.retryCount).toBe(2);
  });

  it('START without isRetry resets retryCount to 0', () => {
    const error: StreamState = { ...idle, status: 'error', retryCount: 2 };
    const next = streamReducer(error, { type: 'START' });
    expect(next.retryCount).toBe(0);
  });

  it('START clears previous text and error', () => {
    const timeout: StreamState = {
      ...idle,
      status: 'timeout',
      text: 'old partial',
      retryCount: 1,
    };
    const next = streamReducer(timeout, { type: 'START', isRetry: true });
    expect(next.text).toBe('');
    expect(next.error).toBeNull();
    expect(next.code).toBeNull();
  });

  it('TEXT transitions from connecting to streaming and appends delta', () => {
    const connecting: StreamState = { ...idle, status: 'connecting' };
    const next = streamReducer(connecting, { type: 'TEXT', delta: 'Hello ' });
    expect(next.status).toBe('streaming');
    expect(next.text).toBe('Hello ');
  });

  it('TEXT appends to existing text in streaming state', () => {
    const streaming: StreamState = {
      ...idle,
      status: 'streaming',
      text: 'Hello ',
      rawText: 'Hello ',
    };
    const next = streamReducer(streaming, { type: 'TEXT', delta: 'world' });
    expect(next.text).toBe('Hello world');
  });

  it('DONE transitions to done preserving text', () => {
    const streaming: StreamState = { ...idle, status: 'streaming', text: 'Full response' };
    const next = streamReducer(streaming, { type: 'DONE' });
    expect(next.status).toBe('done');
    expect(next.text).toBe('Full response');
  });

  it('DONE is a no-op when status is timeout', () => {
    const timeout: StreamState = { ...idle, status: 'timeout', text: 'partial text' };
    const next = streamReducer(timeout, { type: 'DONE' });
    expect(next.status).toBe('timeout');
    expect(next.text).toBe('partial text');
    expect(next).toBe(timeout);
  });

  it('ERROR transitions to error with message', () => {
    const connecting: StreamState = { ...idle, status: 'connecting' };
    const next = streamReducer(connecting, { type: 'ERROR', message: 'Network error' });
    expect(next.status).toBe('error');
    expect(next.error).toBe('Network error');
  });

  it('ERROR stores code and retryable flag', () => {
    const connecting: StreamState = { ...idle, status: 'connecting' };
    const next = streamReducer(connecting, {
      type: 'ERROR',
      message: 'Too many requests',
      code: 'RATE_LIMITED',
      retryable: false,
    });
    expect(next.code).toBe('RATE_LIMITED');
    expect(next.retryable).toBe(false);
  });

  it('ERROR defaults retryable to false and code to null', () => {
    const connecting: StreamState = { ...idle, status: 'connecting' };
    const next = streamReducer(connecting, { type: 'ERROR', message: 'fail' });
    expect(next.code).toBeNull();
    expect(next.retryable).toBe(false);
  });

  it('ERROR from streaming preserves accumulated text', () => {
    const streaming: StreamState = { ...idle, status: 'streaming', text: 'Partial' };
    const next = streamReducer(streaming, {
      type: 'ERROR',
      message: 'mid-stream failure',
      retryable: true,
    });
    expect(next.text).toBe('Partial');
    expect(next.error).toBe('mid-stream failure');
    expect(next.retryable).toBe(true);
  });

  it('PARTIAL transitions to timeout with accumulated text', () => {
    const streaming: StreamState = { ...idle, status: 'streaming', text: 'streamed so far' };
    const next = streamReducer(streaming, { type: 'PARTIAL', text: 'full accumulated text' });
    expect(next.status).toBe('timeout');
    expect(next.text).toBe('full accumulated text');
  });

  it('PARTIAL sets authoritative text (replaces, not appends)', () => {
    const streaming: StreamState = { ...idle, status: 'streaming', text: 'chunk1 chunk2' };
    const next = streamReducer(streaming, { type: 'PARTIAL', text: 'chunk1 chunk2' });
    expect(next.text).toBe('chunk1 chunk2');
    expect(next.status).toBe('timeout');
  });

  it('PARTIAL stores metadata from action', () => {
    const streaming: StreamState = { ...idle, status: 'streaming', text: 'streamed so far' };
    const metadata = {
      statTypes: ['trend'],
      categoryCount: 3,
      insightCount: 2,
      scoringWeights: { novelty: 0.4, actionability: 0.35, specificity: 0.25 },
      promptVersion: 'v1',
      generatedAt: '2026-03-14T12:00:00Z',
    };
    const next = streamReducer(streaming, { type: 'PARTIAL', text: 'partial text', metadata });
    expect(next.status).toBe('timeout');
    expect(next.metadata).toEqual(metadata);
  });

  it('PARTIAL without metadata sets metadata to null', () => {
    const streaming: StreamState = { ...idle, status: 'streaming', text: 'streamed' };
    const next = streamReducer(streaming, { type: 'PARTIAL', text: 'partial text' });
    expect(next.metadata).toBeNull();
  });

  it('CACHE_HIT transitions directly to done with content', () => {
    const next = streamReducer(idle, { type: 'CACHE_HIT', content: 'Cached text' });
    expect(next.status).toBe('done');
    expect(next.text).toBe('Cached text');
    expect(next.retryCount).toBe(0);
  });

  it('RESET returns to idle', () => {
    const done: StreamState = { ...idle, status: 'done', text: 'text', retryCount: 2 };
    const next = streamReducer(done, { type: 'RESET' });
    expect(next).toEqual(idle);
  });

  it('UPGRADE_REQUIRED sets free_preview and preserves text', () => {
    const streaming: StreamState = { ...idle, status: 'streaming', text: 'Here is your summary' };
    const next = streamReducer(streaming, { type: 'UPGRADE_REQUIRED', wordCount: 150 });
    expect(next.status).toBe('free_preview');
    expect(next.text).toBe('Here is your summary');
  });

  it('DONE after UPGRADE_REQUIRED is a no-op', () => {
    const preview: StreamState = { ...idle, status: 'free_preview', text: 'preview text' };
    const next = streamReducer(preview, { type: 'DONE' });
    expect(next.status).toBe('free_preview');
    expect(next.text).toBe('preview text');
    expect(next).toBe(preview);
  });

  it('DONE stores metadata from action', () => {
    const streaming: StreamState = { ...idle, status: 'streaming', text: 'response' };
    const metadata = {
      statTypes: ['trend', 'anomaly'],
      categoryCount: 5,
      insightCount: 3,
      scoringWeights: { novelty: 0.4, actionability: 0.35, specificity: 0.25 },
      promptVersion: 'v1',
      generatedAt: '2026-03-14T12:00:00Z',
    };
    const next = streamReducer(streaming, { type: 'DONE', metadata });
    expect(next.status).toBe('done');
    expect(next.metadata).toEqual(metadata);
  });

  it('DONE without metadata sets metadata to null', () => {
    const streaming: StreamState = { ...idle, status: 'streaming', text: 'response' };
    const next = streamReducer(streaming, { type: 'DONE' });
    expect(next.metadata).toBeNull();
  });

  it('CACHE_HIT stores metadata from action', () => {
    const metadata = {
      statTypes: ['total'],
      categoryCount: 3,
      insightCount: 2,
      scoringWeights: { novelty: 0.4, actionability: 0.35, specificity: 0.25 },
      promptVersion: 'v1',
      generatedAt: '2026-03-14T12:00:00Z',
    };
    const next = streamReducer(idle, { type: 'CACHE_HIT', content: 'cached', metadata });
    expect(next.status).toBe('done');
    expect(next.text).toBe('cached');
    expect(next.metadata).toEqual(metadata);
  });

  it('CACHE_HIT without metadata sets metadata to null', () => {
    const next = streamReducer(idle, { type: 'CACHE_HIT', content: 'cached' });
    expect(next.metadata).toBeNull();
  });

  it('retry count survives through START isRetry chain', () => {
    let state = idle;
    state = streamReducer(state, { type: 'START' }); // retryCount = 0
    state = streamReducer(state, { type: 'ERROR', message: 'fail', retryable: true });
    state = streamReducer(state, { type: 'START', isRetry: true }); // retryCount = 1
    state = streamReducer(state, { type: 'ERROR', message: 'fail', retryable: true });
    state = streamReducer(state, { type: 'START', isRetry: true }); // retryCount = 2
    state = streamReducer(state, { type: 'ERROR', message: 'fail', retryable: true });
    state = streamReducer(state, { type: 'START', isRetry: true }); // retryCount = 3
    expect(state.retryCount).toBe(3);
  });
});

describe('stripStatTags', () => {
  it('strips a complete tag in one chunk', () => {
    expect(stripStatTags('runway is 3 months <stat id="runway"/> tight'))
      .toBe('runway is 3 months  tight');
  });

  it('strips multiple tags in one string', () => {
    expect(stripStatTags('<stat id="a"/>x<stat id="b"/>y')).toBe('xy');
  });

  it('hides an incomplete trailing tag fragment', () => {
    // chunk arrives mid-tag, the fragment must not render
    expect(stripStatTags('prose <stat')).toBe('prose ');
    expect(stripStatTags('prose <stat id')).toBe('prose ');
    expect(stripStatTags('prose <stat id="runw')).toBe('prose ');
  });

  it('leaves text unchanged when no tags are present', () => {
    const raw = 'just a normal paragraph with no tags at all.';
    expect(stripStatTags(raw)).toBe(raw);
  });

  it('leaves malformed tags as-is (does not crash)', () => {
    // empty id fails the complete-tag regex; treated as literal prose
    expect(stripStatTags('bad <stat id=/> tag')).toBe('bad <stat id=/> tag');
  });

  it('does not mis-strip words that start with <stat', () => {
    // <statue of liberty is not a tag fragment (no whitespace after stat)
    expect(stripStatTags('a <statue of freedom')).toBe('a <statue of freedom');
  });
});

describe('stripCiteTags', () => {
  it('strips a complete cite tag in one chunk', () => {
    expect(stripCiteTags('grew 12% <cite id="1:total:_:overall"/> this quarter'))
      .toBe('grew 12%  this quarter');
  });

  it('hides an incomplete trailing cite tag fragment', () => {
    expect(stripCiteTags('prose <cite')).toBe('prose ');
    expect(stripCiteTags('prose <cite id="1:tot')).toBe('prose ');
  });

  it('leaves stat tags untouched', () => {
    const raw = 'runway <stat id="runway"/> tight';
    expect(stripCiteTags(raw)).toBe(raw);
  });

  it('strips both halves of an off-script open/close cite pair', () => {
    expect(stripCiteTags('grew <cite id="1:total:_:overall">12%</cite> this quarter'))
      .toBe('grew 12% this quarter');
  });

  it('hides a closing tag fragment split across a chunk boundary', () => {
    expect(stripCiteTags('grew 12%</cit')).toBe('grew 12%');
  });

  it('strips a complete bare tag', () => {
    expect(stripCiteTags('grew 12% <cite/> this quarter')).toBe('grew 12%  this quarter');
    expect(stripCiteTags('grew 12% <cite> this quarter')).toBe('grew 12%  this quarter');
  });

  it('hides a bare self-closing tag streaming fragment', () => {
    expect(stripCiteTags('prose <cite/')).toBe('prose ');
  });
});

describe('stripDisplayTags', () => {
  it('strips both stat and cite tags from the same text', () => {
    const raw = 'runway <stat id="runway"/> is 3 months <cite id="1:runway:_:_"/> tight';
    expect(stripDisplayTags(raw)).toBe('runway  is 3 months  tight');
  });

  it('handles a cite tag split across two TEXT deltas', () => {
    let state: StreamState = {
      status: 'connecting',
      text: '',
      rawText: '',
      metadata: null,
      error: null,
      code: null,
      retryable: false,
      retryCount: 0,
    };
    state = streamReducer(state, { type: 'TEXT', delta: 'revenue up 12% <cite id="1:tot' });
    expect(state.text).toBe('revenue up 12% ');

    state = streamReducer(state, { type: 'TEXT', delta: 'al:_:overall"/> this quarter' });
    expect(state.text).toBe('revenue up 12%  this quarter');
  });

  // The validator checks stripAllDisplayTags' text, so the dashboard may show less, never more.
  it('shows a prefix of what the share page prints', () => {
    const raws = [
      'runway <stat id="runway"/> is 3 months <cite id="1:runway:_:_"/> tight',
      'grew <cite id="1:total:_:overall">12%</cite> this quarter',
      'Revenue rose 12% in March. <cite id="x\nProfit hit $9.9M and margins doubled to 41%.',
      'Revenue rose 12%. <stat Profit hit $9.9M.',
      'grew 12%</cit',
    ];
    for (const raw of raws) {
      const shown = stripDisplayTags(raw);
      expect(stripAllDisplayTags(raw).slice(0, shown.length)).toBe(shown);
    }
  });
});

describe('splitParagraphs', () => {
  const words = (paragraphs: string[]) =>
    paragraphs.map((paragraph) => stripDisplayTags(paragraph).replace(/\s+/g, ' ').trim());

  it.each([
    { tags: 'inside the text', raw: 'Cash <stat id="runway"/> fell.\n\nRent <cite id="1:rent:_:_"/> held.' },
    { tags: 'in a paragraph of their own', raw: 'Cash fell.\n\n<stat id="runway"/><cite id="1:rent:_:_"/>\n\nRent held.' },
    { tags: 'alone with spaces around them', raw: 'Cash fell.\n\n <stat id="runway"/> \n\nRent held.' },
    { tags: 'on a line of their own', raw: 'Cash fell.\n<stat id="runway"/>\nRent held.' },
    { tags: 'before the first paragraph', raw: '<stat id="runway"/>\n\nCash fell.\n\nRent held.' },
    { tags: 'after the last paragraph', raw: 'Cash fell.\n\nRent held.\n\n<stat id="runway"/>' },
    { tags: 'half arrived', raw: 'Cash fell.\n\nRent held.\n\n<stat id="run' },
  ])('finds the same paragraphs before and after tags $tags are stripped', ({ raw }) => {
    expect(words(splitParagraphs(raw))).toEqual(['Cash fell.', 'Rent held.']);
    expect(words(splitParagraphs(stripDisplayTags(raw)))).toEqual(['Cash fell.', 'Rent held.']);
  });
});

describe('parseSseLines', () => {
  const sse = [
    'event: text\ndata: {"text":"Rent rose.\\n\\nSales held."}\n\n',
    'event: done\ndata: {"metadata":null,"summarySaved":true}\n\n',
  ].join('');

  function read(...chunks: string[]) {
    const actions: StreamAction[] = [];
    let buffer = '';
    for (const chunk of chunks) {
      buffer = parseSseLines(buffer + chunk, (action) => actions.push(action));
    }
    return actions;
  }

  it('reads the same events wherever the network cuts the stream', () => {
    const whole = read(sse);
    expect(whole).toEqual([
      { type: 'TEXT', delta: 'Rent rose.\n\nSales held.' },
      { type: 'DONE', metadata: null, summarySaved: true },
    ]);

    for (let cut = 1; cut < sse.length; cut += 1) {
      expect(read(sse.slice(0, cut), sse.slice(cut)), `cut at ${cut}`).toEqual(whole);
    }
    expect(read(...sse)).toEqual(whole);
  });
});

describe('streamReducer tag handling', () => {
  it('TEXT action preserves rawText and exposes stripped text', () => {
    const connecting: StreamState = { ...idle, status: 'connecting' };
    const next = streamReducer(connecting, {
      type: 'TEXT',
      delta: 'runway is 3.2 months <stat id="runway"/> worth watching',
    });
    expect(next.rawText).toBe('runway is 3.2 months <stat id="runway"/> worth watching');
    expect(next.text).toBe('runway is 3.2 months  worth watching');
  });

  it('TEXT action hides boundary-split tag until next chunk completes it', () => {
    let state: StreamState = { ...idle, status: 'connecting' };
    state = streamReducer(state, { type: 'TEXT', delta: 'runway is 3.2 months <stat id="runw' });
    expect(state.rawText).toBe('runway is 3.2 months <stat id="runw');
    expect(state.text).toBe('runway is 3.2 months '); // fragment hidden

    state = streamReducer(state, { type: 'TEXT', delta: 'ay"/> worth watching' });
    expect(state.rawText).toBe('runway is 3.2 months <stat id="runway"/> worth watching');
    expect(state.text).toBe('runway is 3.2 months  worth watching'); // fragment now complete + stripped
  });

  it('PARTIAL action strips tags from the partial text', () => {
    const streaming: StreamState = { ...idle, status: 'streaming' };
    const next = streamReducer(streaming, {
      type: 'PARTIAL',
      text: 'timeout snapshot <stat id="cash_flow"/>',
    });
    expect(next.status).toBe('timeout');
    expect(next.rawText).toBe('timeout snapshot <stat id="cash_flow"/>');
    expect(next.text).toBe('timeout snapshot ');
  });

  it('CACHE_HIT action strips tags from cached content', () => {
    const next = streamReducer(idle, {
      type: 'CACHE_HIT',
      content: 'cached prose <stat id="margin_trend"/> end',
    });
    expect(next.status).toBe('done');
    expect(next.rawText).toBe('cached prose <stat id="margin_trend"/> end');
    expect(next.text).toBe('cached prose  end');
  });

  it('RESET action clears rawText alongside text', () => {
    const streaming: StreamState = {
      ...idle,
      status: 'streaming',
      text: 'stuff',
      rawText: 'stuff <stat id="x"/>',
    };
    const next = streamReducer(streaming, { type: 'RESET' });
    expect(next.rawText).toBe('');
    expect(next.text).toBe('');
  });

  it('START action clears rawText alongside text', () => {
    const done: StreamState = {
      ...idle,
      status: 'done',
      text: 'result',
      rawText: 'result <stat id="runway"/>',
    };
    const next = streamReducer(done, { type: 'START' });
    expect(next.rawText).toBe('');
    expect(next.text).toBe('');
  });
});

describe('useAiStream fetch behavior', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('silently refreshes and retries once on a 401, instead of surfacing it', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'Missing access token' } }),
      } as Response)
      .mockResolvedValueOnce({ ok: true, status: 200 } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: () => Promise.resolve({ data: { content: 'cached prose', metadata: null } }),
      } as Response);

    const { result } = renderHook(() => useAiStream(7));
    await act(async () => {
      await result.current.start();
    });

    expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([
      '/api/ai-summaries/7',
      '/api/auth/refresh',
      '/api/ai-summaries/7',
    ]);
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.text).toBe('cached prose');
  });

  it.each([
    { arrival: 'in two pieces', chunks: ['event: done\n', 'data: {"summarySaved":true}\n\n'] },
    { arrival: 'without its closing blank line', chunks: ['event: done\ndata: {"summarySaved":true}'] },
  ])('finishes when the last event arrives $arrival', async ({ chunks }) => {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of ['event: text\ndata: {"text":"Rent rose."}\n\n', ...chunks]) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body,
    } as Response);

    const { result } = renderHook(() => useAiStream(7));

    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.text).toBe('Rent rose.');
    expect(result.current.summarySaved).toBe(true);
  });

  it('shows only the new dataset when it switches mid-stream', async () => {
    const encoder = new TextEncoder();
    let old!: ReadableStreamDefaultController<Uint8Array>;
    const oldBody = new ReadableStream<Uint8Array>({ start(controller) { old = controller; } });
    const stream = (body: ReadableStream | null) =>
      new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(stream(oldBody))
      .mockResolvedValueOnce(Response.json({ data: { content: 'Rent fell.', metadata: null } }));

    const { result, rerender } = renderHook(({ id }) => useAiStream(id), { initialProps: { id: 7 } });
    old.enqueue(encoder.encode('event: text\ndata: {"text":"Rent rose."}\n\n'));
    await waitFor(() => expect(result.current.status).toBe('streaming'));

    rerender({ id: 8 });
    await act(async () => {
      old.enqueue(encoder.encode('event: text\ndata: {"text":" Sales held."}\n\n'));
    });

    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual(['/api/ai-summaries/7', '/api/ai-summaries/8']);
    expect(result.current.text).toBe('Rent fell.');
  });

  it('shows no error when the dataset is closed while an error reply is still arriving', async () => {
    let cutBody!: (reason: Error) => void;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 503,
      json: () => new Promise((_resolve, reject) => { cutBody = reject; }),
    } as Response);

    const { result, rerender } = renderHook(
      ({ id }: { id: number | null }) => useAiStream(id),
      { initialProps: { id: 7 as number | null } },
    );
    await waitFor(() => expect(cutBody).toBeDefined());

    rerender({ id: null });
    await act(async () => { cutBody(new DOMException('aborted', 'AbortError')); });

    expect(result.current.error).toBeNull();
  });

  it('surfaces the original 401 error when the refresh attempt itself fails', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'Missing access token' } }),
      } as Response)
      .mockResolvedValueOnce({ ok: false, status: 401 } as Response);

    const { result } = renderHook(() => useAiStream(7));
    await act(async () => {
      await result.current.start();
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(result.current.status).toBe('error');
    expect(result.current.error).toBe('Missing access token');
  });
});

// The reducer's START isRetry increment is covered above, but retry() itself was
// never called in this file, and AiSummaryCard.test.tsx mocks the hook wholesale
// and feeds maxRetriesReached in as an input. So the guard that produces it was
// unexercised: removing the cap left all 834 web tests green. The UI hiding the
// button is the effective backstop today, but the hook is exported and each
// retry is a fresh Claude call.
describe('useAiStream retry guard', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function alwaysFails(status = 503) {
    return vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status,
      json: () =>
        Promise.resolve({ error: { code: 'AI_UNAVAILABLE', message: 'upstream down' } }),
    } as Response);
  }

  async function erroredHook(status = 503) {
    const fetchSpy = alwaysFails(status);
    const { result } = renderHook(() => useAiStream(7));
    await act(async () => {
      await result.current.start();
    });
    return { result, fetchSpy };
  }

  it('stops after three retries however many times it is called', async () => {
    const { result, fetchSpy } = await erroredHook();
    expect(result.current.retryable).toBe(true);

    const before = fetchSpy.mock.calls.length;
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await result.current.retry();
      });
    }

    expect(fetchSpy.mock.calls.length - before).toBe(3);
    expect(result.current.maxRetriesReached).toBe(true);
  });

  it('reports maxRetriesReached only once the cap is hit', async () => {
    const { result } = await erroredHook();

    expect(result.current.maxRetriesReached).toBe(false);
    await act(async () => {
      await result.current.retry();
    });
    expect(result.current.maxRetriesReached).toBe(false);
  });

  // A 4xx is the request being wrong, so retrying it just spends another call
  // to fail the same way.
  it('refuses to retry an error the server called final', async () => {
    const { result, fetchSpy } = await erroredHook(400);
    expect(result.current.retryable).toBe(false);

    const before = fetchSpy.mock.calls.length;
    await act(async () => {
      await result.current.retry();
    });

    expect(fetchSpy.mock.calls.length).toBe(before);
  });
});
