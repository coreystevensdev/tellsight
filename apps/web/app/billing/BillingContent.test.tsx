import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// No test file, and no reference from any other test. This is the only path a
// user has to start paying or to change a card, and both halves redirect to
// Stripe using a URL that comes back in the response body.

const useSubscription = vi.fn();
vi.mock('@/lib/hooks/useSubscription', () => ({
  useSubscription: (...args: unknown[]) => useSubscription(...args),
}));

import { BillingContent } from './BillingContent';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  fetchMock.mockReset();
  useSubscription.mockReturnValue({ tier: 'free', isLoading: false });
  Object.defineProperty(window, 'location', {
    value: { href: '' },
    writable: true,
    configurable: true,
  });
});

describe('BillingContent tier affordances', () => {
  it('offers checkout on the free tier', () => {
    render(<BillingContent />);

    expect(screen.getByRole('button', { name: /Upgrade to Pro/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Manage Subscription/ })).not.toBeInTheDocument();
  });

  // The buttons above were the only tier assertions, so inverting the Current
  // Plan ternary passed: a free user could be shown "Pro" and a paying one
  // "Free", with the correct button underneath.
  it.each([
    ['free', 'Free'],
    ['pro', 'Pro'],
  ])('names the %s tier as %s under Current Plan', (tier, label) => {
    useSubscription.mockReturnValue({ tier, isLoading: false });

    render(<BillingContent />);

    const heading = screen.getByText('Current Plan');
    expect(heading.nextElementSibling).toHaveTextContent(label);
  });

  // The upgrade pitch is free-tier only. Showing it to someone already paying
  // reads as though their subscription is not active.
  it('pitches the upgrade only on the free tier', () => {
    render(<BillingContent />);
    expect(screen.getByText(/Upgrade to Pro for the full/)).toBeInTheDocument();

    useSubscription.mockReturnValue({ tier: 'pro', isLoading: false });
    render(<BillingContent />);
    expect(screen.getAllByText(/Upgrade to Pro for the full/)).toHaveLength(1);
  });

  // Showing "Upgrade" to someone already paying would take a second payment.
  it('offers the portal on the pro tier, not checkout', () => {
    useSubscription.mockReturnValue({ tier: 'pro', isLoading: false });

    render(<BillingContent />);

    expect(screen.getByRole('button', { name: /Manage Subscription/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Upgrade to Pro/ })).not.toBeInTheDocument();
  });
});

describe('BillingContent checkout', () => {
  it('redirects to the checkout URL the API returns', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: { checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_1' } }));

    const user = userEvent.setup({ delay: null });
    render(<BillingContent />);
    await user.click(screen.getByRole('button', { name: /Upgrade to Pro/ }));

    await waitFor(() => expect(window.location.href).toBe('https://checkout.stripe.com/c/pay/cs_1'));
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/subscriptions?action=checkout');
  });

  // The early return matters: without it the handler falls through and assigns
  // undefined to location.href, navigating the user to a broken URL instead of
  // showing them why it failed.
  it('shows the API message and does not navigate when checkout fails', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'No payment method on file' } }, 402));

    const user = userEvent.setup({ delay: null });
    render(<BillingContent />);
    await user.click(screen.getByRole('button', { name: /Upgrade to Pro/ }));

    expect(await screen.findByText('No payment method on file')).toBeInTheDocument();
    expect(window.location.href).toBe('');
  });

  it('falls back to a generic message when the API sends none', async () => {
    fetchMock.mockResolvedValueOnce(json({}, 500));

    const user = userEvent.setup({ delay: null });
    render(<BillingContent />);
    await user.click(screen.getByRole('button', { name: /Upgrade to Pro/ }));

    expect(await screen.findByText('Failed to start checkout')).toBeInTheDocument();
  });

  it('reports a network failure rather than throwing', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'));

    const user = userEvent.setup({ delay: null });
    render(<BillingContent />);
    await user.click(screen.getByRole('button', { name: /Upgrade to Pro/ }));

    expect(await screen.findByText(/Could not start checkout/)).toBeInTheDocument();
  });

  // The finally block. Without it a failed attempt leaves the button disabled
  // and the user cannot retry.
  it('re-enables the button after a failure', async () => {
    fetchMock.mockResolvedValueOnce(json({}, 500));

    const user = userEvent.setup({ delay: null });
    render(<BillingContent />);
    await user.click(screen.getByRole('button', { name: /Upgrade to Pro/ }));

    await waitFor(() => expect(screen.getByRole('button', { name: /Upgrade to Pro/ })).toBeEnabled());
  });
});

