import { Router, type Request, type Response } from 'express';

import { AUTH, AUDIT_ACTIONS } from 'shared/constants';

import { clearCookie } from '../lib/cookies.js';
import { requireUser } from '../lib/requireUser.js';
import { audit } from '../services/audit/auditService.js';
import { deleteAccount } from '../services/auth/accountDeletion.js';

export const accountRouter = Router();

accountRouter.delete('/', async (req: Request, res: Response) => {
  const user = requireUser(req);

  const result = await deleteAccount(Number(user.sub));

  // The user row is gone, so the entry names the org and not the person. An org
  // deleted along with the account takes its audit trail too, so it gets none.
  if (!result.deletedOrgIds.includes(user.org_id)) {
    audit(req, {
      orgId: user.org_id,
      userId: null,
      action: AUDIT_ACTIONS.ACCOUNT_DELETED,
    });
  }

  clearCookie(res, AUTH.COOKIE_NAMES.ACCESS_TOKEN);
  clearCookie(res, AUTH.COOKIE_NAMES.REFRESH_TOKEN);

  res.json({ data: result });
});
