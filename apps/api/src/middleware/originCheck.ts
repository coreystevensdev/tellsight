import type { Request, Response, NextFunction } from 'express';
import { AUTH } from 'shared/constants';
import { env } from '../config.js';
import { AuthorizationError } from '../lib/appError.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// SameSite=Lax keeps other sites from sending the session cookies on a write, but
// a sibling subdomain counts as the same site. Browsers attach Origin to those
// requests, so a signed-in write from any origin but the app's is refused.
// No Origin means no browser page is behind it: the web container's own refresh
// call, or a mail client's one-click unsubscribe.
export function originCheck(req: Request, _res: Response, next: NextFunction) {
  const { origin } = req.headers;
  const signedIn = Boolean(
    req.cookies?.[AUTH.COOKIE_NAMES.ACCESS_TOKEN] || req.cookies?.[AUTH.COOKIE_NAMES.REFRESH_TOKEN],
  );

  if (SAFE_METHODS.has(req.method) || !signedIn || !origin) return next();
  if (origin === new URL(env.APP_URL).origin) return next();

  throw new AuthorizationError('Cross-origin request rejected');
}
