# 5. Answer a repeated refresh token for ten seconds instead of calling it theft

- Status: Accepted, implemented 2026-12-27
- Date: 2026-12-27
- Deciders: Corey Stevens

## Context

A refresh token works once. Using it returns a new pair, and if the spent one comes back, two parties hold it, so every session that user has is revoked. [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14.2) describes the same check.

Browsers send one token twice in ordinary use. The access cookie is gone after 15 idle minutes, and everything requested before the first answer lands still carries the old refresh cookie. Hovering over a link and clicking it did it in Chromium against the built site. So did double clicking, clicking one link and then another, reloading twice, and reopening five tabs. Each one ended on the login page with the phone signed out too, apart from one lucky tab.

It didn't stop at once, either. Any ended token set off the alarm, including one ended by a password reset. The old phone came back with a dead token and signed the laptop out, then the laptop came back with its own and did the same to the phone.

`proxy.ts` was meant to leave link prefetches alone and never did. It read the `next-router-prefetch` header, which Next.js deletes before `proxy()` runs. Its unit test built the request by hand, so the header was there and the test passed.

## Decision

A spent token presented again within ten seconds gets the same successor back, as long as that one is still live, and nothing is revoked. After ten seconds it is theft, as before. Supabase [ships the same ten seconds](https://supabase.com/docs/guides/auth/sessions) and advises against changing it.

The successor is an HMAC of the old token under `JWT_SECRET`. That way both answers carry the same token and the database still holds only hashes. Spending the old token and storing its successor share a transaction, so a request that loses waits for the winner and then finds the row.

Only a spent token has a successor, and only a spent token counts as theft now. One that was signed out is refused and nothing else happens. Logging out uses the same link. If a renewal spent the token in the last ten seconds, the logout ends its successor. Longer ago than that and it is theft, the same as at a renewal. The logout is the last chance to notice, because it clears the owner's cookies and that token won't be seen again.

Prefetches are left out in the `proxy.ts` matcher, which sees the header before Next.js deletes it. `/admin` is the exception. Its `loading.tsx` makes a prefetch render the page header, which would say "Sign in" without a session.

## Consequences

- Someone who copies a token and uses it within ten seconds of its owner gets into that session. Both then hold the same token. After about 15 minutes of use one of them renews it, and the other presents a spent one at their next renewal or logout, which signs everyone out. Before this, the first use gave the copy away.
- A lost reply still looks like theft. If the connection drops after the token is spent and the browser comes back more than ten seconds later, every device is signed out. Logging out counts as coming back now, and it didn't before.
- The API takes ten auth requests a minute from one address. A browser that reopens more than ten tabs at once leaves the extra ones on the login page. Nobody is signed out, and opening the page again works.
- Tokens spent before this shipped have no derived successor. For the seven days until they expire, a stolen one is still refused but no longer sets off the alarm. Changing `JWT_SECRET` does the same to every token spent before the change.
- A forged `next-router-prefetch` header skips the redirect to the login page. What comes back has no data in it, because the API authorizes every read itself.

## Alternatives considered

**Answer the repeat with an error and leave the other sessions alone.** The phone stays signed in, but the double click still ends on the login page.

**Accept the previous token at any age until its successor is used.** Supabase does this as well, and it covers the lost reply. It also lets a thief stay one step behind the owner for good without ever tripping the check.

**Keep the successor in Redis for ten seconds.** That puts live refresh tokens in a second store, and the double click breaks again whenever Redis is down.

**Stop rotating.** A stolen token would then work for its full seven days with nothing to notice it.
