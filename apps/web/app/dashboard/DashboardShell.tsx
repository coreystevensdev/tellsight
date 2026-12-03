'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import type { ChartData, SubscriptionTier, TransparencyMetadata } from 'shared/types';
import { ANALYTICS_EVENTS } from 'shared/constants';
import { trackClientEvent } from '@/lib/analytics';
import { useSubscription } from '@/lib/hooks/useSubscription';
import { useDashboardFinancials } from '@/lib/hooks/useDashboardFinancials';
import { useDashboardSharing } from '@/lib/hooks/useDashboardSharing';
import { useSidebar } from './SidebarContext';
import { DashboardCharts } from './DashboardCharts';
import { DashboardInsights } from './DashboardInsights';
import { FilterBar } from './FilterBar';
import { useDashboardData } from './useDashboardData';
import { questionForChartPoint, type ChartPoint } from './suggestedQuestions';
import type { BusinessProfile } from 'shared/schemas';
import { ShareFab } from './ShareMenu';
import { JumpToInterpretation } from './JumpToInterpretation';
import { DemoModeBanner } from '@/components/common/DemoModeBanner';
import { KpiCards } from './KpiCards';
import { OnboardingModal } from './OnboardingModal';
import { DatasetChip } from '@/components/DatasetChip';
import { ConnectorReturnToast } from './ConnectorReturnToast';
import { LockedInsightCard } from './LockedInsightCard';
import { CashBalanceStaleBanner } from './CashBalanceStaleBanner';
import { CostBlindNotice } from './CostBlindNotice';
import { DigestPausingBanner } from './DigestPausingBanner';
import { DigestClickTracker } from './DigestClickTracker';
import { AlertClickTracker } from './AlertClickTracker';

interface DashboardShellProps {
  initialData: ChartData;
  // True when the charts request failed rather than came back empty. Without
  // it the empty-state banner claims the account has no data.
  chartsUnavailable?: boolean;
  cachedSummary?: string;
  cachedMetadata?: TransparencyMetadata | null;
  cachedStaleAt?: string | null;
  tier?: SubscriptionTier;
  needsOnboarding?: boolean;
  businessType?: BusinessProfile['businessType'] | null;
  teamSize?: BusinessProfile['teamSize'] | null;
}

