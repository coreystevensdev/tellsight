'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { cn } from '@/lib/utils';
import { useAiStream, stripDisplayTags } from '@/lib/hooks/useAiStream';
import { trackClientEvent } from '@/lib/analytics';
import type { ShareStatus, LinkStatus } from './ShareMenu';
import { type CashBalancePoint } from './charts/RunwayTrendChart';
import { SummaryText } from './SummaryText';
import { FreePreviewOverlay, PostCompletionFooter } from './AiSummaryCompletion';
import {
  AiSummaryConnecting,
  AiSummaryError,
  AiSummaryNoData,
  StaleSummaryBanner,
  StreamingCursor,
} from './AiSummaryStates';
import { AiSummaryDetailSheets, useAiSummaryDetails } from './AiSummaryDetails';
import { FREE_PREVIEW_WORD_LIMIT, ANALYTICS_EVENTS, SAMPLE_PROMPT_VERSION } from 'shared/constants';

import type { SubscriptionTier, TransparencyMetadata } from 'shared/types';

interface AiSummaryCardProps {
  datasetId: number | null;
  cachedContent?: string;
  cachedMetadata?: TransparencyMetadata | null;
  cachedStaleAt?: string | null;
  // Defaults to false so a caller that forgets it hides the refresh control
  // rather than offering one that 401s.
  hasAuth?: boolean;
  tier?: SubscriptionTier;
  onToggleTransparency?: () => void;
  transparencyOpen?: boolean;
  onMetadataReady?: (metadata: TransparencyMetadata | null) => void;
  onStreamComplete?: () => void;
  // Only a Refresh click's stream fires this. A cache hit ends on 'done' too and saves nothing.
  onRefreshComplete?: () => void;
  onShare?: () => Promise<boolean>;
  onShareDownload?: () => void;
  onShareCopy?: () => Promise<boolean>;
  shareState?: ShareStatus;
  onShareCopyLink?: () => Promise<boolean>;
  shareLinkStatus?: LinkStatus;
  uncopiedShareLink?: string | null;
  onExportPdf?: () => Promise<boolean>;
  pdfStatus?: 'idle' | 'generating' | 'done' | 'error';
  cashHistory?: CashBalancePoint[];
  cashForecast?: CashBalancePoint[];
  className?: string;
}

export function truncateAtWordBoundary(
  text: string,
  maxWords: number,
): { preview: string; wasTruncated: boolean } {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return { preview: text, wasTruncated: false };
  return { preview: words.slice(0, maxWords).join(' '), wasTruncated: true };
}

