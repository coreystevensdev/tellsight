import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { AUTH } from 'shared/constants';
import { apiServer } from '@/lib/api-server';
import { extractIsOwner } from '@/lib/auth-utils';
import AlertRules, { type AlertRule } from './AlertRules';

export const metadata: Metadata = {
  title: 'Alerts, Tellsight',
};

export default async function AlertRulesPage() {
  const cookieStore = await cookies();
  const accessToken = cookieStore.get(AUTH.COOKIE_NAMES.ACCESS_TOKEN)?.value;

  if (!accessToken) {
    redirect('/login?redirect=/settings/alerts');
  }

  let initial: AlertRule[] | null = null;
  try {
    const res = await apiServer<AlertRule[]>('/org/alert-rules', {
      cookies: cookieStore.toString(),
    });
    initial = res.data;
  } catch {
    // null, not an empty list: an outage must not read as having no rules.
  }

  return <AlertRules initial={initial} isOwner={extractIsOwner(accessToken)} />;
}
