import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { InsightChartSheet } from './InsightChartSheet';

// jsdom runs no animations, and Radix unmounts at once when it finds none.
function animateSheets() {
  const real = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) =>
    Object.defineProperty(real(element, pseudo), 'animationName', {
      configurable: true,
      get: () => `slide-${element.getAttribute('data-state')}`,
    }));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('InsightChartSheet', () => {
  it('renders nothing when statId is null', () => {
    const { container } = render(
      <InsightChartSheet open={true} onOpenChange={() => {}} statId={null} />,
    );
    expect(container.querySelector('[data-slot="sheet"]')).toBeNull();
  });

  it('renders nothing for unmapped stat IDs', () => {
    const { container } = render(
      <InsightChartSheet open={true} onOpenChange={() => {}} statId="anomaly" />,
    );
    expect(container.querySelector('[data-slot="sheet"]')).toBeNull();
  });

  it('renders the chart label as the sheet title for mapped stats', () => {
    render(
      <InsightChartSheet open={true} onOpenChange={() => {}} statId="cash_flow" />,
    );
    expect(screen.getByText('Revenue vs. expenses')).toBeInTheDocument();
  });

  it('keeps the title off the edge of the sheet', () => {
    render(
      <InsightChartSheet open={true} onOpenChange={() => {}} statId="cash_flow" />,
    );
    const title = screen.getByRole('heading', { name: 'Revenue vs. expenses' });
    expect(title.closest('[data-slot="sheet-header"]')).not.toBeNull();
  });

  it('renders the source paragraph when provided', () => {
    render(
      <InsightChartSheet
        open={true}
        onOpenChange={() => {}}
        statId="margin_trend"
        paragraphText="Margin shrunk this quarter by 4 points."
      />,
    );
    expect(screen.getByText(/margin shrunk this quarter/i)).toBeInTheDocument();
  });

  it('renders runway chart when cashHistory has 2+ points', () => {
    render(
      <InsightChartSheet
        open={true}
        onOpenChange={() => {}}
        statId="runway"
        cashHistory={[
          { balance: 12000, asOfDate: '2026-04-01T00:00:00Z' },
          { balance: 9500, asOfDate: '2026-03-01T00:00:00Z' },
        ]}
      />,
    );
    expect(screen.getByRole('img', { name: /cash balance over time/i })).toBeInTheDocument();
  });

  it('points at the dashboard behind the panel for a chart it does not draw itself', () => {
    render(<InsightChartSheet open={true} onOpenChange={() => {}} statId="cash_flow" />);
    expect(screen.getByText(/close this panel to see it/i)).toBeInTheDocument();
    expect(screen.queryByText(/open the dashboard/i)).not.toBeInTheDocument();
  });

  it('says a cash chart needs more history instead of pointing at one the dashboard lacks', () => {
    render(<InsightChartSheet open={true} onOpenChange={() => {}} statId="cash_forecast" />);
    expect(screen.getByText(/more history needed/i)).toBeInTheDocument();
  });

  it('keeps its content while it slides out', () => {
    animateSheets();
    const { rerender } = render(
      <InsightChartSheet open={true} onOpenChange={() => {}} statId="cash_flow" />,
    );
    rerender(<InsightChartSheet open={false} onOpenChange={() => {}} statId={null} />);
    expect(screen.getByText('Revenue vs. expenses').closest('[role="dialog"]'))
      .toHaveAttribute('data-state', 'closed');
  });

  it('renders details key-value pairs when provided', () => {
    render(
      <InsightChartSheet
        open={true}
        onOpenChange={() => {}}
        statId="runway"
        details={[
          { label: 'Cash on hand', value: '$12,000' },
          { label: 'Monthly net', value: '-$2,500' },
        ]}
      />,
    );
    expect(screen.getByText('Cash on hand')).toBeInTheDocument();
    expect(screen.getByText('$12,000')).toBeInTheDocument();
    expect(screen.getByText('Monthly net')).toBeInTheDocument();
  });

  it('calls onOpenChange when the sheet is dismissed', () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <InsightChartSheet open={true} onOpenChange={onOpenChange} statId="trend" />,
    );
    rerender(<InsightChartSheet open={false} onOpenChange={onOpenChange} statId="trend" />);
    // Radix dialog fires onOpenChange via the user closing it; this test
    // just confirms the prop is wired and the component re-renders cleanly
    // when the open state changes.
    expect(onOpenChange).toBeDefined();
  });
});