export function AiSummaryCard({
  datasetId,
  cachedContent,
  cachedMetadata,
  cachedStaleAt,
  hasAuth = false,
  tier,
  onToggleTransparency,
  transparencyOpen,
  onMetadataReady,
  onStreamComplete,
  onRefreshComplete,
  onShare,
  onShareDownload,
  onShareCopy,
  shareState,
  onShareCopyLink,
  shareLinkStatus,
  uncopiedShareLink,
  onExportPdf,
  pdfStatus,
  cashHistory,
  cashForecast,
  className,
}: AiSummaryCardProps) {
  const [refreshing, setRefreshing] = useState(false);
  // Staleness is a comparison against the clock, and the clock reads differently
  // on the server than it does a moment later in the browser. getServerSnapshot
  // pins the server to false, so the markup React renders and the markup it
  // hydrates against agree by construction rather than by argument, and the real
  // answer arrives immediately after hydration.
  //
  // A useState lazy initializer cannot do this: it runs once in the server pass
  // and again in the hydration render, and Date.now() has moved between them.
  //
  // subscribe is a no-op because nothing here emits. Time passing is not an
  // event, so this re-reads on render rather than pushing. That is strictly more
  // current than the mount-only effect it replaces, which could not notice
  // cachedStaleAt changing under it at all.
  const isStale = useSyncExternalStore(
    () => () => {},
    () => (cachedStaleAt ? new Date(cachedStaleAt).getTime() < Date.now() : false),
    () => false,
  );
  const hasCached = !!cachedContent && !refreshing;
  const {
    status,
    text,
    rawText,
    metadata: streamMetadata,
    error,
    code,
    retryable,
    maxRetriesReached,
    retry,
    summarySaved,
  } = useAiStream(hasCached ? null : datasetId);

  // Only an explicit false. Undefined means the server said nothing, which is the free-tier
  // preview's case, and that reader already has its own upgrade message.
  const withheld = summarySaved === false;

  // bindings come from the raw buffer (tags intact). Streaming path uses
  // useAiStream.rawText; cached path parses cachedContent directly. Both
  // strip tags for display via stripDisplayTags so the user never sees a
  // raw <stat id="..."/> token regardless of code path.
  const sourceText = hasCached ? (cachedContent ?? '') : rawText;
  const details = useAiSummaryDetails(sourceText, status === 'done' || hasCached);

  const displayText = hasCached ? stripDisplayTags(cachedContent ?? '') : text;

  const refreshInsights = () => {
    trackClientEvent(ANALYTICS_EVENTS.AI_SUMMARY_REQUESTED, { reason: 'stale_refresh' });
    setRefreshing(true);
  };

  // Metadata comes with the stream, or with the stored summary the page was rendered with.
  const metadata = streamMetadata ?? cachedMetadata ?? null;
  const isSample = metadata?.promptVersion === SAMPLE_PROMPT_VERSION;

  useEffect(() => {
    onMetadataReady?.(metadata);
  }, [metadata, onMetadataReady]);

  useEffect(() => {
    if (status === 'done' || status === 'timeout') onStreamComplete?.();
  }, [status, onStreamComplete]);

  useEffect(() => {
    if (refreshing && (status === 'done' || status === 'timeout')) onRefreshComplete?.();
  }, [refreshing, status, onRefreshComplete]);

  const router = useRouter();
  const goToBilling = () => {
    trackClientEvent(ANALYTICS_EVENTS.SUBSCRIPTION_UPGRADE_INTENDED);
    router.push('/billing');
  };

  // cached content, AI is already "done"
  useEffect(() => {
    if (hasCached) onStreamComplete?.();
  }, [hasCached, onStreamComplete]);

  // Said once, in the session it happened. Nothing persists a withheld summary, so a reload shows
  // the ordinary empty card: that is accepted, not an oversight.
  const withheldNotice = withheld ? (
    <p
      id="ai-summary-withheld"
      className="mt-3 border-l-2 border-accent-warm pl-3 text-xs text-warning"
      role="status"
      aria-live="polite"
    >
      {status === 'timeout'
        ? 'This summary was not saved because it did not finish. Generate it again when you need it.'
        : 'This summary was not saved. Some of its figures did not match your data, so it will not be reused or shared.'}
    </p>
  ) : null;

  const completionFooter = (
    <PostCompletionFooter
      isSample={isSample}
      onToggleTransparency={onToggleTransparency}
      transparencyOpen={transparencyOpen}
      onShare={onShare}
      onShareDownload={onShareDownload}
      onShareCopy={onShareCopy}
      shareState={shareState}
      onShareCopyLink={onShareCopyLink}
      shareLinkStatus={shareLinkStatus}
      uncopiedShareLink={uncopiedShareLink}
      onExportPdf={onExportPdf}
      pdfStatus={pdfStatus}
    />
  );

  const detailSheets = (
    <AiSummaryDetailSheets
      datasetId={datasetId}
      openStatId={details.openStatId}
      openParagraphText={details.openParagraphText}
      openCiteId={details.openCiteId}
      closeStat={details.closeStat}
      closeCite={details.closeCite}
      cashHistory={cashHistory}
      cashForecast={cashForecast}
      hasAuth={hasAuth}
    />
  );

  if (hasCached) {
    const isFree = tier === 'free';
    const { preview, wasTruncated } = isFree
      ? truncateAtWordBoundary(cachedContent!, FREE_PREVIEW_WORD_LIMIT)
      : { preview: cachedContent!, wasTruncated: false };

    return (
      <div
        className={cn('min-w-0 border-t-2 border-accent-warm bg-ai-surface p-5 md:p-8', className)}
        role="region"
        aria-label="AI business summary"
      >
        {/* hasAuth, not just isStale: refreshing streams over the protected
            route, so offering it to a signed-out visitor 401s and replaces the
            summary it was meant to update. The anonymous path reads the RSC
            cache and has nothing to refresh anyway. */}
        {isStale && hasAuth && (
          <StaleSummaryBanner onRefresh={refreshInsights} disabled={datasetId === null} />
        )}
        <h3 className="mb-4 font-serif text-lg font-medium text-card-foreground">Analysis</h3>
        {wasTruncated ? (
          <FreePreviewOverlay
            previewText={stripDisplayTags(preview)}
            isSample={isSample}
            onUpgrade={goToBilling}
          />
        ) : (
          <>
            <SummaryText
              text={displayText}
              bindings={details.bindings}
              citations={details.citations}
              onOpenStat={details.openStat}
              onOpenCite={details.openCite}
              cashHistory={cashHistory}
              cashForecast={cashForecast}
              isMobile={details.isMobile}
            />
            {completionFooter}
          </>
        )}
        {detailSheets}
      </div>
    );
  }

  if (status === 'idle') return null;

  // free preview from SSE, backend truncated + sent upgrade_required
  if (status === 'free_preview') {
    return (
      <div
        className={cn('min-w-0 border-t-2 border-accent-warm bg-ai-surface p-5 md:p-8', className)}
        role="region"
        aria-label="AI business summary"
      >
        <FreePreviewOverlay previewText={text} onUpgrade={goToBilling} />
      </div>
    );
  }

  if (status === 'connecting') {
    return <AiSummaryConnecting className={className} />;
  }

  if (status === 'timeout') {
    return (
      <div
        className={cn('min-w-0 border-t-2 border-accent-warm bg-ai-surface p-5 md:p-8', className)}
        role="region"
        aria-label="AI business summary"
      >
        <div aria-live="polite">
          <SummaryText
            text={text}
            bindings={details.bindings}
            citations={details.citations}
            onOpenStat={details.openStat}
            onOpenCite={details.openCite}
            cashHistory={cashHistory}
            cashForecast={cashForecast}
            isMobile={details.isMobile}
          />
        </div>
        <hr className="my-4 border-muted" />
        <p className="text-sm italic text-muted-foreground">
          We focused on the most important findings to keep things quick.
        </p>
        {withheldNotice}
        {completionFooter}
        {detailSheets}
      </div>
    );
  }

  // Ahead of the error branch on purpose: NOT_FOUND from the summary route means
  // the dataset holds no rows, which the route refuses instead of summarizing.
  if (status === 'error' && code === 'NOT_FOUND') {
    return <AiSummaryNoData className={className} />;
  }

  if (status === 'error') {
    return (
      <AiSummaryError
        code={code}
        error={error}
        retryable={retryable}
        maxRetriesReached={maxRetriesReached}
        onRetry={retry}
        className={className}
      />
    );
  }

  const isActive = status === 'streaming';
  const isDone = status === 'done';

  return (
    <div
      className={cn(
        'min-w-0 border-t-2 border-accent-warm bg-ai-surface p-5 md:p-8',
        isDone && 'animate-settle motion-reduce:animate-none',
        className,
      )}
      role="region"
      aria-label="AI business summary"
    >
      <h3 className="mb-4 font-serif text-lg font-medium text-card-foreground">Analysis</h3>
      <div
        aria-live="polite"
        aria-busy={isActive}
        aria-describedby={withheld ? 'ai-summary-withheld' : undefined}
        className={withheld ? 'opacity-80' : undefined}
      >
        <SummaryText
          text={text}
          bindings={isDone ? details.bindings : undefined}
          citations={isDone ? details.citations : undefined}
          onOpenStat={isDone ? details.openStat : undefined}
          onOpenCite={isDone ? details.openCite : undefined}
          cashHistory={cashHistory}
          cashForecast={cashForecast}
          isMobile={details.isMobile}
        />
        {isActive && <StreamingCursor />}
      </div>
      {withheldNotice}
      {isDone && completionFooter}
      {detailSheets}
    </div>
  );
}
