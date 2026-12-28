import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { AI_DISCLAIMER } from 'shared/constants';
import { stripDisplayTags } from '@/lib/hooks/aiStreamProtocol';
import { AiSummaryCard, truncateAtWordBoundary } from './AiSummaryCard';
import { AiSummaryErrorBoundary } from './AiSummaryErrorBoundary';

const mockPush = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

// ShareMenu imports useIsMobile which calls matchMedia at module scope
vi.mock('@/lib/hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}));

const mockUseAiStream = vi.fn();

vi.mock('@/lib/hooks/useAiStream', () => ({
  useAiStream: (...args: unknown[]) => mockUseAiStream(...args),
  stripDisplayTags: (raw: string) => raw.replace(/<(?:stat|cite)\s+id="[^"]+"\s*\/>/g, ''),
}));

const mockTrackClientEvent = vi.fn();
vi.mock('@/lib/analytics', () => ({
  trackClientEvent: (...args: unknown[]) => mockTrackClientEvent(...args),
}));

afterEach(cleanup);

function defaultHookReturn(overrides = {}) {
  return {
    status: 'idle',
    text: '',
    rawText: '',
    metadata: null,
    error: null,
    code: null,
    retryable: false,
    retryCount: 0,
    maxRetriesReached: false,
    start: vi.fn(),
    cancel: vi.fn(),
    retry: vi.fn(),
    ...overrides,
  };
}

describe('AiSummaryCard', () => {
  it('renders nothing when idle and no cached content', () => {
    mockUseAiStream.mockReturnValue(defaultHookReturn());

    const { container } = render(<AiSummaryCard datasetId={null} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders cached content immediately without streaming', () => {
    mockUseAiStream.mockReturnValue(defaultHookReturn());

    render(<AiSummaryCard datasetId={null} cachedContent="Pre-generated summary" />);
    expect(screen.getByText('Pre-generated summary')).toBeTruthy();
    expect(mockUseAiStream).toHaveBeenCalledWith(null);
  });

  it('shows skeleton with analyzing label when connecting', () => {
    mockUseAiStream.mockReturnValue(defaultHookReturn({ status: 'connecting' }));

    render(<AiSummaryCard datasetId={42} />);
    expect(screen.getByText('Analyzing your data...')).toBeTruthy();
  });

  it('shows streaming text with cursor', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'streaming', text: 'Revenue is growing' }),
    );

    render(<AiSummaryCard datasetId={42} />);
    expect(screen.getByText('Revenue is growing')).toBeTruthy();
    expect(screen.getByText('▋')).toBeTruthy();
  });

  it('shows completed text with post-completion footer', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'done', text: 'Full analysis complete.' }),
    );

    render(<AiSummaryCard datasetId={42} />);
    expect(screen.getByText('Full analysis complete.')).toBeTruthy();
    expect(screen.getByText(/How I reached this conclusion/)).toBeTruthy();
    expect(screen.queryByText('▋')).toBeNull();
  });

  // -- timeout state --

  it('renders partial text with timeout message', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'timeout', text: 'Partial analysis here' }),
    );

    render(<AiSummaryCard datasetId={42} />);
    expect(screen.getByText('Partial analysis here')).toBeTruthy();
    expect(
      screen.getByText('We focused on the most important findings to keep things quick.'),
    ).toBeTruthy();
  });

  it('renders post-completion footer in timeout state', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'timeout', text: 'partial' }),
    );

    render(<AiSummaryCard datasetId={42} />);
    expect(screen.getByText(/How I reached this conclusion/)).toBeTruthy();
  });

  it('renders hr divider in timeout state', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'timeout', text: 'partial' }),
    );

    const { container } = render(<AiSummaryCard datasetId={42} />);
    expect(container.querySelector('hr')).toBeTruthy();
  });

  // -- error state --

  // PR 439 made the summary route refuse a dataset with no rows rather than pay
  // Claude to write a paragraph about having nothing. That refusal arrives as a
  // 404, and routing it through the error state painted an absence destructive,
  // announced it assertively, and told the reader their data was unaffected.
  it('treats a dataset with no rows as an absence, not a failure', () => {
    const mockRetry = vi.fn();
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'error',
        error: 'No data to summarize for this dataset',
        code: 'NOT_FOUND',
        retryable: false,
        retry: mockRetry,
      }),
    );

    const { container } = render(<AiSummaryCard datasetId={42} />);

    expect(screen.getByText(/Nothing to interpret yet/)).toBeTruthy();
    // Retrying cannot create rows, so no affordance offers it.
    expect(screen.queryByText('Try again')).toBeNull();
    // And the contradiction is gone: nothing claims the data is unaffected.
    expect(screen.queryByText(/data and charts are unaffected/)).toBeNull();
    expect(container.querySelector('.border-destructive')).toBeNull();
    expect(container.querySelector('[aria-live="assertive"]')).toBeNull();
  });

  it('shows error state with Try again button when retryable', () => {
    const mockRetry = vi.fn();
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'error',
        error: 'upstream 503 from the model gateway',
        code: 'AI_UNAVAILABLE',
        retryable: true,
        retry: mockRetry,
      }),
    );

    render(<AiSummaryCard datasetId={42} />);
    expect(
      screen.getByText('The AI service is not responding. Nothing else on the page is affected.'),
    ).toBeTruthy();
    expect(screen.getByText('Try again')).toBeTruthy();
  });

  it('shows user-friendly message based on error code', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'error',
        error: 'raw error',
        code: 'RATE_LIMITED',
        retryable: false,
      }),
    );

    render(<AiSummaryCard datasetId={42} />);
    expect(screen.getByText(/hit the request limit/)).toBeTruthy();
  });

  // userMessage falls through to the API's own wording for any code it does not
  // know, so an unmapped 401 printed "Missing access token" where the analysis
  // had been. That string is the API talking to a developer.
  it('does not print the API wording for an expired session', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'error',
        error: 'Missing access token',
        code: 'AUTHENTICATION_REQUIRED',
        retryable: false,
      }),
    );

    render(<AiSummaryCard datasetId={42} />);
    expect(screen.queryByText('Missing access token')).toBeNull();
    expect(screen.getByText(/session expired/i)).toBeTruthy();
  });

  it('hides retry button when not retryable', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'error',
        error: 'auth fail',
        code: 'AI_AUTH_ERROR',
        retryable: false,
      }),
    );

    render(<AiSummaryCard datasetId={42} />);
    expect(screen.queryByText('Try again')).toBeNull();
  });

  it('shows an out-of-retries note when max retries reached', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'error',
        error: 'fail',
        code: 'AI_UNAVAILABLE',
        retryable: true,
        retryCount: 3,
        maxRetriesReached: true,
      }),
    );

    render(<AiSummaryCard datasetId={42} />);
    expect(screen.queryByText('Try again')).toBeNull();
    expect(screen.getByText('Out of retries. Try again in a few minutes.')).toBeTruthy();
  });

  it('calls retry when Try again is clicked', () => {
    const mockRetry = vi.fn();
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'error',
        error: 'fail',
        code: 'AI_UNAVAILABLE',
        retryable: true,
        retry: mockRetry,
      }),
    );

    render(<AiSummaryCard datasetId={42} />);
    const button = screen.getByRole('button', { name: 'Try again' });
    expect((button as HTMLButtonElement).disabled).toBe(false);

    act(() => {
      fireEvent.click(button);
    });

    expect(mockRetry).toHaveBeenCalledOnce();
  });

  it('shows reassurance message in error state', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'error',
        error: 'fail',
        retryable: true,
      }),
    );

    render(<AiSummaryCard datasetId={42} />);
    expect(screen.getByText('Your data and charts are unaffected.')).toBeTruthy();
  });

  // -- free_preview --

  it('renders preview text with blur overlay and UpgradeCta for free_preview', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'free_preview', text: 'Here is a preview of your analysis' }),
    );

    render(<AiSummaryCard datasetId={42} />);
    expect(screen.getByText('Here is a preview of your analysis')).toBeTruthy();
    expect(screen.getByText('Unlock full analysis')).toBeTruthy();
    expect(screen.getByLabelText(/upgrade to pro subscription/i)).toBeTruthy();
  });

  // The legal posture requires a disclaimer on every AI summary. Hiding
  // PostCompletionFooter for free_preview is correct for share, export and
  // transparency, and was wrong for the disclaimer, which used to live inside
  // it. Asserted in both states so restoring that coupling fails here.
  it.each([
    ['free_preview', { status: 'free_preview' as const, text: 'preview' }],
    ['done', { status: 'done' as const, text: 'the full analysis' }],
  ])('renders the AI disclaimer in %s state', (_label, hookState) => {
    mockUseAiStream.mockReturnValue(defaultHookReturn(hookState));

    render(<AiSummaryCard datasetId={42} />);

    expect(screen.getByText(AI_DISCLAIMER)).toBeTruthy();
  });

  it.each([
    ['sample', 'whole', 'Sample analysis, not financial advice.'],
    ['sample', 'cut short for the free tier', 'Sample analysis, not financial advice.'],
    ['v2.4', 'whole', AI_DISCLAIMER],
    ['v2.4', 'cut short for the free tier', AI_DISCLAIMER],
  ])('says who wrote a stored summary marked %s and shown %s', (promptVersion, shown, line) => {
    mockUseAiStream.mockReturnValue(defaultHookReturn());

    render(
      <AiSummaryCard
        datasetId={null}
        cachedContent={'Payroll jumped in October. '.repeat(shown === 'whole' ? 1 : 50)}
        tier="free"
        cachedMetadata={{
          statTypes: ['anomaly'],
          categoryCount: 1,
          insightCount: 1,
          scoringWeights: { novelty: 0, actionability: 0, specificity: 0 },
          promptVersion,
          generatedAt: '2026-12-27T00:00:00.000Z',
        }}
      />,
    );

    expect(screen.getAllByText(/not financial advice/i).map((p) => p.textContent)).toEqual([line]);
  });

  it('hides PostCompletionFooter in free_preview state', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'free_preview', text: 'preview' }),
    );

    render(<AiSummaryCard datasetId={42} />);
    expect(screen.queryByText(/How I reached this conclusion/)).toBeNull();
  });

  it('renders blurred placeholder text with aria-hidden', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'free_preview', text: 'preview' }),
    );

    const { container } = render(<AiSummaryCard datasetId={42} />);
    const blurredSection = container.querySelector('[aria-hidden="true"].relative');
    expect(blurredSection).toBeTruthy();
    expect(blurredSection!.querySelector('.blur-sm')).toBeTruthy();
  });

  it('truncates cached content for free tier and shows UpgradeCta', () => {
    mockUseAiStream.mockReturnValue(defaultHookReturn());
    const longContent = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');

    render(<AiSummaryCard datasetId={null} cachedContent={longContent} tier="free" />);
    expect(screen.getByText('Unlock full analysis')).toBeTruthy();
    expect(screen.queryByText(/How I reached this conclusion/)).toBeNull();
  });

  it('renders full cached content for pro tier', () => {
    mockUseAiStream.mockReturnValue(defaultHookReturn());
    const content = 'Full pro analysis content.';

    render(<AiSummaryCard datasetId={null} cachedContent={content} tier="pro" />);
    expect(screen.getByText('Full pro analysis content.')).toBeTruthy();
    expect(screen.getByText(/How I reached this conclusion/)).toBeTruthy();
    expect(screen.queryByText('Unlock full analysis')).toBeNull();
  });

  it('renders full cached content when no tier specified (anonymous)', () => {
    mockUseAiStream.mockReturnValue(defaultHookReturn());

    render(<AiSummaryCard datasetId={null} cachedContent="Seed summary for visitors" />);
    expect(screen.getByText('Seed summary for visitors')).toBeTruthy();
    expect(screen.getByText(/How I reached this conclusion/)).toBeTruthy();
    expect(screen.queryByText('Unlock full analysis')).toBeNull();
  });

  it('passes a link the clipboard refused down to the share menu', () => {
    mockUseAiStream.mockReturnValue(defaultHookReturn());
    const link = 'https://tellsight.example/share/k3y';

    render(
      <AiSummaryCard
        datasetId={42}
        cachedContent="Revenue held up this month."
        tier="pro"
        onShare={async () => true}
        onShareDownload={() => {}}
        onShareCopy={async () => true}
        onShareCopyLink={async () => false}
        uncopiedShareLink={link}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));

    expect(screen.getByRole('textbox', { name: 'Share link' })).toHaveValue(link);
  });

  // -- accessibility --

  it('has correct accessibility attributes during streaming', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'streaming', text: 'Partial text' }),
    );

    render(<AiSummaryCard datasetId={42} />);

    const region = screen.getByRole('region', { name: 'AI business summary' });
    expect(region).toBeTruthy();

    const liveRegion = region.querySelector('[aria-live="polite"]');
    expect(liveRegion).toBeTruthy();
    expect(liveRegion!.getAttribute('aria-busy')).toBe('true');
  });

  it('sets aria-busy false when done', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'done', text: 'Done text' }),
    );

    render(<AiSummaryCard datasetId={42} />);

    const region = screen.getByRole('region', { name: 'AI business summary' });
    const liveRegion = region.querySelector('[aria-live="polite"]');
    expect(liveRegion!.getAttribute('aria-busy')).toBe('false');
  });

  it('uses aria-live assertive on error state', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'error',
        error: 'fail',
        retryable: true,
      }),
    );

    render(<AiSummaryCard datasetId={42} />);

    const region = screen.getByRole('region', { name: 'AI business summary' });
    const assertiveRegion = region.querySelector('[aria-live="assertive"]');
    expect(assertiveRegion).toBeTruthy();
  });

  // -- error boundary --

  it('error boundary catches render errors and shows fallback', () => {
    function Thrower(): never {
      throw new Error('render crash');
    }

    // suppress React error boundary console noise
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <AiSummaryErrorBoundary className="mb-6">
        <Thrower />
      </AiSummaryErrorBoundary>,
    );

    expect(screen.getByText('The analysis could not be displayed.')).toBeTruthy();
    expect(screen.getByText('Your data and charts are unaffected.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();

    spy.mockRestore();
  });

  it('error boundary resets and re-renders children on Try again', () => {
    let shouldThrow = true;
    function MaybeThrower() {
      if (shouldThrow) throw new Error('boom');
      return <p>recovered</p>;
    }

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <AiSummaryErrorBoundary>
        <MaybeThrower />
      </AiSummaryErrorBoundary>,
    );

    expect(screen.getByText('The analysis could not be displayed.')).toBeTruthy();

    shouldThrow = false;
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    });

    expect(screen.getByText('recovered')).toBeTruthy();
    expect(screen.queryByText('The analysis could not be displayed.')).toBeNull();

    spy.mockRestore();
  });

  // -- reduced motion --

  it('renders streaming cursor with reduced-motion class', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'streaming', text: 'text' }),
    );

    const { container } = render(<AiSummaryCard datasetId={42} />);
    const cursor = container.querySelector('[aria-hidden="true"]');
    expect(cursor).toBeTruthy();
    expect(cursor!.className).toContain('motion-reduce:animate-none');
  });

  // -- transparency button --

  it('transparency button calls onToggleTransparency in done state', () => {
    const toggle = vi.fn();
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'done', text: 'analysis' }),
    );

    render(
      <AiSummaryCard datasetId={42} onToggleTransparency={toggle} transparencyOpen={false} />,
    );
    fireEvent.click(screen.getByText(/How I reached this conclusion/));
    expect(toggle).toHaveBeenCalledOnce();
  });

  it('transparency button has aria-expanded attribute', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'done', text: 'analysis' }),
    );

    render(
      <AiSummaryCard datasetId={42} onToggleTransparency={vi.fn()} transparencyOpen={true} />,
    );
    const btn = screen.getByText(/How I reached this conclusion/);
    expect(btn.getAttribute('aria-expanded')).toBe('true');
  });

  it('transparency button works in timeout state', () => {
    const toggle = vi.fn();
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'timeout', text: 'partial' }),
    );

    render(
      <AiSummaryCard datasetId={42} onToggleTransparency={toggle} transparencyOpen={false} />,
    );
    fireEvent.click(screen.getByText(/How I reached this conclusion/));
    expect(toggle).toHaveBeenCalledOnce();
  });

  it('transparency button is disabled when no handler provided', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'done', text: 'analysis' }),
    );

    render(<AiSummaryCard datasetId={42} />);
    const btn = screen.getByText(/How I reached this conclusion/);
    expect((btn as HTMLButtonElement).disabled).toBe(true);
  });

  describe('stale banner', () => {
    it('does not render banner when cachedStaleAt is null', () => {
      mockUseAiStream.mockReturnValue(defaultHookReturn());

      render(<AiSummaryCard datasetId={42} cachedContent="Prior summary" cachedStaleAt={null} />);

      expect(screen.queryByText('Your data has been updated')).toBeNull();
      expect(screen.getByText('Prior summary')).toBeTruthy();
    });

    // Staleness is a comparison against the clock, and the clock has moved by the
    // time the browser hydrates what the server rendered. getServerSnapshot pins
    // the server to "not stale" so both sides agree; without it the server can
    // emit the banner and the client can decide not to, which is a hydration
    // mismatch rather than a flash. Every other test here runs client-side and
    // cannot see that half.
    it('omits the staleness banner server-side even when the summary is stale', () => {
      mockUseAiStream.mockReturnValue(defaultHookReturn());
      const past = new Date(Date.now() - 60_000).toISOString();

      const html = renderToString(
        <AiSummaryCard datasetId={42} cachedContent="Prior summary" cachedStaleAt={past} />,
      );

      expect(html).not.toContain('Your data has been updated');
    });

    it('renders banner with Refresh button when cachedStaleAt is in the past', () => {
      mockUseAiStream.mockReturnValue(defaultHookReturn());
      const past = new Date(Date.now() - 60_000).toISOString();

      render(
        <AiSummaryCard datasetId={42} cachedContent="Prior summary" cachedStaleAt={past} hasAuth />,
      );

      expect(screen.getByText('Your data has been updated')).toBeTruthy();
      expect(screen.getByRole('button', { name: /refresh insights/i })).toBeTruthy();
    });

    it('does not render banner when cachedStaleAt is in the future', () => {
      mockUseAiStream.mockReturnValue(defaultHookReturn());
      const future = new Date(Date.now() + 60_000).toISOString();

      render(
        <AiSummaryCard datasetId={42} cachedContent="Prior summary" cachedStaleAt={future} />,
      );

      expect(screen.queryByText('Your data has been updated')).toBeNull();
    });

    it('clicking Refresh triggers streaming path by dropping cached content', () => {
      mockUseAiStream.mockReturnValue(defaultHookReturn({ status: 'connecting' }));
      const past = new Date(Date.now() - 60_000).toISOString();

      render(
        <AiSummaryCard datasetId={42} cachedContent="Prior summary" cachedStaleAt={past} hasAuth />,
      );

      // before click, cached content shown, stream hook called with null
      expect(screen.getByText('Prior summary')).toBeTruthy();
      expect(mockUseAiStream).toHaveBeenLastCalledWith(null);

      fireEvent.click(screen.getByRole('button', { name: /refresh insights/i }));

      // after click, skeleton renders, hook called with the real datasetId
      expect(mockUseAiStream).toHaveBeenLastCalledWith(42);
      expect(screen.queryByText('Your data has been updated')).toBeNull();
      // the API counts the request itself, so a client event would count it twice
      expect(mockTrackClientEvent).not.toHaveBeenCalled();
    });

    it('Refresh button is disabled when datasetId is null', () => {
      mockUseAiStream.mockReturnValue(defaultHookReturn());
      const past = new Date(Date.now() - 60_000).toISOString();

      render(
        <AiSummaryCard datasetId={null} cachedContent="Prior summary" cachedStaleAt={past} hasAuth />,
      );

      const btn = screen.getByRole('button', { name: /refresh insights/i }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    });

    // The live demo shipped this: a signed-out visitor got the banner, clicked
    // the only control on it, and the 401 replaced the whole summary with
    // "Missing access token". Refresh streams over the protected route, and the
    // anonymous path reads the RSC cache, so there is nothing to refresh.
    it('hides the banner from a signed-out visitor even when the summary is stale', () => {
      mockUseAiStream.mockReturnValue(defaultHookReturn());
      const past = new Date(Date.now() - 60_000).toISOString();

      render(
        <AiSummaryCard datasetId={42} cachedContent="Prior summary" cachedStaleAt={past} />,
      );

      expect(screen.queryByText('Your data has been updated')).toBeNull();
      expect(screen.queryByRole('button', { name: /refresh insights/i })).toBeNull();
      // Positive control: the summary itself still renders, so this is not
      // passing on an empty card.
      expect(screen.getByText('Prior summary')).toBeTruthy();
    });

    it.each(['done', 'timeout'])(
      'calls onRefreshComplete once a refresh ends with %s',
      (status) => {
        mockUseAiStream.mockImplementation((id: number | null) =>
          defaultHookReturn(id === null ? {} : { status, text: 'Fresh summary' }),
        );
        const onRefreshComplete = vi.fn();
        const past = new Date(Date.now() - 60_000).toISOString();

        render(
          <AiSummaryCard
            datasetId={42}
            cachedContent="Prior summary"
            cachedStaleAt={past}
            hasAuth
            onRefreshComplete={onRefreshComplete}
          />,
        );
        expect(onRefreshComplete).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: /refresh insights/i }));

        expect(screen.getByText('Fresh summary')).toBeTruthy();
        expect(onRefreshComplete).toHaveBeenCalledTimes(1);
      },
    );

    // After a breakpoint remount this is a cache hit of the summary a link was made from.
    it('does not call onRefreshComplete for a summary nobody refreshed', () => {
      mockUseAiStream.mockReturnValue(
        defaultHookReturn({ status: 'done', text: 'Cached summary' }),
      );
      const onRefreshComplete = vi.fn();

      render(<AiSummaryCard datasetId={42} hasAuth onRefreshComplete={onRefreshComplete} />);

      expect(screen.getByText('Cached summary')).toBeTruthy();
      expect(onRefreshComplete).not.toHaveBeenCalled();
    });
  });
});

