import {
  citeClosingTagGlobal,
  citeClosingTagOpenFragment,
  citeTagGlobal,
  citeTagOpenFragment,
  statTagGlobal,
  statTagOpenFragment,
} from 'shared/constants';
import type { TransparencyMetadata } from 'shared/types';

export type StreamStatus =
  'idle' | 'connecting' | 'streaming' | 'done' | 'error' | 'timeout' | 'free_preview';

export interface StreamState {
  status: StreamStatus;
  text: string;
  rawText: string;
  metadata: TransparencyMetadata | null;
  error: string | null;
  code: string | null;
  retryable: boolean;
  retryCount: number;
  // Undefined means the server said nothing, which is what the free-tier preview sends: that
  // reader already has `upgrade_required`. Only an explicit false is a withheld summary.
  summarySaved?: boolean;
}

export type StreamAction =
  | { type: 'START'; isRetry?: boolean }
  | { type: 'TEXT'; delta: string }
  | { type: 'DONE'; metadata?: TransparencyMetadata | null; summarySaved?: boolean }
  | { type: 'ERROR'; message: string; code?: string; retryable?: boolean }
  | { type: 'PARTIAL'; text: string; metadata?: TransparencyMetadata | null }
  | { type: 'CACHE_HIT'; content: string; metadata?: TransparencyMetadata | null }
  | { type: 'UPGRADE_REQUIRED'; wordCount: number }
  | { type: 'RESET' };

export const initialStreamState: StreamState = {
  status: 'idle',
  text: '',
  rawText: '',
  metadata: null,
  error: null,
  code: null,
  retryable: false,
  retryCount: 0,
};

export function stripStatTags(raw: string): string {
  return raw.replace(statTagGlobal(), '').replace(statTagOpenFragment(), '');
}

export function stripCiteTags(raw: string): string {
  return raw
    .replace(citeTagGlobal(), '')
    .replace(citeClosingTagGlobal(), '')
    .replace(citeTagOpenFragment(), '')
    .replace(citeClosingTagOpenFragment(), '');
}

export function stripDisplayTags(raw: string): string {
  return stripCiteTags(stripStatTags(raw));
}

const TAG = [statTagGlobal(), citeTagGlobal(), citeClosingTagGlobal()]
  .map((tag) => tag.source)
  .join('|');
// A line of nothing but tags is a blank line once they're stripped, so it ends a paragraph too.
// The group keeps those tags in what split() returns.
const PARAGRAPH_BREAK = new RegExp(`\\n((?:${TAG})*)\\n`);

const hasChart = (text: string) => statTagGlobal().test(text);

// The parsers count paragraphs with the tags in and the page counts them with the tags gone, so
// both have to split here. Nothing is drawn for a paragraph of only tags. Its tags join the
// paragraph before it, or the next one when there is none before or that one has its chart already.
export function splitParagraphs(text: string): string[] {
  const paragraphs: string[] = [];
  let waiting = '';

  for (const piece of text.split(PARAGRAPH_BREAK)) {
    const before = paragraphs.at(-1);
    if (stripDisplayTags(piece).trim()) {
      paragraphs.push(waiting + piece);
      waiting = '';
    } else if (before === undefined || (hasChart(before) && hasChart(piece))) {
      waiting += piece;
    } else {
      paragraphs[paragraphs.length - 1] = before + piece;
    }
  }

  return paragraphs;
}

export function streamReducer(state: StreamState, action: StreamAction): StreamState {
  switch (action.type) {
    case 'START':
      return {
        ...initialStreamState,
        status: 'connecting',
        retryCount: action.isRetry ? state.retryCount + 1 : 0,
      };
    case 'TEXT': {
      const rawText = state.rawText + action.delta;
      return { ...state, status: 'streaming', rawText, text: stripDisplayTags(rawText) };
    }
    case 'DONE': {
      // PARTIAL has already set 'timeout' by the time its DONE arrives, so the status must not be
      // overwritten, but the verdict still has to land: a timed-out summary is not saved either.
      const summarySaved = action.summarySaved ?? state.summarySaved;
      if (state.status === 'timeout' || state.status === 'free_preview') {
        // Still a no-op when there is nothing to record, which is the free-tier preview's case:
        // it sends no verdict, so returning state keeps the identity callers rely on.
        return summarySaved === state.summarySaved ? state : { ...state, summarySaved };
      }
      return { ...state, status: 'done', metadata: action.metadata ?? null, summarySaved };
    }
    case 'UPGRADE_REQUIRED':
      return { ...state, status: 'free_preview' };
    case 'ERROR':
      return {
        ...state,
        status: 'error',
        error: action.message,
        code: action.code ?? null,
        retryable: action.retryable ?? false,
      };
    case 'PARTIAL':
      return {
        ...state,
        status: 'timeout',
        rawText: action.text,
        text: stripDisplayTags(action.text),
        metadata: action.metadata ?? null,
      };
    case 'CACHE_HIT':
      return {
        ...initialStreamState,
        status: 'done',
        rawText: action.content,
        text: stripDisplayTags(action.content),
        metadata: action.metadata ?? null,
      };
    case 'RESET':
      return initialStreamState;
  }
}

// A chunk can stop anywhere, even between an event's two lines, so nothing is read until the
// blank line that ends the event is in.
export function parseSseLines(buffer: string, dispatch: (action: StreamAction) => void): string {
  const end = buffer.lastIndexOf('\n\n');
  if (end === -1) return buffer;
  let currentEvent = '';

  for (const line of buffer.slice(0, end).split('\n')) {
    if (line.startsWith('event: ')) {
      currentEvent = line.slice(7).trim();
    } else if (line.startsWith('data: ')) {
      const raw = line.slice(6);
      try {
        const parsed = JSON.parse(raw);
        switch (currentEvent) {
          case 'text':
            dispatch({ type: 'TEXT', delta: parsed.text });
            break;
          case 'done':
            dispatch({
              type: 'DONE',
              metadata: parsed.metadata ?? null,
              summarySaved: parsed.summarySaved,
            });
            break;
          case 'error':
            dispatch({
              type: 'ERROR',
              message: parsed.message ?? 'Stream error',
              code: parsed.code,
              retryable: parsed.retryable ?? false,
            });
            break;
          case 'partial':
            dispatch({ type: 'PARTIAL', text: parsed.text, metadata: parsed.metadata ?? null });
            break;
          case 'upgrade_required':
            dispatch({ type: 'UPGRADE_REQUIRED', wordCount: parsed.wordCount });
            break;
        }
      } catch {
        // Ignore malformed events and continue consuming the stream.
      }
      currentEvent = '';
    }
  }

  return buffer.slice(end + 2);
}
