'use client';

import { useState } from 'react';

import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription, SheetFooter } from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useIsMobile } from '@/lib/hooks/useIsMobile';
import { useStatDetail } from '@/lib/hooks/useStatDetail';
import { SourceRowsPanel } from './SourceRowsPanel';
import { StatCorrectionForm } from './StatCorrectionForm';

export interface StatDetailSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  datasetId: number | null;
  statId: string | null;
  // Defaults to false, as in QaAskBox: corrections are saved against an account.
  hasAuth?: boolean;
}

function statTypeLabel(statType: string): string {
  return statType.replace(/_/g, ' ');
}

// average and anomaly gate on a transaction count; every other floor
// (sampleSizeFloors.ts, API) measures months of history, so "months" would
// misstate what the number means for those two.
function sampleSizeLabel(statType: string, n: number): string {
  if (statType === 'average' || statType === 'anomaly') {
    return `${n} transaction${n === 1 ? '' : 's'}`;
  }
  // basisValues.length (revenueMetrics.ts) counts prior years with a value
  // for the projected calendar month, not months -- "month" would understate
  // a multi-year history down to a single month.
  if (statType === 'seasonal_projection') {
    return `${n} year${n === 1 ? '' : 's'} of data`;
  }
  // The thinner of two comparison windows (marginMetrics.ts), not the total
  // examined -- saying "N months" alone reads as all the data looked at,
  // when the actual span is roughly double, split for the before-and-after
  // comparison.
  if (statType === 'margin_trend' || statType === 'break_even') {
    return `${n} months on each side of a before-and-after comparison`;
  }
  return `${n} month${n === 1 ? '' : 's'} of data`;
}

interface CitationDetailProps {
  datasetId: number | null;
  statId: string;
  hasAuth: boolean;
}

function CitationDetail({ datasetId, statId, hasAuth }: CitationDetailProps) {
  const { status, data, error } = useStatDetail(datasetId, statId);
  const [showSourceRows, setShowSourceRows] = useState(false);

  return (
    <>
      <SheetHeader>
        <SheetTitle className="first-letter:uppercase">
          {data ? statTypeLabel(data.statType) : 'Citation detail'}
        </SheetTitle>
        <SheetDescription className="sr-only">
          Shows the exact value and arithmetic or method behind this cited figure.
        </SheetDescription>
      </SheetHeader>

      <div
        className="flex flex-col gap-4 overflow-y-auto px-4 pb-6"
        aria-live="polite"
        aria-busy={status === 'loading'}
      >
        {status === 'loading' && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner />
            Loading...
          </div>
        )}

        {status === 'error' && error && (
          <p className="text-sm text-destructive">{error}</p>
        )}

        {status === 'done' && data && (
          <>
            <p className="text-base font-medium text-card-foreground">
              {data.detail.kind === 'formula' ? data.detail.expression : data.detail.methodName}
            </p>
            <dl className="grid grid-cols-2 gap-y-2 text-sm">
              {(data.detail.kind === 'formula' ? data.detail.terms : data.detail.inputs).map((term) => (
                <div key={term.label} className="contents">
                  <dt className="text-muted-foreground">{term.label}</dt>
                  <dd className="text-right font-medium tabular-nums text-card-foreground">{term.value}</dd>
                </div>
              ))}
            </dl>
            {data.belowSampleFloor && (
              <p className="text-sm text-muted-foreground">
                This is based on {sampleSizeLabel(data.statType, data.belowSampleFloor.sampleSize)}, so
                the summary leaves it out.
              </p>
            )}
          </>
        )}

        {showSourceRows && datasetId !== null && (
          <SourceRowsPanel datasetId={datasetId} statId={statId} />
        )}

        {hasAuth && status === 'done' && datasetId !== null && (
          <StatCorrectionForm datasetId={datasetId} statId={statId} />
        )}
      </div>

      {datasetId !== null && (
        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setShowSourceRows((v) => !v)}
            aria-expanded={showSourceRows}
          >
            {showSourceRows ? 'Hide source rows' : 'View source rows'}
          </Button>
        </SheetFooter>
      )}
    </>
  );
}

// Per-claim reconciliation view: fetches the value + arithmetic (or method)
// behind one <cite> tag. Separate from InsightChartSheet (chart drill-down,
// gated on getStatChartConfig covering 6 of 12 stat types) and
// TransparencyPanel (whole-summary methodology, single toggle). This one is
// addressable by stat instance and always has something to show for all 12.
export function StatDetailSheet({ open, onOpenChange, datasetId, statId, hasAuth = false }: StatDetailSheetProps) {
  const isMobile = useIsMobile();
  // Closing clears statId, so the last one is what the sheet shows while it slides out.
  const [shownId, setShownId] = useState(statId);
  if (statId && statId !== shownId) setShownId(statId);

  if (!shownId) return null;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side={isMobile ? 'bottom' : 'right'}
        className={isMobile ? 'h-[85vh] rounded-t-xl' : 'sm:max-w-lg'}
      >
        <CitationDetail
          key={`${datasetId}:${shownId}`}
          datasetId={datasetId}
          statId={shownId}
          hasAuth={hasAuth}
        />
      </SheetContent>
    </Sheet>
  );
}