describe('truncateAtWordBoundary', () => {
  it('returns original text when under limit', () => {
    const result = truncateAtWordBoundary('hello world', 10);
    expect(result).toEqual({ preview: 'hello world', wasTruncated: false });
  });

  it('truncates at word boundary', () => {
    const text = 'one two three four five';
    const result = truncateAtWordBoundary(text, 3);
    expect(result).toEqual({ preview: 'one two three', wasTruncated: true });
  });

  it('handles exact word count', () => {
    const result = truncateAtWordBoundary('a b c', 3);
    expect(result).toEqual({ preview: 'a b c', wasTruncated: false });
  });

  it('handles empty string', () => {
    const result = truncateAtWordBoundary('', 150);
    expect(result).toEqual({ preview: '', wasTruncated: false });
  });
});

describe('AiSummaryCard chart bindings', () => {
  it('renders thumbnail next to a tagged paragraph in done state', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'done',
        text: 'Runway is 3.2 months  worth watching.\n\nAnother paragraph.',
        rawText: 'Runway is 3.2 months <stat id="runway"/> worth watching.\n\nAnother paragraph.',
      }),
    );

    render(
      <AiSummaryCard
        datasetId={1}
        cashHistory={[
          { balance: 12000, asOfDate: '2026-04-01T00:00:00Z' },
          { balance: 9500, asOfDate: '2026-03-01T00:00:00Z' },
        ]}
      />,
    );

    expect(
      screen.getByRole('button', { name: /open cash balance over time drill-down/i }),
    ).toBeInTheDocument();
  });

  it('opens drill-down sheet and fires insight.chart_opened analytics', () => {
    mockTrackClientEvent.mockClear();
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'done',
        text: 'Cash flow burning  this month.',
        rawText: 'Cash flow burning <stat id="cash_flow"/> this month.',
      }),
    );

    render(<AiSummaryCard datasetId={1} />);

    fireEvent.click(
      screen.getByRole('button', { name: /open revenue vs\. expenses drill-down/i }),
    );

    expect(mockTrackClientEvent).toHaveBeenCalledWith('insight.chart_opened', {
      statType: 'cash_flow',
      paragraphIndex: 0,
      viewport: 'desktop',
    });

    // sheet opens as a Radix dialog, assert the dialog is in the DOM and
    // the drill-down description text is present. Either check alone would
    // pass on the thumbnail alone; together they prove the sheet mounted.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(
      screen.getByText(/drill-down view for the chart that backs the highlighted insight/i),
    ).toBeInTheDocument();
  });

  it('does not render bindings when status is still streaming', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'streaming',
        text: 'Streaming text without bindings yet.',
        rawText: 'Streaming text <stat id="runway"/> not yet bound.',
      }),
    );

    render(<AiSummaryCard datasetId={1} />);

    expect(
      screen.queryByRole('button', { name: /open cash balance over time drill-down/i }),
    ).toBeNull();
  });

  it('strips raw stat tags from cached content before render', () => {
    mockUseAiStream.mockReturnValue(defaultHookReturn());

    render(
      <AiSummaryCard
        datasetId={1}
        cachedContent={'Cached prose <stat id="runway"/> done.\n\nNext paragraph.'}
        tier="pro"
      />,
    );

    // raw token must never reach the user
    expect(screen.queryByText(/<stat id="runway"\/>/)).toBeNull();
    // the surrounding prose still renders
    expect(screen.getByText(/Cached prose/i)).toBeInTheDocument();
  });

  it('strips raw cite tags from cached content before render', () => {
    mockUseAiStream.mockReturnValue(defaultHookReturn());

    render(
      <AiSummaryCard
        datasetId={1}
        cachedContent={'Cached prose <cite id="1:total:_:overall"/> done.\n\nNext paragraph.'}
        tier="pro"
      />,
    );

    // raw token must never reach the user
    expect(screen.queryByText(/<cite id="1:total:_:overall"\/>/)).toBeNull();
    // the surrounding prose still renders
    expect(screen.getByText(/Cached prose/i)).toBeInTheDocument();
  });
});

