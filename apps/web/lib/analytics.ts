import type { ClientAnalyticsEventName } from 'shared/constants';

import { fetchWithSession } from './api-client';

// Demo visitors have no session to renew, and every try counts toward the same
// ten a minute that signing in does. One refusal is enough to stop asking.
let isSignedOut = false;

// Narrowed to the set the API will actually accept. A call site passing a
// server-emitted event is a type error here rather than a 400 that disappears
// into the catch below.
export function trackClientEvent(
  eventName: ClientAnalyticsEventName,
  metadata?: Record<string, unknown>,
): void {
  const send = isSignedOut ? fetch : fetchWithSession;
  send('/api/analytics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventName, metadata }),
    credentials: 'same-origin',
  }).then((res) => {
    isSignedOut = res.status === 401;
  }).catch(() => {
    // swallow, analytics must never disrupt the user
  });
}
