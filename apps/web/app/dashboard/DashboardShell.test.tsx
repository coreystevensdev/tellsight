import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { toast } from 'sonner';

const mockMutate = vi.fn();
const mockPush = vi.fn();
const mockReplace = vi.fn();
let mockSearchParams = new URLSearchParams();
let mockSwrReturn = {
  data: undefined as unknown,
  isLoading: false,
  mutate: mockMutate,
};

// Per-key overrides so tests can feed /org/financials data without changing
// the primary chart-data fallback. Keys starting with '/org/financials' look up
// this map; everything else falls back to mockSwrReturn.
let mockSwrByKey: Record<string, { data: unknown; mutate: Mock }> = {};

vi.mock('swr', () => ({
  default: (key: string | null, _fetcher: unknown, opts: { fallbackData: unknown }) => {
    if (typeof key === 'string' && key in mockSwrByKey) {
      return { ...mockSwrByKey[key], isLoading: false };
    }
    return {
      ...mockSwrReturn,
      data: mockSwrReturn.data ?? opts?.fallbackData,
    };
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  useSearchParams: () => mockSearchParams,
  usePathname: () => '/dashboard',
}));

vi.mock('@/lib/api-client', () => ({
  apiClient: vi.fn(),
}));

let shouldThrow = false;

vi.mock('./charts/RevenueChart', () => ({
  RevenueChart: ({ onPointClick }: { onPointClick?: (m: string) => void }) => {
    if (shouldThrow) throw new Error('Render failed');
    return (
      <div data-testid="revenue-chart">
        <button type="button" onClick={() => onPointClick?.('March 2026')}>revenue point</button>
      </div>
    );
  },
}));

vi.mock('./charts/ExpenseChart', () => ({
  ExpenseChart: ({ onCategoryClick }: { onCategoryClick?: (c: string) => void }) => (
    <div data-testid="expense-chart">
      <button type="button" onClick={() => onCategoryClick?.('Payroll')}>expense bar</button>
    </div>
  ),
}));

const mockScrollIntoView = vi.fn();
let lastAskFromChart: { text: string; nonce: number } | null = null;
vi.mock('./QaAskBox', () => ({
  QaAskBox: ({ askFromChart }: { askFromChart?: { text: string; nonce: number } | null }) => {
    lastAskFromChart = askFromChart ?? null;
    return <div data-testid="qa-ask-box" />;
  },
}));

vi.mock('./charts/ChartSkeleton', () => ({
  ChartSkeleton: ({ variant }: { variant?: string }) => (
    <div data-testid={`skeleton-${variant ?? 'line'}`}>Skeleton</div>
  ),
}));

vi.mock('./charts/LazyChart', () => ({
  LazyChart: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('./SidebarContext', () => ({
  useSidebar: () => ({ setOrgName: vi.fn() }),
}));

// Exposes onFilterChange so a test can drive a filter change. The previous
// stub rendered a bare div, which meant nothing could reach the URL-writing
// path at all: deleting the replaceState call passed all 389 tests.
vi.mock('./FilterBar', () => ({
  FilterBar: ({ onFilterChange }: { onFilterChange: (f: unknown) => void }) => (
    <div data-testid="filter-bar">
      <button
        type="button"
        onClick={() => onFilterChange({ datePreset: 'last-3-months', category: 'Payroll', granularity: 'weekly' })}
      >
        apply filters
      </button>
      <button
        type="button"
        onClick={() => onFilterChange({ datePreset: null, category: null, granularity: 'monthly' })}
      >
        clear filters
      </button>
    </div>
  ),
  computeDateRange: () => null,
}));

let lastRefreshComplete: (() => void) | undefined;
vi.mock('./AiSummaryCard', () => ({
  AiSummaryCard: ({ datasetId, cachedContent, cachedStaleAt, uncopiedShareLink, onRefreshComplete, className }: { datasetId: number | null; cachedContent?: string; cachedStaleAt?: string | null; uncopiedShareLink?: string | null; onRefreshComplete?: () => void; className?: string }) => {
    lastRefreshComplete = onRefreshComplete;
    return (
      <div
        data-testid="ai-summary-card"
        data-dataset-id={datasetId}
        data-cached-stale-at={cachedStaleAt ?? ''}
        data-uncopied-share-link={uncopiedShareLink ?? ''}
        className={className}
      >
        {cachedContent ?? 'AI Summary'}
      </div>
    );
  },
}));

vi.mock('./AiSummaryErrorBoundary', () => ({
  AiSummaryErrorBoundary: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div data-testid="ai-summary-error-boundary" className={className}>{children}</div>
  ),
}));

vi.mock('./TransparencyPanel', () => ({
  TransparencyPanel: () => <div data-testid="transparency-panel" />,
}));

vi.mock('./ShareMenu', () => ({
  ShareFab: ({ uncopiedLink }: { uncopiedLink?: string | null }) => (
    <div data-testid="share-fab" data-uncopied-link={uncopiedLink ?? ''} />
  ),
}));

vi.mock('@/lib/hooks/useShareInsight', () => ({
  useShareInsight: () => ({
    status: 'idle',
    generatePng: vi.fn(),
    downloadPng: vi.fn(),
    copyToClipboard: vi.fn(),
  }),
}));

vi.mock('@/components/ui/sheet', () => ({
  Sheet: ({ children, open }: { children: React.ReactNode; open: boolean }) =>
    open ? <div data-testid="bottom-sheet">{children}</div> : null,
  SheetContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SheetTitle: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

let mockIsMobile = false;
vi.mock('@/lib/hooks/useIsMobile', () => ({
  useIsMobile: () => mockIsMobile,
}));

vi.mock('@/lib/analytics', () => ({
  trackClientEvent: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: {
    warning: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  },
  Toaster: () => null,
}));

const idleShareLink = { status: 'idle', shareUrl: null as string | null, clipboardFailed: false };
let mockShareLink = idleShareLink;
// One instance for the file: the sharing hook resets whenever this changes identity.
const mockForgetLink = vi.fn();
vi.mock('@/lib/hooks/useCreateShareLink', () => ({
  useCreateShareLink: () => ({
    ...mockShareLink,
    errorMsg: null,
    createLink: vi.fn(),
    retryClipboard: vi.fn(),
    forgetLink: mockForgetLink,
  }),
}));

let mockTier = 'free' as 'free' | 'pro';
vi.mock('@/lib/hooks/useSubscription', () => ({
  useSubscription: () => ({
    tier: mockTier,
    isPro: mockTier === 'pro',
    isLoading: false,
    mutate: vi.fn(),
  }),
}));

vi.mock('@/components/common/DemoModeBanner', () => ({
  DemoModeBanner: ({ demoState, onUploadClick }: { demoState: string; onUploadClick: () => void }) => (
    <div data-testid="demo-mode-banner" data-demo-state={demoState}>
      <button onClick={onUploadClick}>Upload CSV</button>
    </div>
  ),
}));

import { DashboardShell } from './DashboardShell';
import { apiClient } from '@/lib/api-client';
import type { ChartData } from 'shared/types';

const fullData: ChartData = {
  revenueTrend: [
    { month: 'Jan', revenue: 5000 },
    { month: 'Feb', revenue: 7000 },
  ],
  expenseBreakdown: [
    { category: 'Payroll', total: 3000 },
    { category: 'Rent', total: 1500 },
  ],
  expenseTrend: [
    { month: 'Jan', Payroll: 3000, Rent: 1500 },
    { month: 'Feb', Payroll: 3200, Rent: 1500 },
  ],
  monthlyComparison: [
    { month: 'Jan', revenue: 5000, expenses: 4500, profit: 500 },
    { month: 'Feb', revenue: 7000, expenses: 4700, profit: 2300 },
  ],
  yoyComparison: [],
  orgName: 'Acme Corp',
  isDemo: false,
  availableCategories: ['Payroll', 'Rent'],
  dateRange: { min: '2025-01-01', max: '2025-12-31' },
  demoState: 'user_only',
  datasetId: 42,
};

const emptyData: ChartData = {
  revenueTrend: [],
  expenseBreakdown: [],
  expenseTrend: [],
  monthlyComparison: [],
  yoyComparison: [],
  orgName: 'Dashboard',
  isDemo: true,
  availableCategories: [],
  dateRange: null,
  demoState: 'seed_only',
  datasetId: null,
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  shouldThrow = false;
  mockIsMobile = false;
  mockTier = 'free';
  mockShareLink = idleShareLink;
  mockSearchParams = new URLSearchParams();
  mockSwrReturn = { data: undefined as unknown, isLoading: false, mutate: mockMutate };
  mockSwrByKey = {};
});

describe('DashboardShell', () => {
  it('renders org name as heading', () => {
    render(<DashboardShell initialData={fullData} />);

    expect(screen.getByRole('heading', { name: 'Acme Corp' })).toBeInTheDocument();
  });

  // The server render that falls back to the demo fetches its summary for the
  // seed dataset. If the session then recovers on the client, the charts and
  // the sidebar name become the org's while that text stays the seed org's, so
  // the reader gets their own revenue under somebody else's interpretation.
  it('withholds a cached summary fetched for a different dataset', () => {
    mockSwrReturn = { data: { ...fullData, datasetId: 42 }, isLoading: false, mutate: mockMutate };

    render(
      <DashboardShell
        initialData={{ ...fullData, datasetId: 1, orgName: 'Sunrise Cafe', isDemo: true }}
        cachedSummary="Sunrise Cafe had a strong month."
        cachedStaleAt="2026-11-26T00:00:00.000Z"
      />,
    );

    const card = screen.getByTestId('ai-summary-card');
    expect(card).toHaveAttribute('data-dataset-id', '42');
    expect(card).not.toHaveTextContent('Sunrise Cafe had a strong month.');
    expect(card).toHaveAttribute('data-cached-stale-at', '');
  });

  // The guard has to stay narrow: both ids agree on every ordinary render, and
  // suppressing the cache there would stream a summary that was already paid for.
  it('passes the cached summary through when both datasets agree', () => {
    mockSwrReturn = { data: { ...fullData, datasetId: 42 }, isLoading: false, mutate: mockMutate };

    render(
      <DashboardShell
        initialData={fullData}
        cachedSummary="Acme Corp had a strong month."
        cachedStaleAt="2026-11-26T00:00:00.000Z"
      />,
    );

    const card = screen.getByTestId('ai-summary-card');
    expect(card).toHaveTextContent('Acme Corp had a strong month.');
    expect(card).toHaveAttribute('data-cached-stale-at', '2026-11-26T00:00:00.000Z');
  });

  it('hands a link the clipboard refused to both share surfaces', () => {
    const shareUrl = 'https://tellsight.example/share/k3y';
    mockShareLink = { status: 'done', shareUrl, clipboardFailed: true };

    render(<DashboardShell initialData={fullData} />);

    expect(screen.getByTestId('ai-summary-card')).toHaveAttribute(
      'data-uncopied-share-link',
      shareUrl,
    );
    expect(screen.getByTestId('share-fab')).toHaveAttribute('data-uncopied-link', shareUrl);
  });

  it('offers no link to copy by hand once the clipboard took it', () => {
    mockShareLink = {
      status: 'done',
      shareUrl: 'https://tellsight.example/share/k3y',
      clipboardFailed: false,
    };

    render(<DashboardShell initialData={fullData} />);

    expect(screen.getByTestId('ai-summary-card')).toHaveAttribute('data-uncopied-share-link', '');
    expect(screen.getByTestId('share-fab')).toHaveAttribute('data-uncopied-link', '');
  });

  it('passes demoState to DemoModeBanner', () => {
    render(<DashboardShell initialData={{ ...fullData, demoState: 'seed_only' }} />);

    expect(screen.getByTestId('demo-mode-banner')).toHaveAttribute('data-demo-state', 'seed_only');
  });

  it('passes user_only demoState when not demo', () => {
    render(<DashboardShell initialData={fullData} />);

    expect(screen.getByTestId('demo-mode-banner')).toHaveAttribute('data-demo-state', 'user_only');
  });

  it('navigates to /upload when banner upload is clicked', () => {
    render(<DashboardShell initialData={{ ...fullData, demoState: 'seed_only' }} />);

    fireEvent.click(screen.getByRole('button', { name: /upload csv/i }));
    expect(mockPush).toHaveBeenCalledWith('/upload');
  });

  it('renders both charts when data exists', () => {
    render(<DashboardShell initialData={fullData} />);

    expect(screen.getByTestId('revenue-chart')).toBeInTheDocument();
    expect(screen.getByTestId('expense-chart')).toBeInTheDocument();
  });

  it('shows FilterBar when data exists', () => {
    render(<DashboardShell initialData={fullData} />);

    expect(screen.getByTestId('filter-bar')).toBeInTheDocument();
  });

  // The page passes chartsUnavailable when the charts fetch failed. Without this
  // branch the shell shows DemoModeBanner's "No data yet. Upload a CSV", which
  // tells a reader their account is empty when the request simply did not land.
  it('says the data could not load rather than claiming the account is empty', () => {
    render(<DashboardShell initialData={emptyData} chartsUnavailable />);

    expect(screen.getByText(/could not be loaded/i)).toBeInTheDocument();
    expect(screen.queryByText(/No data yet/i)).not.toBeInTheDocument();
  });

  it('shows the real empty state when the fetch actually succeeded', () => {
    render(<DashboardShell initialData={emptyData} />);

    expect(screen.queryByText(/could not be loaded/i)).not.toBeInTheDocument();
  });

  it('hides FilterBar when no data', () => {
    render(<DashboardShell initialData={emptyData} />);

    expect(screen.queryByTestId('filter-bar')).not.toBeInTheDocument();
  });

  it('shows FilterBar skeleton during loading when data exists', () => {
    mockSwrReturn = { data: emptyData, isLoading: true, mutate: mockMutate };

    render(<DashboardShell initialData={fullData} />);

    expect(screen.getByTestId('filter-bar-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('filter-bar')).not.toBeInTheDocument();
  });

  it('shows empty state with upload CTA when no data', () => {
    render(<DashboardShell initialData={emptyData} />);

    expect(screen.getByText('Your data is waiting')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Upload a CSV' })).toHaveAttribute('href', '/upload');
  });

  it('shows chart skeletons during loading with no data', () => {
    mockSwrReturn = { data: emptyData, isLoading: true, mutate: mockMutate };

    render(<DashboardShell initialData={emptyData} />);

    expect(screen.getByTestId('skeleton-line')).toBeInTheDocument();
    expect(screen.getByTestId('skeleton-bar')).toBeInTheDocument();
  });

  it('passes cachedStaleAt through to AiSummaryCard', () => {
    const staleAt = '2026-04-17T10:00:00.000Z';
    render(
      <DashboardShell
        initialData={fullData}
        cachedSummary="Prior summary"
        cachedStaleAt={staleAt}
      />,
    );

    const card = screen.getByTestId('ai-summary-card');
    expect(card).toHaveAttribute('data-cached-stale-at', staleAt);
  });

  it('passes empty data-cached-stale-at when null', () => {
    render(
      <DashboardShell
        initialData={fullData}
        cachedSummary="Fresh summary"
        cachedStaleAt={null}
      />,
    );

    const card = screen.getByTestId('ai-summary-card');
    expect(card).toHaveAttribute('data-cached-stale-at', '');
  });

  // A share link snapshots one summary, so the sharing hook has to see which one is showing.
  it.each([
    ['goes stale', { cachedStaleAt: '2026-12-03T00:00:00.000Z' }],
    ['changes', { cachedSummary: 'Acme Corp had a quiet month.' }],
  ])('forgets an uncopied share link when the summary %s', (_, change) => {
    const props = {
      initialData: fullData,
      cachedSummary: 'Acme Corp had a strong month.',
      cachedStaleAt: null,
    };
    const { rerender } = render(<DashboardShell {...props} />);
    mockForgetLink.mockClear();

    rerender(<DashboardShell {...props} {...change} />);

    expect(mockForgetLink).toHaveBeenCalledTimes(1);
  });

  it('forgets an uncopied share link when a refresh finishes, though no prop changed', () => {
    render(
      <DashboardShell
        initialData={fullData}
        cachedSummary="Acme Corp had a strong month."
        cachedStaleAt="2026-12-03T00:00:00.000Z"
      />,
    );
    mockForgetLink.mockClear();

    lastRefreshComplete?.();

    expect(mockForgetLink).toHaveBeenCalledTimes(1);
  });

  it('renders AiSummaryCard with datasetId', () => {
    render(<DashboardShell initialData={fullData} />);

    const card = screen.getByTestId('ai-summary-card');
    expect(card).toBeInTheDocument();
    expect(card).toHaveAttribute('data-dataset-id', '42');
  });

  it('renders AiSummaryCard with null datasetId when no data', () => {
    render(<DashboardShell initialData={emptyData} />);

    const card = screen.getByTestId('ai-summary-card');
    expect(card).toBeInTheDocument();
  });

  it('only renders revenue chart when expense data is empty', () => {
    render(
      <DashboardShell initialData={{ ...fullData, expenseBreakdown: [] }} />,
    );

    expect(screen.getByTestId('revenue-chart')).toBeInTheDocument();
    expect(screen.queryByTestId('expense-chart')).not.toBeInTheDocument();
  });

  it('only renders expense chart when revenue data is empty', () => {
    render(
      <DashboardShell initialData={{ ...fullData, revenueTrend: [] }} />,
    );

    expect(screen.queryByTestId('revenue-chart')).not.toBeInTheDocument();
    expect(screen.getByTestId('expense-chart')).toBeInTheDocument();
  });

  describe('downgrade toast', () => {
    it('shows toast when tier transitions from pro to free', () => {
      mockTier = 'pro';
      const { rerender } = render(
        <DashboardShell initialData={fullData} tier="pro" />,
      );

      expect(toast.warning).not.toHaveBeenCalled();

      mockTier = 'free';
      rerender(<DashboardShell initialData={fullData} tier="free" />);

      expect(toast.warning).toHaveBeenCalledWith(
        "Your Pro subscription has ended. You're now on the free plan.",
      );
    });

    it('does not show toast on initial load as free', () => {
      mockTier = 'free';
      render(<DashboardShell initialData={fullData} />);

      expect(toast.warning).not.toHaveBeenCalled();
    });

    it('does not show toast when tier stays pro', () => {
      mockTier = 'pro';
      const { rerender } = render(
        <DashboardShell initialData={fullData} tier="pro" />,
      );

      rerender(<DashboardShell initialData={fullData} tier="pro" />);

      expect(toast.warning).not.toHaveBeenCalled();
    });
  });

  describe('QuickBooks OAuth return', () => {
    it('fires success toast and strips ?qb=connected', () => {
      mockSearchParams = new URLSearchParams('qb=connected');
      render(<DashboardShell initialData={fullData} />);

      expect(toast.success).toHaveBeenCalledWith(
        'QuickBooks connected',
        expect.objectContaining({ description: expect.stringContaining('Importing') }),
      );
      expect(mockReplace).toHaveBeenCalledWith('/dashboard', { scroll: false });
    });

    it('fires info toast for ?qb=denied', () => {
      mockSearchParams = new URLSearchParams('qb=denied');
      render(<DashboardShell initialData={fullData} />);

      expect(toast.info).toHaveBeenCalledWith(
        'QuickBooks connection cancelled',
        expect.any(Object),
      );
      expect(mockReplace).toHaveBeenCalledWith('/dashboard', { scroll: false });
    });

    it('fires error toast for ?qb=error', () => {
      mockSearchParams = new URLSearchParams('qb=error');
      render(<DashboardShell initialData={fullData} />);

      expect(toast.error).toHaveBeenCalledWith(
        'QuickBooks connection failed',
        expect.any(Object),
      );
      expect(mockReplace).toHaveBeenCalledWith('/dashboard', { scroll: false });
    });

    it('does not fire any toast when qb param is absent', () => {
      mockSearchParams = new URLSearchParams();
      render(<DashboardShell initialData={fullData} />);

      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.info).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(mockReplace).not.toHaveBeenCalled();
    });
  });

  // tier makes hasAuth true. These three all stub mockSwrByKey['/org/financials'],
  // so they always meant to exercise a signed-in dashboard; without the prop they
  // ran as anonymous and only passed because the financials read was ungated.
  describe('break-even locked insight', () => {
    const marginSignalData: ChartData = {
      ...fullData,
      hasMarginSignal: true,
    };

    it('renders the Locked card when hasMarginSignal is true and monthlyFixedCosts is null', () => {
      mockSwrByKey = {
        '/org/financials': { data: { cashOnHand: 15000, cashAsOfDate: '2026-04-15T00:00:00.000Z' }, mutate: vi.fn() },
      };

      render(<DashboardShell initialData={marginSignalData} tier="free" />);

      expect(screen.getByRole('heading', { name: /enable break-even analysis/i })).toBeInTheDocument();
      expect(screen.getByLabelText(/monthly fixed costs/i)).toBeInTheDocument();
    });

    it('does NOT render when hasMarginSignal is false', () => {
      mockSwrByKey = {
        '/org/financials': { data: { cashOnHand: 15000, cashAsOfDate: '2026-04-15T00:00:00.000Z' }, mutate: vi.fn() },
      };

      render(<DashboardShell initialData={{ ...fullData, hasMarginSignal: false }} />);

      expect(screen.queryByRole('heading', { name: /enable break-even analysis/i })).not.toBeInTheDocument();
    });

    it('does NOT render when monthlyFixedCosts is already set', () => {
      mockSwrByKey = {
        '/org/financials': {
          data: { cashOnHand: 15000, cashAsOfDate: '2026-04-15T00:00:00.000Z', monthlyFixedCosts: 5000 },
          mutate: vi.fn(),
        },
      };

      render(<DashboardShell initialData={marginSignalData} tier="free" />);

      expect(screen.queryByRole('heading', { name: /enable break-even analysis/i })).not.toBeInTheDocument();
    });

    it('submits PUT /org/financials with the exact monthlyFixedCosts numeric value', async () => {
      const refreshFn = vi.fn();
      mockSwrByKey = {
        '/org/financials': { data: { cashOnHand: 15000, cashAsOfDate: '2026-04-15T00:00:00.000Z' }, mutate: refreshFn },
      };
      vi.mocked(apiClient).mockResolvedValue({ data: {} as unknown });

      render(<DashboardShell initialData={marginSignalData} tier="free" />);

      const input = screen.getByLabelText(/monthly fixed costs/i);
      fireEvent.change(input, { target: { value: '15000' } });

      const saveBtn = screen.getAllByRole('button', { name: /save/i })[0]!;
      fireEvent.click(saveBtn);

      await vi.waitFor(() => {
        expect(apiClient).toHaveBeenCalledWith('/org/financials', {
          method: 'PUT',
          body: JSON.stringify({ monthlyFixedCosts: 15000 }),
        });
      });
    });
  });

  describe('error boundary', () => {
    it('shows "Unable to load charts" with retry button when a chart throws', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      shouldThrow = true;

      render(<DashboardShell initialData={fullData} />);

      expect(screen.getByText('Unable to load charts')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });

    it('recovers on retry click', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      shouldThrow = true;

      render(<DashboardShell initialData={fullData} />);
      expect(screen.getByText('Unable to load charts')).toBeInTheDocument();

      shouldThrow = false;
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

      expect(screen.queryByText('Unable to load charts')).not.toBeInTheDocument();
      expect(screen.getByTestId('revenue-chart')).toBeInTheDocument();
    });
  });
});

// Filters used to live only in component state, so a reload lost them and a
// filtered view could not be sent to anyone. They are in the URL now, which is
// only true if something actually writes it: deleting the replaceState call
// passed all 389 tests before these existed.
describe('DashboardShell filter URL', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  it('writes the applied filters to the URL', () => {
    const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    render(<DashboardShell initialData={fullData} />);

    fireEvent.click(screen.getByRole('button', { name: 'apply filters' }));

    expect(replaceState).toHaveBeenCalledTimes(1);
    const url = String(replaceState.mock.calls[0]?.[2]);
    expect(new URLSearchParams(url.replace(/^\?/, ''))).toEqual(
      new URLSearchParams('date=last-3-months&category=Payroll&granularity=weekly'),
    );
  });

  // A bare path rather than a trailing "?", so a shared link of an unfiltered
  // dashboard is the same string people already have bookmarked. Driven through
  // the filter bar rather than the filtered empty state, whose render conditions
  // are about data shape: the first version of this test reached for a reset
  // button that never rendered and skipped itself.
  it('clears the query when filters go back to their defaults', () => {
    const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    mockSearchParams = new URLSearchParams('date=last-month');
    render(<DashboardShell initialData={fullData} />);

    fireEvent.click(screen.getByRole('button', { name: 'clear filters' }));

    const url = String(replaceState.mock.calls.at(-1)?.[2]);
    expect(url).not.toContain('?');
    expect(url).not.toContain('date=');
  });

  it('starts from the filters already in the URL', () => {
    mockSearchParams = new URLSearchParams('date=last-year&granularity=weekly');
    const replaceState = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});

    render(<DashboardShell initialData={fullData} />);

    // Reading the URL must not rewrite it, or every page load pushes a history entry.
    expect(replaceState).not.toHaveBeenCalled();
  });
});

// suggestedQuestions notes that the canned questions have to stay generic
// because the metadata path carries only stat-type strings. A chart click is the
// exception: the datum still knows its month or category, so the question can
// name what was actually pointed at.
describe('DashboardShell chart click to ask', () => {
  beforeEach(() => {
    lastAskFromChart = null;
    Element.prototype.scrollIntoView = mockScrollIntoView;
  });

  it('turns a revenue point into a question about that month', () => {
    render(<DashboardShell initialData={fullData} />);

    fireEvent.click(screen.getByRole('button', { name: 'revenue point' }));

    expect(lastAskFromChart?.text).toBe('What happened to revenue in March 2026?');
  });

  it('turns an expense bar into a question about that category', () => {
    render(<DashboardShell initialData={fullData} />);

    fireEvent.click(screen.getByRole('button', { name: 'expense bar' }));

    expect(lastAskFromChart?.text).toBe("What's driving my Payroll spending?");
  });

  // The nonce, not the text, is what tells the ask box a click is new. Without
  // it a second click on the same bar is an unchanged prop and asks nothing.
  it('raises the nonce so the same point can be asked about twice', () => {
    render(<DashboardShell initialData={fullData} />);

    fireEvent.click(screen.getByRole('button', { name: 'expense bar' }));
    const first = lastAskFromChart?.nonce;
    fireEvent.click(screen.getByRole('button', { name: 'expense bar' }));

    expect(first).toBeDefined();
    expect(lastAskFromChart?.nonce).toBeGreaterThan(first!);
  });

  // The ask box renders below the charts since #142, so an answer that arrives
  // off screen looks like the click did nothing.
  it('scrolls the ask box into view', () => {
    render(<DashboardShell initialData={fullData} />);

    fireEvent.click(screen.getByRole('button', { name: 'revenue point' }));

    expect(mockScrollIntoView).toHaveBeenCalled();
  });
});
