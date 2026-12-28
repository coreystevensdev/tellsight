import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { AI_DISCLAIMER } from 'shared/constants';
import { QaAskBox } from './QaAskBox';

const mockPush = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));

// StatDetailSheet pulls in useIsMobile, which calls matchMedia at module scope.
vi.mock('@/lib/hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}));

const mockAsk = vi.fn();
const mockUseQaAnswer = vi.fn();
vi.mock('@/lib/hooks/useQaAnswer', () => ({
  useQaAnswer: (...args: unknown[]) => mockUseQaAnswer(...args),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function defaultHookReturn(overrides = {}) {
  return {
    status: 'idle',
    answer: null,
    error: null,
    code: null,
    ask: mockAsk,
    ...overrides,
  };
}

describe('QaAskBox', () => {
  it('renders an input and a disabled Ask button when idle with no question typed', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    render(<QaAskBox datasetId={7} hasAuth />);

    expect(screen.getByPlaceholderText(/how did revenue trend/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled();
  });

  it('enables Ask once a question is typed and calls ask on click', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    render(<QaAskBox datasetId={7} hasAuth />);
    const input = screen.getByPlaceholderText(/how did revenue trend/i);
    fireEvent.change(input, { target: { value: 'How is my runway?' } });

    const button = screen.getByRole('button', { name: 'Ask' });
    expect(button).not.toBeDisabled();

    fireEvent.click(button);
    expect(mockAsk).toHaveBeenCalledWith('How is my runway?');
  });

  it('submits on Enter in the input', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    render(<QaAskBox datasetId={7} hasAuth />);
    const input = screen.getByPlaceholderText(/how did revenue trend/i);
    fireEvent.change(input, { target: { value: 'How is my runway?' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(mockAsk).toHaveBeenCalledWith('How is my runway?');
  });

  it('does not submit on Enter while an IME composition is in progress (regression)', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    render(<QaAskBox datasetId={7} hasAuth />);
    const input = screen.getByPlaceholderText(/how did revenue trend/i);
    fireEvent.change(input, { target: { value: '日本語' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });

    expect(mockAsk).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter', isComposing: false });
    expect(mockAsk).toHaveBeenCalledWith('日本語');
  });

  it('trims whitespace before calling ask and rejects a whitespace-only question', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    render(<QaAskBox datasetId={7} hasAuth />);
    const input = screen.getByPlaceholderText(/how did revenue trend/i);

    fireEvent.change(input, { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled();

    fireEvent.change(input, { target: { value: '  How is my runway?  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(mockAsk).toHaveBeenCalledWith('How is my runway?');
  });

  it('disables the Ask button when datasetId is null', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    render(<QaAskBox datasetId={null} hasAuth />);
    const input = screen.getByPlaceholderText(/how did revenue trend/i);
    fireEvent.change(input, { target: { value: 'How is my runway?' } });

    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled();
  });

  it('shows a disabled input and a thinking spinner while asking', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn({ status: 'asking' }));

    render(<QaAskBox datasetId={7} hasAuth />);

    expect(screen.getByText('Thinking...')).toBeTruthy();
    expect((screen.getByPlaceholderText(/how did revenue trend/i) as HTMLInputElement).disabled).toBe(true);
  });

  it('renders the locked state with an inline UpgradeCta, not the error state', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn({ status: 'locked' }));

    render(<QaAskBox datasetId={7} hasAuth />);

    expect(screen.getByText('Unlock full analysis')).toBeTruthy();
    expect(screen.queryByText('Try again')).toBeNull();
  });

  // Every paying Pro org in production had agent_enabled false on 2026-11-24,
  // because the flag is admin-granted and the Stripe webhook never sets it. So
  // the locked state told three Pro customers to "Upgrade to Pro" at the Pro
  // price, for a feature Pro does not include and that has no purchase path.
  it('does not upsell Pro to an org that is already on Pro', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn({ status: 'locked' }));

    render(<QaAskBox datasetId={7} hasAuth tier="pro" />);

    expect(screen.queryByText('Unlock full analysis')).toBeNull();
    expect(screen.queryByRole('button', { name: /upgrade to pro/i })).toBeNull();
    // Says what is actually true instead: the gate is the Agent tier, not Pro.
    expect(screen.getByText(/agent tier/i)).toBeTruthy();
  });

  it('still upsells Pro to a free org, which is the case the CTA is for', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn({ status: 'locked' }));

    render(<QaAskBox datasetId={7} hasAuth tier="free" />);

    expect(screen.getByText('Unlock full analysis')).toBeTruthy();
  });

  it('navigates to /billing when the locked UpgradeCta is clicked', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn({ status: 'locked' }));

    render(<QaAskBox datasetId={7} hasAuth />);
    fireEvent.click(screen.getByRole('button', { name: /upgrade to pro subscription/i }));

    expect(mockPush).toHaveBeenCalledWith('/billing');
  });

  it('renders a distinct error state with a retry affordance, not the locked state', () => {
    mockUseQaAnswer.mockReturnValue(
      defaultHookReturn({ status: 'error', error: 'Failed to answer the question', code: 'QA_LOOP_FAILED' }),
    );

    render(<QaAskBox datasetId={7} hasAuth />);

    expect(
      screen.getByText('That question could not be answered. Try asking it a different way.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByText('Unlock full analysis')).toBeNull();
  });

  it('retries the same question when Try again is clicked', () => {
    mockUseQaAnswer.mockReturnValue(
      defaultHookReturn({ status: 'error', error: 'fail', code: 'QA_LOOP_FAILED' }),
    );

    render(<QaAskBox datasetId={7} hasAuth />);
    const input = screen.getByPlaceholderText(/how did revenue trend/i);
    fireEvent.change(input, { target: { value: 'How is my runway?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(mockAsk).toHaveBeenCalledWith('How is my runway?');
  });

  it('renders the completed answer with the disclaimer exactly once', () => {
    mockUseQaAnswer.mockReturnValue(
      defaultHookReturn({
        status: 'answered',
        answer: {
          answer: 'Revenue grew 12% this quarter.\n\nAI-generated analysis, not financial advice. Verify with your accountant.',
          citedStatIds: [],
          termination: 'answered',
          turnCount: 1,
        },
      }),
    );

    const { container } = render(<QaAskBox datasetId={7} hasAuth />);

    expect(container.textContent).toContain('Revenue grew 12% this quarter.');
    expect(
      screen.getAllByText('AI-generated analysis, not financial advice. Verify with your accountant.'),
    ).toHaveLength(1);
  });

  it('does not duplicate the disclaimer when it appears inline instead of as a trailing suffix', () => {
    mockUseQaAnswer.mockReturnValue(
      defaultHookReturn({
        status: 'answered',
        answer: {
          answer: `Revenue grew 12% this quarter. ${AI_DISCLAIMER} Ask again for more detail.`,
          citedStatIds: [],
          termination: 'answered',
          turnCount: 1,
        },
      }),
    );

    render(<QaAskBox datasetId={7} hasAuth />);

    expect(screen.getAllByText(new RegExp(AI_DISCLAIMER.slice(0, 20)))).toHaveLength(1);
  });

  it('clears the question and any open citation sheet when the dataset changes', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    const { rerender } = render(<QaAskBox datasetId={7} hasAuth />);
    const input = screen.getByPlaceholderText(/how did revenue trend/i) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'How is my runway?' } });
    expect(input.value).toBe('How is my runway?');

    rerender(<QaAskBox datasetId={8} hasAuth />);

    expect((screen.getByPlaceholderText(/how did revenue trend/i) as HTMLInputElement).value).toBe('');
  });

  it('renders a clickable citation marker that opens StatDetailSheet for the cited stat', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url) =>
      Promise.resolve(
        String(url).includes('/stat-corrections/')
          ? Response.json({ data: [] })
          : Response.json({
              data: { statType: 'total', value: 5000, detail: { kind: 'formula', expression: '$5,000', terms: [] } },
            }),
      ),
    );

    mockUseQaAnswer.mockReturnValue(
      defaultHookReturn({
        status: 'answered',
        answer: {
          answer: 'Revenue hit $5,000<cite id="7:total:Sales:category"/> this quarter.\n\nAI-generated analysis, not financial advice. Verify with your accountant.',
          citedStatIds: ['7:total:Sales:category'],
          termination: 'answered',
          turnCount: 1,
        },
      }),
    );

    render(<QaAskBox datasetId={7} hasAuth />);

    const marker = screen.getByRole('button', { name: /show how \$5,000 was calculated/i });
    fireEvent.click(marker);

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/ai-summaries/7/stats/7%3Atotal%3ASales%3Acategory',
        expect.objectContaining({ credentials: 'include' }),
      ),
    );
    expect(await screen.findByText('Something look wrong?')).toBeInTheDocument();
  });

  it('opens the figure behind the number clicked when a citation stands alone between two paragraphs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        Response.json({
          data: { statType: 'total', value: 2300, detail: { kind: 'formula', expression: '$2,300', terms: [] } },
        }),
      ),
    );
    mockUseQaAnswer.mockReturnValue(
      defaultHookReturn({
        status: 'answered',
        answer: {
          answer: [
            'Revenue hit $5,000<cite id="7:total:Sales:category"/>.',
            '<cite id="7:total:_:overall"/>',
            'Rent took $1,200<cite id="7:total:Rent:category"/>.',
            'Payroll took $2,300<cite id="7:total:Payroll:category"/>.',
          ].join('\n\n'),
          citedStatIds: [],
          termination: 'answered',
          turnCount: 1,
        },
      }),
    );

    render(<QaAskBox datasetId={7} hasAuth />);
    fireEvent.click(screen.getByRole('button', { name: /show how \$2,300 was calculated/i }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(fetchSpy.mock.calls[0]![0]).toBe('/api/ai-summaries/7/stats/7%3Atotal%3APayroll%3Acategory');
  });

  it('strips the raw <cite> token from the rendered answer text', () => {
    mockUseQaAnswer.mockReturnValue(
      defaultHookReturn({
        status: 'answered',
        answer: {
          answer: 'Revenue hit $5,000<cite id="7:total:Sales:category"/> this quarter.',
          citedStatIds: ['7:total:Sales:category'],
          termination: 'answered',
          turnCount: 1,
        },
      }),
    );

    render(<QaAskBox datasetId={7} hasAuth />);

    expect(screen.queryByText(/<cite/)).toBeNull();
  });

  describe('suggested question chips', () => {
    it('renders fallback chips when idle with no metadata', () => {
      mockUseQaAnswer.mockReturnValue(defaultHookReturn());

      render(<QaAskBox datasetId={7} hasAuth />);

      expect(screen.getByRole('button', { name: 'How did revenue trend this quarter?' })).toBeTruthy();
    });

    it('renders stat-type-derived chips when metadata is provided', () => {
      mockUseQaAnswer.mockReturnValue(defaultHookReturn());

      render(<QaAskBox datasetId={7} metadata={{ statTypes: ['anomaly'] } as never} hasAuth />);

      expect(screen.getByRole('button', { name: "What's driving the biggest anomaly in my data?" })).toBeTruthy();
    });

    it('populates the input and asks immediately when a chip is clicked', () => {
      mockUseQaAnswer.mockReturnValue(defaultHookReturn());

      render(<QaAskBox datasetId={7} hasAuth />);
      fireEvent.click(screen.getByRole('button', { name: 'How did revenue trend this quarter?' }));

      expect(mockAsk).toHaveBeenCalledWith('How did revenue trend this quarter?');
      const input = screen.getByPlaceholderText(/how did revenue trend/i) as HTMLInputElement;
      expect(input.value).toBe('How did revenue trend this quarter?');
    });

    it('does not render chips once a question has been asked', () => {
      mockUseQaAnswer.mockReturnValue(defaultHookReturn({ status: 'answered', answer: {
        answer: 'Revenue is up.',
        citedStatIds: [],
        termination: 'answered',
        turnCount: 1,
      } }));

      render(<QaAskBox datasetId={7} hasAuth />);

      expect(screen.queryByRole('button', { name: 'How did revenue trend this quarter?' })).toBeNull();
    });

    it('hides chips while a question is in flight', () => {
      mockUseQaAnswer.mockReturnValue(defaultHookReturn({ status: 'asking' }));

      render(<QaAskBox datasetId={7} hasAuth />);

      expect(screen.queryByRole('button', { name: 'How did revenue trend this quarter?' })).toBeNull();
    });
  });
});