describe('AiSummaryCard citation markers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders a keyboard-focusable inline marker that opens StatDetailSheet with the correctly encoded fetch URL', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: { statType: 'total', value: 5000, detail: { kind: 'formula', expression: '$5,000', terms: [] } },
        }),
    } as Response);

    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'done',
        text: 'Revenue hit $5,000 this month.',
        rawText: 'Revenue hit $5,000<cite id="1:total:Sales:category"/> this month.',
      }),
    );

    render(<AiSummaryCard datasetId={1} />);

    const marker = screen.getByRole('button', { name: /show how \$5,000 was calculated/i });
    expect(marker).toBeInTheDocument();
    expect(marker.tabIndex).not.toBe(-1);

    fireEvent.click(marker);

    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/ai-summaries/1/stats/1%3Atotal%3ASales%3Acategory',
        expect.objectContaining({ credentials: 'include' }),
      ),
    );
  });

  it.each([
    { who: 'a signed-in reader', hasAuth: true, offered: 1 },
    { who: 'a signed-out visitor', hasAuth: false, offered: 0 },
  ])('shows $who the working, with the correction form offered $offered times', async ({ hasAuth, offered }) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) =>
      Promise.resolve(
        String(url).includes('/stat-corrections/')
          ? Response.json({ data: [] })
          : Response.json({
              data: { statType: 'total', value: 5000, detail: { kind: 'formula', expression: '$5,000 in all', terms: [] } },
            }),
      ),
    );
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'done',
        text: 'Revenue hit $5,000 this month.',
        rawText: 'Revenue hit $5,000<cite id="1:total:Sales:category"/> this month.',
      }),
    );

    render(<AiSummaryCard datasetId={1} hasAuth={hasAuth} />);
    fireEvent.click(screen.getByRole('button', { name: /show how \$5,000 was calculated/i }));

    expect(await screen.findByText('$5,000 in all')).toBeInTheDocument();
    expect(screen.queryAllByText('Something look wrong?')).toHaveLength(offered);
  });

  it('renders two independently clickable markers for two citations in the same paragraph', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'done',
        text: 'Revenue was $5,000 and margin held at 12% this quarter.',
        rawText:
          'Revenue was $5,000<cite id="1:total:Sales:category"/> and margin held at 12%<cite id="1:margin_trend:_:_"/> this quarter.',
      }),
    );

    render(<AiSummaryCard datasetId={1} />);

    const dollarMarker = screen.getByRole('button', { name: /show how \$5,000 was calculated/i });
    const percentMarker = screen.getByRole('button', { name: /show how 12% was calculated/i });

    expect(dollarMarker).toBeInTheDocument();
    expect(percentMarker).toBeInTheDocument();
    expect(dollarMarker).not.toBe(percentMarker);
  });

  it('renders two separately clickable citation buttons when two cite tags bind to the same number', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const isOther = String(url).includes('Sales%3Aother');
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            data: {
              statType: 'total',
              value: 5000,
              detail: { kind: 'formula', expression: isOther ? 'category + other' : '$5,000', terms: [] },
            },
          }),
      } as Response);
    });

    mockUseAiStream.mockReturnValue(
      defaultHookReturn({
        status: 'done',
        text: 'Revenue was $5,000 this quarter.',
        rawText:
          'Revenue was $5,000<cite id="1:total:Sales:category"/><cite id="1:total:Sales:other"/> this quarter.',
      }),
    );

    render(<AiSummaryCard datasetId={1} />);

    const markers = screen.getAllByRole('button', { name: /show how \$5,000 was calculated/i });
    expect(markers).toHaveLength(2);
    expect(markers[0]!.getAttribute('aria-label')).not.toBe(markers[1]!.getAttribute('aria-label'));

    fireEvent.click(markers[0]!);
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/ai-summaries/1/stats/1%3Atotal%3ASales%3Acategory',
        expect.objectContaining({ credentials: 'include' }),
      ),
    );

    fireEvent.click(markers[1]!);
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/ai-summaries/1/stats/1%3Atotal%3ASales%3Aother',
        expect.objectContaining({ credentials: 'include' }),
      ),
    );
  });

  it.each([
    { number: '$12,400', cachedContent: 'Revenue was $12,400<cite id="1:total:_:overall"/>, up on May.' },
    { number: '1,250%', cachedContent: 'Ad spend grew 1,250%<cite id="1:total:_:overall"/>, up on May.' },
  ])('labels and colours $number whole, without the comma after it', ({ number, cachedContent }) => {
    mockUseAiStream.mockReturnValue(defaultHookReturn());

    render(<AiSummaryCard datasetId={1} cachedContent={cachedContent} tier="pro" />);

    const marker = screen.getByRole('button', { name: `Show how ${number} was calculated` });
    expect(marker.parentElement!.textContent).toBe(number);
  });

  describe('when a chart tag stands alone between two paragraphs', () => {
    const rawText = [
      'Revenue was $5,000<cite id="1:total:Sales:category"/> this month.',
      '<stat id="cash_flow"/>',
      'Rent took $1,200<cite id="1:total:Rent:category"/> of it.',
      'Payroll took $2,300<cite id="1:total:Payroll:category"/> of it.',
    ].join('\n\n');
    const text = stripDisplayTags(rawText);

    const summaries = [
      { kind: 'streamed', hook: { status: 'done', text, rawText }, cachedContent: undefined },
      { kind: 'cached', hook: {}, cachedContent: rawText },
    ];

    it.each(summaries)('opens the figure behind the number clicked in a $kind summary', async ({ hook, cachedContent }) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
        Promise.resolve(
          Response.json({
            data: { statType: 'total', value: 2300, detail: { kind: 'formula', expression: '$2,300', terms: [] } },
          }),
        ),
      );
      mockUseAiStream.mockReturnValue(defaultHookReturn(hook));

      render(<AiSummaryCard datasetId={1} cachedContent={cachedContent} tier="pro" />);
      fireEvent.click(screen.getByRole('button', { name: /show how \$2,300 was calculated/i }));

      await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
      expect(fetchSpy.mock.calls[0]![0]).toBe('/api/ai-summaries/1/stats/1%3Atotal%3APayroll%3Acategory');
    });

    it.each(summaries)('draws the chart under the paragraph it followed in a $kind summary', ({ hook, cachedContent }) => {
      mockUseAiStream.mockReturnValue(defaultHookReturn(hook));

      render(<AiSummaryCard datasetId={1} cachedContent={cachedContent} tier="pro" />);

      const chart = screen.getByRole('button', { name: /open revenue vs\. expenses drill-down/i });
      expect(chart.closest('p')!.previousElementSibling).toHaveTextContent('Revenue was $5,000 this month.');
    });
  });
});

