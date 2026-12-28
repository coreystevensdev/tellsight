// Client Components only. Server Components use api-server.ts (direct internal network call).
import type { ApiResponse } from 'shared/types';

const API_BASE = '/api';

interface ApiError {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export class ApiClientError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

type Renewal = 'renewed' | 'signed_out' | 'try_later';

const RENEWAL_WAIT_MS = 10_000;

export const RENEWAL_FAILED = {
  error: {
    code: 'SESSION_RENEWAL_FAILED',
    message: "We couldn't renew your session just now. Wait a minute, then try again.",
  },
};

let refreshPromise: Promise<Renewal> | null = null;

async function postRefresh(): Promise<Renewal> {
  try {
    const response = await fetch(`${API_BASE}/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
    });
    // 409 is REFRESH_RACE: the token was replaced or signed out seconds ago, so
    // another tab may have put newer cookies in the jar by now. Report success and
    // let the caller retry the original request once with whatever is there.
    if (response.ok || response.status === 409) return 'renewed';
    // The rate limit and an outage both pass, so neither one means signed out.
    return response.status === 429 || response.status >= 500 ? 'try_later' : 'signed_out';
  } catch {
    return 'try_later';
  }
}

// Concurrent 401s share one in-flight refresh, so a page full of requests spends
// one of the ten a minute allows. Exported for the upload, which needs XHR for its
// progress bar and can't go through fetchWithSession.
export function attemptRefresh(): Promise<Renewal> {
  if (!refreshPromise) {
    refreshPromise = postRefresh().finally(() => {
      refreshPromise = null;
    });
  }
  // Gives up waiting without aborting. The API may have swapped the token already, and dropping
  // that reply would leave this browser holding a spent one, which reads as theft.
  const giveUp = new Promise<Renewal>((resolve) => {
    setTimeout(() => resolve('try_later'), RENEWAL_WAIT_MS);
  });
  return Promise.race([refreshPromise, giveUp]);
}

// For callers that need the Response itself, such as streams and fetchers that
// fall back instead of throwing.
export async function fetchWithSession(input: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  if (response.status !== 401) return response;

  const renewal = await attemptRefresh();
  if (renewal === 'renewed') return fetch(input, init);
  return renewal === 'try_later' ? Response.json(RENEWAL_FAILED, { status: 503 }) : response;
}

export async function apiClient<T>(
  path: string,
  options?: RequestInit,
): Promise<ApiResponse<T>> {
  const url = `${API_BASE}${path}`;
  const fetchOptions: RequestInit = {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options?.headers,
    },
    credentials: 'include',
  };

  // fetch rejects with a TypeError on a dropped connection, a DNS failure or a
  // blocked request. Letting that through matters because 41 call sites render
  // `err instanceof Error ? err.message : ...` straight into the page, so the
  // reader was being shown "Failed to fetch".
  let response: Response;
  try {
    response = await fetchWithSession(url, fetchOptions);
  } catch {
    throw new ApiClientError(
      'Could not reach the server. Check your connection and try again.',
      0,
      'NETWORK_ERROR',
    );
  }

  if (!response.ok) {
    // Same reason: this default is read by a person, not a log. The status is
    // still on the error for any caller that wants to branch on it.
    let msg = 'The server could not complete that request.';
    let code: string | null = null;
    try {
      const errorBody = (await response.json()) as ApiError;
      if (errorBody.error?.message) msg = errorBody.error.message;
      if (errorBody.error?.code) code = errorBody.error.code;
    } catch {
      // non-JSON response from proxy errors, gateway timeouts
    }
    throw new ApiClientError(msg, response.status, code);
  }

  return response.json() as Promise<ApiResponse<T>>;
}
