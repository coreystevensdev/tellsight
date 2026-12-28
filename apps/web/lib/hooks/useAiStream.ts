'use client';

import { useCallback, useEffect, useReducer, useRef } from 'react';

import { fetchWithSession } from '@/lib/api-client';
import {
  initialStreamState,
  parseSseLines,
  streamReducer,
  type StreamAction,
} from './aiStreamProtocol';

export {
  streamReducer,
  stripCiteTags,
  stripDisplayTags,
  stripStatTags,
} from './aiStreamProtocol';
export type { StreamAction, StreamState, StreamStatus } from './aiStreamProtocol';

const MAX_RETRIES = 3;

export function useAiStream(datasetId: number | null) {
  const [state, dispatch] = useReducer(streamReducer, initialStreamState);
  const abortRef = useRef<AbortController | null>(null);
  const statusRef = useRef(state.status);
  useEffect(() => { statusRef.current = state.status; }, [state.status]);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const fetchStream = useCallback(async () => {
    if (datasetId === null) return;

    cancel();

    const controller = new AbortController();
    abortRef.current = controller;
    // What is still arriving for a cancelled dataset must not land on the next one.
    const send = (action: StreamAction) => {
      if (!controller.signal.aborted) dispatch(action);
    };

    try {
      const res = await fetchWithSession(`/api/ai-summaries/${datasetId}`, {
        signal: controller.signal,
        credentials: 'same-origin',
      });

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const errBody = body as { error?: { message?: string; code?: string } };
        send({
          type: 'ERROR',
          message: errBody.error?.message ?? `Request failed (${res.status})`,
          code: errBody.error?.code,
          retryable: res.status >= 500 || res.status === 429,
        });
        return;
      }

      // cache hit, JSON response
      if (res.headers.get('content-type')?.includes('application/json')) {
        const json = await res.json();
        send({ type: 'CACHE_HIT', content: json.data.content, metadata: json.data.metadata ?? null });
        return;
      }

      // SSE stream
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        buffer = parseSseLines(buffer, send);
      }

      if (buffer.trim()) {
        parseSseLines(buffer + '\n\n', send);
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      send({ type: 'ERROR', message: 'Connection failed', retryable: true });
    }
  }, [datasetId, cancel]);

  const start = useCallback(async () => {
    if (datasetId === null) return;
    if (statusRef.current === 'connecting' || statusRef.current === 'streaming') return;
    dispatch({ type: 'START' });
    await fetchStream();
  }, [datasetId, fetchStream]);

  const retry = useCallback(async () => {
    if (datasetId === null) return;
    if (statusRef.current === 'connecting' || statusRef.current === 'streaming') return;
    if (!state.retryable || state.retryCount >= MAX_RETRIES) return;
    dispatch({ type: 'START', isRetry: true });
    await fetchStream();
  }, [datasetId, fetchStream, state.retryable, state.retryCount]);

  // auto-trigger on mount
  useEffect(() => {
    if (datasetId !== null) {
      start();
    }
    return () => {
      cancel();
      // start() refuses to run over a live stream, and this one is over.
      statusRef.current = 'idle';
    };
  }, [datasetId, start, cancel]);

  return {
    ...state,
    start,
    cancel,
    retry,
    maxRetriesReached: state.retryCount >= MAX_RETRIES,
  };
}
