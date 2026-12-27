import { cookies } from 'next/headers';
import type { ChartData, SubscriptionTier, TransparencyMetadata } from 'shared/types';
import type { BusinessProfile } from 'shared/schemas';
import { apiServer, ApiServerError } from '@/lib/api-server';
import { AUTH } from 'shared/constants';
import { DashboardShell } from './DashboardShell';

const EMPTY_CHART_DATA: ChartData = {
  revenueTrend: [],
  expenseBreakdown: [],
  expenseTrend: [],
  monthlyComparison: [],
  yoyComparison: [],
  orgName: 'Dashboard',
  isDemo: true,
  availableCategories: [],
  dateRange: null,
  demoState: 'empty',
  datasetId: null,
};

interface CachedSummaryResult {
  content: string;
  metadata: TransparencyMetadata | null;
  staleAt: string | null;
}

async function fetchCachedSummary(datasetId: number): Promise<CachedSummaryResult | undefined> {
  try {
    const res = await apiServer<{
      content: string;
      metadata: TransparencyMetadata | null;
      staleAt?: string | null;
    }>(`/ai-summaries/${datasetId}/cached`);
    return {
      content: res.data.content,
      metadata: res.data.metadata,
      staleAt: res.data.staleAt ?? null,
    };
  } catch {
    return undefined;
  }
}

async function fetchLatestSummary(
  datasetId: number,
  cookieHeader: string,
): Promise<CachedSummaryResult | undefined> {
  try {
    const res = await apiServer<{
      content: string;
      metadata: TransparencyMetadata | null;
      staleAt?: string | null;
    }>(`/ai-summaries/${datasetId}/latest`, { cookies: cookieHeader });
    return {
      content: res.data.content,
      metadata: res.data.metadata,
      staleAt: res.data.staleAt ?? null,
    };
  } catch {
    // 404 (no summary yet) or other failure, caller falls back to streaming
    return undefined;
  }
}

async function fetchTier(cookieHeader: string): Promise<SubscriptionTier> {
  try {
    const res = await apiServer<{ tier: SubscriptionTier }>('/subscriptions/tier', {
      cookies: cookieHeader,
    });
    return res.data.tier;
  } catch {
    return 'free';
  }
}

async function fetchCharts(cookieHeader: string) {
  try {
    const res = await apiServer<ChartData>('/dashboard/charts', { cookies: cookieHeader });
    return { data: res.data, servedAnonymously: false };
  } catch (err) {
    // 401 means a refresh cookie the proxy could not mint from, because it was
    // revoked or because this is a prefetch, which never reaches the proxy. This
    // page is public, so ask as a visitor and say that is what happened.
    if (err instanceof ApiServerError && err.statusCode === 401) {
      const res = await apiServer<ChartData>('/dashboard/charts');
      return { data: res.data, servedAnonymously: true };
    }
    throw err;
  }
}

export default async function DashboardPage() {
  const cookieStore = await cookies();
  const cookieHeader = cookieStore
    .getAll()
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');

  let chartData: ChartData;
  // "I could not ask" and "there is nothing there" are different facts and this
  // catch used to report the second for both. EMPTY_CHART_DATA carries
  // demoState 'empty', so a 429 or a 502 rendered "No data yet, upload a CSV"
  // at a reader whose data was fine, with a 200 and no error anywhere.
  let chartsUnavailable = false;
  let servedAnonymously = false;
  try {
    const charts = await fetchCharts(cookieHeader);
    chartData = charts.data;
    servedAnonymously = charts.servedAnonymously;
  } catch (err) {
    if (err instanceof ApiServerError) {
      chartData = EMPTY_CHART_DATA;
      chartsUnavailable = true;
    } else {
      throw err;
    }
  }

  // Cookie presence alone said signed in, which stopped being true the moment
  // the charts answer came from asking as a visitor: that datasetId belongs to
  // the seed org, and the three calls below would spend a cookie the API has
  // already refused on it. A 429 or a 502 is different and keeps the cookie,
  // since nothing there says the session is bad.
  const hasAuth = cookieStore.has(AUTH.COOKIE_NAMES.ACCESS_TOKEN) && !servedAnonymously;

  // Cached summary flows through the same props whether the user is anonymous
  // (seed org, public /cached) or authenticated (own org, protected /latest).
  // When the summary is stale, the card renders a refresh banner instead of
  // silently streaming, saves quota and lets the user choose.
  let cachedSummary: string | undefined;
  let cachedMetadata: TransparencyMetadata | null = null;
  let cachedStaleAt: string | null = null;
  if (chartData.datasetId) {
    const cached = hasAuth
      ? await fetchLatestSummary(chartData.datasetId, cookieHeader)
      : await fetchCachedSummary(chartData.datasetId);
    cachedSummary = cached?.content;
    cachedMetadata = cached?.metadata ?? null;
    cachedStaleAt = cached?.staleAt ?? null;
  }

  // authenticated users get tier-gated experience
  const tier = hasAuth ? await fetchTier(cookieHeader) : undefined;

  let needsOnboarding = false;
  // The same call already ran for needsOnboarding and discarded its body. The
  // industry benchmark needs one field out of it, so read rather than refetch.
  let businessType: BusinessProfile['businessType'] | null = null;
  // teamSize decides which industry table the benchmark reads, sole proprietor
  // or S-corp, and it comes out of the same response rather than a second call.
  let teamSize: BusinessProfile['teamSize'] | null = null;
  if (hasAuth) {
    try {
      const res = await apiServer<BusinessProfile | null>('/org/profile', { cookies: cookieHeader });
      needsOnboarding = res.data === null;
      businessType = res.data?.businessType ?? null;
      teamSize = res.data?.teamSize ?? null;
    } catch {
      needsOnboarding = false;
    }
  }

  return (
    <DashboardShell
      initialData={chartData}
      chartsUnavailable={chartsUnavailable}
      cachedSummary={cachedSummary}
      cachedMetadata={cachedMetadata}
      cachedStaleAt={cachedStaleAt}
      tier={tier}
      needsOnboarding={needsOnboarding}
      businessType={businessType}
      teamSize={teamSize}
    />
  );
}
