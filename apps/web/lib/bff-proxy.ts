import { type NextRequest, NextResponse } from 'next/server';
import { webEnv } from '@/lib/config';

// A fresh Response per call -- a module-level const here would be a single
// Response instance shared across every catch site, and concurrent requests
// racing to read its body would hit "body stream already read".
function upstreamErrorResponse() {
  return NextResponse.json(
    { error: { code: 'UPSTREAM_UNAVAILABLE', message: 'API server unreachable' } },
    { status: 502 },
  );
}

// Every caller posts a small JSON control-plane payload. The one large body,
// the CSV upload, streams past this file entirely (app/api/datasets/route.ts).
export const MAX_BODY_BYTES = 256 * 1024;

function payloadTooLargeResponse() {
  return NextResponse.json(
    { error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' } },
    { status: 413 },
  );
}

// A non-string return is the response to send instead of forwarding.
async function readBody(request: NextRequest, tag: string): Promise<string | NextResponse> {
  // Absent or garbage parses to 0 or NaN, neither of which trips this. The
  // running count below is the real ceiling.
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) {
    return payloadTooLargeResponse();
  }
  if (!request.body) return '';

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return payloadTooLargeResponse();
      }
      chunks.push(value);
    }
  } catch (err) {
    // Client walked away mid-body, same 502 this path already answered.
    console.warn(`${tag} could not read request body`, err);
    return upstreamErrorResponse();
  }

  const joined = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

export const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

// A 2xx status paired with an unreadable body is as broken as a null-body
// status (204/205/304) -- both mean res.status can't be trusted here, so
// both collapse to 502 instead of passing a stale/invalid status through.
function invalidResponse(res: Response, opts?: { forwardCookies?: boolean }) {
  const status = res.ok || NULL_BODY_STATUSES.has(res.status) ? 502 : res.status;
  const next = NextResponse.json(
    { error: { code: 'UPSTREAM_INVALID_RESPONSE', message: 'API server returned an invalid response' } },
    { status },
  );
  if (opts?.forwardCookies) {
    for (const cookie of res.headers.getSetCookie()) {
      next.headers.append('Set-Cookie', cookie);
    }
  }
  return next;
}

// The qa route's tool-use loop has no wall-clock cap of its own (only a turn
// count and cost ceiling), so this needs enough headroom for a legitimate
// multi-turn answer, not just a fast JSON round trip.
export const UPSTREAM_TIMEOUT_MS = 60_000;

// Races the client's own disconnect against a hang backstop so a stuck
// Express instance still resolves to the existing 502 path instead of
// hanging forever.
// timeoutMs is a parameter because AbortSignal.timeout is backed by a native
// timer that vi.useFakeTimers cannot advance, so the only way to test the
// timeout branch is to hand it a short real one.
export function upstreamSignal(
  request: NextRequest,
  timeoutMs = UPSTREAM_TIMEOUT_MS,
): AbortSignal {
  return AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]);
}

function cookies(request: NextRequest): string {
  return request.headers.get('cookie') ?? '';
}

// Express keys its IP rate limiters on req.ip, and every request it sees from
// here arrives on the same docker-bridge socket. Without this the whole app
// shares one 60/min bucket and one visitor can lock out the rest.
//
// Forwarded verbatim rather than appended to: Caddy has already put the real
// caller on the end of this list, and adding our own address would push the
// value Express reads one position further out. Express is set to trust a
// single hop, so a caller-supplied prefix stays ignored.
//
// Origin goes with it so the API's origin check sees what the browser sent.
export function forwardedFor(request: NextRequest): Record<string, string> {
  const xff = request.headers.get('x-forwarded-for');
  const origin = request.headers.get('origin');
  return { ...(xff ? { 'x-forwarded-for': xff } : {}), ...(origin ? { origin } : {}) };
}

export function forwardedHeaders(
  request: NextRequest,
  extra?: Record<string, string>,
): Record<string, string> {
  return { Cookie: cookies(request), ...extra, ...forwardedFor(request) };
}

export function proxyGet(upstreamPath: string) {
  return async (request: NextRequest) => {
    let res: Response;
    try {
      const search = request.nextUrl.search;
      res = await fetch(`${webEnv.API_INTERNAL_URL}${upstreamPath}${search}`, {
        headers: forwardedHeaders(request),
        signal: upstreamSignal(request),
      });
    } catch (err) {
      console.warn('[bff-proxy:get] upstream unreachable', err);
      return upstreamErrorResponse();
    }

    try {
      return NextResponse.json(await res.json(), { status: res.status });
    } catch (err) {
      console.warn('[bff-proxy:get] upstream returned non-JSON body', err);
      return invalidResponse(res);
    }
  };
}