// The public demo shipped this. /qa sits on protectedRouter, but the suggestion
// chips were gated only on isAsking and datasetId, so a signed-out visitor could
// click one, get 401, and be shown "Missing access token" over a "Try again"
// button that would 401 forever.
describe('QaAskBox signed out', () => {
  it('disables the suggestion chips so clicking one fires nothing', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    render(<QaAskBox datasetId={7} />);
    const chip = screen.getByRole('button', { name: 'How did revenue trend this quarter?' }) as HTMLButtonElement;

    expect(chip.disabled).toBe(true);
    fireEvent.click(chip);
    expect(mockAsk).not.toHaveBeenCalled();
  });

  it('disables the input, which is what keeps Ask unreachable', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    render(<QaAskBox datasetId={7} />);
    const input = screen.getByPlaceholderText(/how did revenue trend/i) as HTMLInputElement;

    expect(input.disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Ask' }) as HTMLButtonElement).disabled).toBe(true);
  });

  // askFromChart reaches askSuggested through an effect, bypassing both the
  // chips and the input, so it is the one path a disabled control cannot stop.
  it('ignores a chart-originated question and leaves the input empty', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    render(<QaAskBox datasetId={7} askFromChart={{ text: 'Why did payroll jump?', nonce: 1 }} />);

    expect(mockAsk).not.toHaveBeenCalled();
    const input = screen.getByPlaceholderText(/how did revenue trend/i) as HTMLInputElement;
    expect(input.value).toBe('');
  });

  it('acts on a chart-originated question once signed in', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    render(<QaAskBox datasetId={7} askFromChart={{ text: 'Why did payroll jump?', nonce: 1 }} hasAuth />);

    expect(mockAsk).toHaveBeenCalledWith('Why did payroll jump?');
  });

  it('says why the box is inert instead of leaving dead controls', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    render(<QaAskBox datasetId={7} />);
    expect(screen.getByText('Sign in to ask questions about this data.')).toBeTruthy();
  });

  it('drops the sign-in line once the viewer is signed in', () => {
    mockUseQaAnswer.mockReturnValue(defaultHookReturn());

    render(<QaAskBox datasetId={7} hasAuth />);
    expect(screen.queryByText('Sign in to ask questions about this data.')).toBeNull();
  });
});
