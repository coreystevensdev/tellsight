import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ANALYTICS_EVENTS } from 'shared/constants';

import { trackClientEvent } from './analytics';

describe('trackClientEvent', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('sends POST to /api/analytics with event data', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());

    trackClientEvent(ANALYTICS_EVENTS.TRANSPARENCY_PANEL_OPENED, { datasetId: 42 });

    expect(fetchSpy).toHaveBeenCalledWith('/api/analytics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventName: 'transparency_panel.opened', metadata: { datasetId: 42 } }),
      credentials: 'same-origin',
    });
  });

  it('works without metadata', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());

    trackClientEvent(ANALYTICS_EVENTS.DASHBOARD_VIEWED);

    expect(fetchSpy).toHaveBeenCalledWith('/api/analytics', expect.objectContaining({
      body: JSON.stringify({ eventName: ANALYTICS_EVENTS.DASHBOARD_VIEWED }),
    }));
  });

  it('renews a session whose 15 minutes are up instead of losing the event', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    trackClientEvent(ANALYTICS_EVENTS.TRANSPARENCY_PANEL_OPENED);

    await vi.waitFor(() => expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([
      '/api/analytics',
      '/api/auth/refresh',
      '/api/analytics',
    ]));
  });

  it("spends one renewal at most on a signed-out visitor, since sign-ins share its limit", async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({}, { status: 401 }));
    const urls = () => fetchSpy.mock.calls.map(([url]) => url);

    trackClientEvent(ANALYTICS_EVENTS.CHART_FILTERED);
    await vi.waitFor(() => expect(urls()).toEqual(['/api/analytics', '/api/auth/refresh']));
    await new Promise((resolve) => setTimeout(resolve));

    trackClientEvent(ANALYTICS_EVENTS.CHART_FILTERED);
    await new Promise((resolve) => setTimeout(resolve));

    expect(urls()).toEqual(['/api/analytics', '/api/auth/refresh', '/api/analytics']);
  });

  it('swallows fetch errors silently', () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network'));

    // should not throw
    expect(() => trackClientEvent(ANALYTICS_EVENTS.DASHBOARD_VIEWED)).not.toThrow();
  });
});