export function DashboardShell({
  initialData,
  chartsUnavailable = false,
  cachedSummary,
  cachedMetadata,
  cachedStaleAt,
  tier: serverTier,
  needsOnboarding,
  businessType,
  teamSize,
}: DashboardShellProps) {
  const router = useRouter();
  const [showOnboarding, setShowOnboarding] = useState(needsOnboarding ?? false);
  const { setOrgName } = useSidebar();
  const hasAuth = serverTier !== undefined;
  const { tier } = useSubscription({ enabled: hasAuth, fallbackData: serverTier });

  const prevTierRef = useRef(tier);
  useEffect(() => {
    if (prevTierRef.current === 'pro' && tier === 'free') {
      toast.warning("Your Pro subscription has ended. You're now on the free plan.");
    }
    prevTierRef.current = tier;
  }, [tier]);

  const {
    data,
    isLoading,
    mutate,
    filters,
    applyFilters,
    resetFilters,
    hasData,
    hasAnyData,
    hasActiveFilters,
  } = useDashboardData(initialData);

  // The cached summary came back for whichever dataset the server render saw.
  // A render that fell back to the demo and then recovered its session on the
  // client lands on a different one, and the text would then describe numbers
  // that are no longer on screen: the org's real revenue under the seed org's
  // interpretation, with the sidebar already corrected to the real name. Only
  // the session can move this id, since neither the SWR key nor either server
  // fetch carries a dataset, so both sides otherwise resolve the same one.
  const cachedIsForThisView = data.datasetId === initialData.datasetId;
  // A chart click composes a question and hands it to the ask box. The nonce
  // rises every time so clicking the same bar twice asks twice; the box keys off
  // it rather than off the text.
  const [chartAsk, setChartAsk] = useState<{ text: string; nonce: number } | null>(null);
  const askBoxRef = useRef<HTMLDivElement>(null);

  const askAboutChartPoint = useCallback((point: ChartPoint) => {
    setChartAsk((prev) => ({ text: questionForChartPoint(point), nonce: (prev?.nonce ?? 0) + 1 }));
    // The ask box sits below the charts, so without this the answer arrives off
    // screen and the click looks like it did nothing.
    askBoxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, []);

  useEffect(() => {
    setOrgName(data.orgName);
  }, [data.orgName, setOrgName]);

  const goToUpload = useCallback(() => {
    router.push('/upload');
  }, [router]);

  const [aiDone, setAiDone] = useState(false);
  const markAiDone = useCallback(() => setAiDone(true), []);

  const captureRef = useRef<HTMLDivElement>(null);
  const sharing = useDashboardSharing(
    captureRef,
    data.datasetId,
    cachedIsForThisView ? cachedSummary : undefined,
    cachedIsForThisView ? cachedStaleAt : undefined,
  );
  const {
    shareStatus,
    generatePng,
    downloadPng,
    copyToClipboard,
    copyLink,
    linkStatus,
    uncopiedLink,
    exportPdf,
    pdfStatus,
  } = sharing;

  const {
    cashAsOfDate,
    cashHistory,
    cashForecast,
    needsCashBalance,
    hasBalance,
    needsBreakEvenEnable,
    needsTaxRate,
    saveCashBalance,
    saveMonthlyFixedCosts,
    saveTaxRate,
  } = useDashboardFinancials({
    hasAuth,
    hasAnyData,
    hasMarginSignal: data.hasMarginSignal === true,
    onSaved: router.refresh,
  });

  // runway.enabled only fires on success, so a zero there could mean the card
  // was never shown, shown and ignored, or submitted and rejected. This is the
  // first of those three, and the ref keeps it one event per mount rather than
  // one per render.
  const promptedRef = useRef(false);
  useEffect(() => {
    if (!needsCashBalance || promptedRef.current) return;
    promptedRef.current = true;
    trackClientEvent(ANALYTICS_EVENTS.RUNWAY_PROMPTED, { surface: 'dashboard' });
  }, [needsCashBalance]);

  return (
    <>
      {/* useSearchParams is request-time data, keep these leaves under Suspense
          so the rest of the shell stays statically renderable under Next.js
          16. One shared boundary, not one per leaf, three independently-
          resolving Suspense boundaries can resolve in a different order
          during SSR streaming than during client hydration, and React's
          useId() numbering depends on that order, three separate boundaries
          around always-return-null leaves caused a real id mismatch
          downstream (QaAskBox's label/input pair) even though none of these
          three ever render visible DOM themselves. */}
      <Suspense fallback={null}>
        <ConnectorReturnToast />
        <DigestClickTracker />
        <AlertClickTracker />
      </Suspense>
      {showOnboarding && <OnboardingModal onComplete={() => setShowOnboarding(false)} />}
      {chartsUnavailable ? (
        <div
          role="status"
          aria-live="polite"
          className="border-b border-destructive/20 bg-destructive/5 px-4 py-3 md:px-6 lg:px-8"
        >
          <p className="text-sm text-foreground">
            Your dashboard data could not be loaded. This is not an empty account, so reload in a
            moment rather than uploading anything.
          </p>
        </div>
      ) : (
        <DemoModeBanner demoState={data.demoState} onUploadClick={goToUpload} />
      )}

      {isLoading && hasAnyData && !hasData ? (
        <div
          className="mx-auto flex max-w-7xl items-center gap-2 px-4 py-3 md:px-6 lg:px-8"
          role="status"
          aria-label="Loading filters"
          data-testid="filter-bar-skeleton"
        >
          <div className="h-9 w-[120px] rounded-full bg-muted animate-skeleton-pulse motion-reduce:animate-none" />
          <div className="h-9 w-[120px] rounded-full bg-muted animate-skeleton-pulse motion-reduce:animate-none" />
          <div className="h-9 w-[80px] rounded-md bg-muted animate-skeleton-pulse motion-reduce:animate-none" />
        </div>
      ) : hasAnyData ? (
        <FilterBar
          filters={filters}
          onFilterChange={applyFilters}
          availableCategories={data.availableCategories ?? []}
        />
      ) : null}

      {/* pb-24 on mobile: clears the fixed ShareFab (bottom-4, 48px tall) so it
          doesn't sit on top of the page's last interactive element. Desktop
          has no FAB, so pb-16 is enough there. */}
      <section
        className="mx-auto max-w-7xl px-4 pt-6 pb-24 md:px-6 md:pb-16 lg:px-8"
        aria-labelledby="dashboard-heading"
      >
        {hasData && (
          <div className="mb-6">
            <h1 id="dashboard-heading" className="font-serif text-3xl font-medium text-foreground">
              {data.orgName}
            </h1>
            {data.dateRange && (
              <p className="mt-1 text-sm text-muted-foreground">
                {data.dateRange.min} to {data.dateRange.max}
              </p>
            )}
            {hasAuth && data.datasetName && (
              <DatasetChip name={data.datasetName} rowCount={data.datasetRowCount ?? 0} />
            )}
          </div>
        )}

        <div ref={captureRef}>
          {hasData && (
            <KpiCards revenueTrend={data.revenueTrend} expenseBreakdown={data.expenseBreakdown} />
          )}

          {/* Mobile only: on desktop the summary is close enough that a button
              to reach it is noise. The charts are what it skips. */}
          {hasData && (
            <JumpToInterpretation targetId="dashboard-interpretation" className="mb-2 md:hidden" />
          )}

          <DashboardCharts
            data={data}
            isLoading={isLoading}
            hasActiveFilters={hasActiveFilters}
            onRetry={() => mutate()}
            onResetFilters={resetFilters}
            onAskAboutPoint={askAboutChartPoint}
          />

          {/* The interpretation follows the charts it describes, and carries the
              id JumpToInterpretation scrolls to. Wrapped here rather than inside
              the component, which returns a fragment with no root. */}
          <div id="dashboard-interpretation" className="scroll-mt-4">
          <DashboardInsights
            datasetId={data.datasetId}
            cachedSummary={cachedIsForThisView ? cachedSummary : undefined}
            cachedMetadata={cachedIsForThisView ? cachedMetadata : undefined}
            cachedStaleAt={cachedIsForThisView ? cachedStaleAt : undefined}
            hasAuth={hasAuth}
            tier={tier}
            cashHistory={cashHistory}
            cashForecast={cashForecast}
            sharing={sharing}
            chartAsk={chartAsk}
            askBoxRef={askBoxRef}
            businessType={businessType}
            teamSize={teamSize}
            onStreamComplete={markAiDone}
          />
          </div>

          {hasAnyData && hasBalance && (
            <CashBalanceStaleBanner
              cashAsOfDate={cashAsOfDate}
              onUpdate={saveCashBalance}
              className="mt-6"
            />
          )}

          {/* Signed-in only: the digest is a Pro feature and the seed dashboard
              has no org whose digest could pause. */}
          {hasAuth && <DigestPausingBanner digestPausesAt={data.digestPausesAt} className="mt-6" />}

          {/* Above the locked cards on purpose. Those three ask for a number the
              owner can supply; this one says no number will help, because the
              connector does not carry costs. Reading them the other way round
              invites typing a fixed-cost figure that still cannot produce a
              margin (DW-279). */}
          <CostBlindNotice
            sources={data.costBlindSources}
            anonymousSources={data.counterpartyBlindSources}
            className="mt-6"
          />

          {needsCashBalance && (
            <LockedInsightCard
              title="Enable Runway"
              description="Add your current cash balance to see how many months of runway you have at your current burn rate."
              inputLabel="Current cash balance"
              onSubmit={saveCashBalance}
              className="mt-6"
            />
          )}

          {needsBreakEvenEnable && (
            <LockedInsightCard
              title="Enable Break-Even Analysis"
              description="Add your monthly fixed costs to see the revenue you need to cover them at your current margin."
              inputLabel="Monthly fixed costs"
              inputMask="currency"
              inputMax={9_999_999}
              onSubmit={saveMonthlyFixedCosts}
              className="mt-6"
            />
          )}
          {needsTaxRate && (
            <LockedInsightCard
              title="Enable Tax Set-Aside"
              description="Add the rate you use for tax and we will show that share of your net profit. We never pick a rate for you, and this is not tax advice."
              inputLabel="Your tax rate (%)"
              inputMask="number"
              inputMax={60}
              submitLabel="Save rate"
              onSubmit={saveTaxRate}
              className="mt-6"
            />
          )}
        </div>

        <ShareFab
          visible={hasData && aiDone}
          status={shareStatus}
          onGenerate={generatePng}
          onDownload={downloadPng}
          onCopy={copyToClipboard}
          onCopyLink={copyLink}
          linkStatus={linkStatus}
          uncopiedLink={uncopiedLink}
          onExportPdf={exportPdf}
          pdfStatus={pdfStatus}
        />
      </section>
    </>
  );
}