describe('BillingContent portal', () => {
  it('redirects to the portal URL the API returns', async () => {
    useSubscription.mockReturnValue({ tier: 'pro', isLoading: false });
    fetchMock.mockResolvedValueOnce(json({ data: { portalUrl: 'https://billing.stripe.com/p/session_1' } }));

    const user = userEvent.setup({ delay: null });
    render(<BillingContent />);
    await user.click(screen.getByRole('button', { name: /Manage Subscription/ }));

    await waitFor(() => expect(window.location.href).toBe('https://billing.stripe.com/p/session_1'));
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/subscriptions?action=portal');
  });

  it('shows the API message and does not navigate when the portal fails', async () => {
    useSubscription.mockReturnValue({ tier: 'pro', isLoading: false });
    fetchMock.mockResolvedValueOnce(json({ error: { message: 'No Stripe customer' } }, 400));

    const user = userEvent.setup({ delay: null });
    render(<BillingContent />);
    await user.click(screen.getByRole('button', { name: /Manage Subscription/ }));

    expect(await screen.findByText('No Stripe customer')).toBeInTheDocument();
    expect(window.location.href).toBe('');
  });
});

// Production runs Stripe in test mode and nothing said so, so the only path to
// Pro was a checkout that declines a real card with no explanation. The notice
// is opt-in: a deployment taking real money must not render it.
describe('demo billing notice', () => {
  it('names the test card when the deployment runs Stripe in test mode', () => {
    render(<BillingContent demoBilling />);

    expect(screen.getByText('Demo billing')).toBeInTheDocument();
    expect(screen.getByText(/4242 4242 4242 4242/)).toBeInTheDocument();
    // Still reachable, the notice explains checkout rather than replacing it.
    expect(screen.getByRole('button', { name: /Upgrade to Pro/ })).toBeInTheDocument();
  });

  it('says nothing when the deployment takes real cards', () => {
    render(<BillingContent />);

    expect(screen.queryByText('Demo billing')).not.toBeInTheDocument();
    expect(screen.queryByText(/4242/)).not.toBeInTheDocument();
  });

  it('shows the notice to a Pro subscriber too, since their subscription is also not real', () => {
    useSubscription.mockReturnValue({ tier: 'pro', isLoading: false });
    render(<BillingContent demoBilling />);

    expect(screen.getByText('Demo billing')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Manage Subscription/ })).toBeInTheDocument();
  });
});

describe('BillingContent when the 15 minutes are up', () => {
  it.each([
    ['checkout', 'free', /Upgrade to Pro/, 'checkoutUrl'],
    ['the portal', 'pro', /Manage Subscription/, 'portalUrl'],
  ])('renews the session and still opens %s', async (_page, tier, button, field) => {
    useSubscription.mockReturnValue({ tier, isLoading: false });
    fetchMock
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ data: { [field]: 'https://stripe.test/session' } }));

    const user = userEvent.setup({ delay: null });
    render(<BillingContent />);
    await user.click(screen.getByRole('button', { name: button }));

    await waitFor(() => expect(window.location.href).toBe('https://stripe.test/session'));
    expect(fetchMock.mock.calls[1]![0]).toBe('/api/auth/refresh');
  });
});
