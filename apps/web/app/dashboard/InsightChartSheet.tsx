'use client';

import { useState } from 'react';

import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { useIsMobile } from '@/lib/hooks/useIsMobile';
import { getStatChartConfig } from './charts/statChartMap';
import { RunwayTrendChart, type CashBalancePoint } from './charts/RunwayTrendChart';

export interface StatDetailPair {
  label: string;
  value: string;
}

export interface InsightChartSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  statId: string | null;
  paragraphText?: string;
  cashHistory?: CashBalancePoint[];
  cashForecast?: CashBalancePoint[];
  details?: StatDetailPair[];
}

export function InsightChartSheet({
  open,
  onOpenChange,
  statId,
  paragraphText,
  cashHistory,
  cashForecast,
  details,
}: InsightChartSheetProps) {
  const isMobile = useIsMobile();
  // Closing clears statId, so the last one is what the sheet shows while it slides out.
  const [shownId, setShownId] = useState(statId);
  if (statId && statId !== shownId) setShownId(statId);
  const config = shownId ? getStatChartConfig(shownId) : null;

  if (!config) return null;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side={isMobile ? 'bottom' : 'right'}
        className={isMobile ? 'h-[85vh] rounded-t-xl' : 'sm:max-w-lg'}
      >
        <SheetHeader>
          <SheetTitle>{config.label}</SheetTitle>
          <SheetDescription className="sr-only">
            Drill-down view for the chart that backs the highlighted insight.
          </SheetDescription>
        </SheetHeader>

        <div className="flex flex-col gap-6 overflow-y-auto px-4 pb-6">
          {paragraphText && (
            <blockquote className="border-l-2 border-primary/40 pl-3 text-sm italic text-muted-foreground">
              {paragraphText}
            </blockquote>
          )}

          <div className="min-h-[220px]">
            {shownId === 'runway' || shownId === 'cash_forecast' ? (
              <RunwayTrendChart
                data={cashHistory ?? []}
                forecast={cashForecast}
                variant="full"
              />
            ) : (
              <div className="flex h-[220px] items-center justify-center rounded-lg border border-dashed border-border px-6 text-center text-sm text-muted-foreground">
                The full chart is with the others on this dashboard. Close this panel to see it.
              </div>
            )}
          </div>

          {details && details.length > 0 && (
            <dl className="grid grid-cols-2 gap-y-2 text-sm">
              {details.map(({ label, value }) => (
                <div key={label} className="contents">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="text-right font-medium tabular-nums text-card-foreground">{value}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