export function proxyPost(upstreamPath: string) {
  return async (request: NextRequest) => {
    const body = await readBody(request, '[bff-proxy:post]');
    if (typeof body !== 'string') return body;

    let res: Response;
    try {
      res = await fetch(`${webEnv.API_INTERNAL_URL}${upstreamPath}`, {
        method: 'POST',
        headers: forwardedHeaders(request, { 'Content-Type': 'application/json' }),
        body,
        signal: upstreamSignal(request),
      });
    } catch (err) {
      console.warn('[bff-proxy:post] upstream unreachable', err);
      return upstreamErrorResponse();
    }

    try {
      return NextResponse.json(await res.json(), { status: res.status });
    } catch (err) {
      console.warn('[bff-proxy:post] upstream returned non-JSON body', err);
      return invalidResponse(res);
    }
  };
}

export function proxyPut(upstreamPath: string) {
  return async (request: NextRequest) => {
    const body = await readBody(request, '[bff-proxy:put]');
    if (typeof body !== 'string') return body;

    let res: Response;
    try {
      res = await fetch(`${webEnv.API_INTERNAL_URL}${upstreamPath}`, {
        method: 'PUT',
        headers: forwardedHeaders(request, { 'Content-Type': 'application/json' }),
        body,
        signal: upstreamSignal(request),
      });
    } catch (err) {
      console.warn('[bff-proxy:put] upstream unreachable', err);
      return upstreamErrorResponse();
    }

    try {
      return NextResponse.json(await res.json(), { status: res.status });
    } catch (err) {
      console.warn('[bff-proxy:put] upstream returned non-JSON body', err);
      return invalidResponse(res);
    }
  };
}

export function proxyPatch(upstreamPath: string) {
  return async (request: NextRequest) => {
    const body = await readBody(request, '[bff-proxy:patch]');
    if (typeof body !== 'string') return body;

    let res: Response;
    try {
      res = await fetch(`${webEnv.API_INTERNAL_URL}${upstreamPath}`, {
        method: 'PATCH',
        headers: forwardedHeaders(request, { 'Content-Type': 'application/json' }),
        body,
        signal: upstreamSignal(request),
      });
    } catch (err) {
      console.warn('[bff-proxy:patch] upstream unreachable', err);
      return upstreamErrorResponse();
    }

    try {
      return NextResponse.json(await res.json(), { status: res.status });
    } catch (err) {
      console.warn('[bff-proxy:patch] upstream returned non-JSON body', err);
      return invalidResponse(res);
    }
  };
}

// Forwards no body, like proxyGet: none of its callers send one.
export function proxyDelete(upstreamPath: string) {
  return async (request: NextRequest) => {
    let res: Response;
    try {
      res = await fetch(`${webEnv.API_INTERNAL_URL}${upstreamPath}`, {
        method: 'DELETE',
        headers: forwardedHeaders(request),
        signal: upstreamSignal(request),
      });
    } catch (err) {
      console.warn('[bff-proxy:delete] upstream unreachable', err);
      return upstreamErrorResponse();
    }

    try {
      return NextResponse.json(await res.json(), { status: res.status });
    } catch (err) {
      console.warn('[bff-proxy:delete] upstream returned non-JSON body', err);
      return invalidResponse(res);
    }
  };
}

export function proxyPostWithCookies(upstreamPath: string) {
  return async (request: NextRequest) => {
    const body = await readBody(request, '[bff-proxy:post-with-cookies]');
    if (typeof body !== 'string') return body;

    let res: Response;
    try {
      res = await fetch(`${webEnv.API_INTERNAL_URL}${upstreamPath}`, {
        method: 'POST',
        headers: forwardedHeaders(request, { 'Content-Type': 'application/json' }),
        body,
        signal: upstreamSignal(request),
      });
    } catch (err) {
      console.warn('[bff-proxy:post-with-cookies] upstream unreachable', err);
      return upstreamErrorResponse();
    }

    try {
      const next = NextResponse.json(await res.json(), { status: res.status });
      for (const cookie of res.headers.getSetCookie()) {
        next.headers.append('Set-Cookie', cookie);
      }
      return next;
    } catch (err) {
      console.warn('[bff-proxy:post-with-cookies] upstream returned non-JSON body', err);
      return invalidResponse(res, { forwardCookies: true });
    }
  };
}