describe('AiSummaryCard withheld summary', () => {
  const WITHHELD = /This summary was not saved\. Some of its figures did not match your data/;

  it('tells the reader when a completed summary was not saved', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'done', text: 'Sales rose.', summarySaved: false }),
    );

    render(<AiSummaryCard datasetId={1} />);
    expect(screen.getByText(WITHHELD)).toBeTruthy();
  });

  it('says nothing when the summary was saved', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'done', text: 'Sales rose.', summarySaved: true }),
    );

    render(<AiSummaryCard datasetId={1} />);
    expect(screen.queryByText(WITHHELD)).toBeNull();
  });

  it('says nothing when the server sent no verdict, which is the free-tier case', () => {
    // Undefined must not read as withheld: that reader already has its own upgrade message.
    mockUseAiStream.mockReturnValue(defaultHookReturn({ status: 'done', text: 'Sales rose.' }));

    render(<AiSummaryCard datasetId={1} />);
    expect(screen.queryByText(WITHHELD)).toBeNull();
  });

  it('marks the withheld text provisional and points at the notice', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'done', text: 'Sales rose.', summarySaved: false }),
    );

    render(<AiSummaryCard datasetId={1} />);
    const described = document.querySelector('[aria-describedby="ai-summary-withheld"]');
    expect(described).toBeTruthy();
    expect(described?.className).toContain('opacity-80');
  });

  it('tells a timed-out reader the summary was not saved, in its own words', () => {
    mockUseAiStream.mockReturnValue(
      defaultHookReturn({ status: 'timeout', text: 'Partial.', summarySaved: false }),
    );

    render(<AiSummaryCard datasetId={1} />);
    expect(screen.getByText(/was not saved because it did not finish/)).toBeTruthy();
  });
});
