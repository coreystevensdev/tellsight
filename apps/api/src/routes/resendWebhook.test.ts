import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { Webhook } from 'svix';

// svix needs whsec_<base64>, built here at runtime so no high-entropy literal
// sits in the file at all. A random-looking base64 constant is indistinguishable
// from a real secret to a scanner, and this line tripped both GitHub's and the
// gitleaks job in CI. stripeSignature.test.ts made the same swap for the same
// reason; it just did not need base64, so a plain string was enough there.
const TEST_SECRET =
  'whsec_' + Buffer.from('tellsight-resend-webhook-test-32').toString('base64');

const mockTrackEvent = vi.fn();
const mockTrackEventSystem = vi.fn();

vi.mock('../services/analytics/trackEvent.js', () => ({
  trackEvent: mockTrackEvent,
  trackEventSystem: mockTrackEventSystem,
}));

vi.mock('../config.js', () => ({
  env: {
    NODE_ENV: 'test',
    RESEND_WEBHOOK_SECRET: TEST_SECRET,
    EMAIL_FROM_ADDRESS: 'digest@tellsight.test',
  },
}));

vi.mock('../lib/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnValue({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  },
}));

const { resendWebhookRouter } = await import('./resendWebhook.js');

let server: http.Server;
let baseUrl: string;

// Webhook router needs the raw body, so mount it BEFORE express.json().
// Production mounts the same way in apps/api/src/index.ts. Skip the standard
// createTestApp helper because that one applies json() up front.
beforeAll(async () => {
  const app = express();
  app.use(resendWebhookRouter);
  app.use(express.json());

  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => vi.clearAllMocks());

// Sign a payload the way Resend does, so the route's verify() exercises the
// real svix code path. Mocking the SDK would defeat the test's purpose.
function signedRequest(payload: object, options: { svixId?: string; tamperSig?: boolean } = {}) {
  const wh = new Webhook(TEST_SECRET);
  const body = JSON.stringify(payload);
  const svixId = options.svixId ?? `msg_${Math.random().toString(36).slice(2, 10)}`;
  const timestamp = new Date();
  const signature = wh.sign(svixId, timestamp, body);

  return {
    body,
    headers: {
      'svix-id': svixId,
      'svix-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
      'svix-signature': options.tamperSig ? signature.replace(/.$/, 'X') : signature,
      'Content-Type': 'application/json',
    },
  };
}

describe('POST /webhooks/resend', () => {
  it('returns 400 when the signature has been tampered with', async () => {
    const { body, headers } = signedRequest(
      { type: 'email.bounced', data: { email_id: 'm', to: 'a@b.com' } },
      { tamperSig: true },
    );

    const res = await fetch(`${baseUrl}/webhooks/resend`, { method: 'POST', headers, body });
    const json = (await res.json()) as { error: { code: string } };

    expect(res.status).toBe(400);
    expect(json.error.code).toBe('INVALID_SIGNATURE');
    expect(mockTrackEvent).not.toHaveBeenCalled();
    expect(mockTrackEventSystem).not.toHaveBeenCalled();
  });

  // Needs its own module registry: env is mocked at the top of this file with the
  // secret set, and the router closes over it. Without this, an unconfigured
  // deploy still fails closed, because new Webhook(undefined) throws, but it
  // surfaces as an unhandled 500 through the global error handler instead of the
  // operator signal this branch was written to give.
  it('returns 400 WEBHOOK_NOT_CONFIGURED when the secret is unset', async () => {
    vi.resetModules();
    vi.doMock('../config.js', () => ({
      env: { NODE_ENV: 'test', EMAIL_FROM_ADDRESS: 'digest@tellsight.test' },
    }));

    try {
      const { resendWebhookRouter: unconfigured } = await import('./resendWebhook.js');
      const app = express();
      app.use(unconfigured);

      const local = await new Promise<http.Server>((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
      });
      const port = (local.address() as AddressInfo).port;

      const { body, headers } = signedRequest({ type: 'email.bounced', data: {} });
      const res = await fetch(`http://127.0.0.1:${port}/webhooks/resend`, {
        method: 'POST',
        headers,
        body,
      });

      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('WEBHOOK_NOT_CONFIGURED');

      await new Promise<void>((resolve) => local.close(() => resolve()));
    } finally {
      vi.doUnmock('../config.js');
      vi.resetModules();
    }
  });

  it('returns 400 when svix headers are missing entirely', async () => {
    const res = await fetch(`${baseUrl}/webhooks/resend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'email.bounced' }),
    });
    expect(res.status).toBe(400);
  });

  it('emits EMAIL_BOUNCED via trackEvent when tags carry org_id + user_id', async () => {
    const payload = {
      type: 'email.bounced',
      created_at: '2026-05-07T08:00:00Z',
      data: {
        email_id: 'msg-abc',
        to: 'corey@example.com',
        tags: [
          { name: 'template', value: 'digest-weekly-v1' },
          { name: 'org_id', value: '10' },
          { name: 'user_id', value: '7' },
        ],
        bounce: { type: 'Permanent', subType: 'General' },
      },
    };
    const { body, headers } = signedRequest(payload);

    const res = await fetch(`${baseUrl}/webhooks/resend`, { method: 'POST', headers, body });

    expect(res.status).toBe(200);
    expect(mockTrackEvent).toHaveBeenCalledWith(
      10,
      7,
      'email.bounced',
      expect.objectContaining({
        messageId: 'msg-abc',
        recipientEmail: 'co***@example.com',
        template: 'digest-weekly-v1',
        bounceType: 'Permanent',
      }),
    );
    expect(mockTrackEventSystem).not.toHaveBeenCalled();
  });

  it('emits EMAIL_COMPLAINED via trackEvent when tags resolve', async () => {
    const payload = {
      type: 'email.complained',
      created_at: '2026-05-07T08:01:00Z',
      data: {
        email_id: 'msg-xyz',
        to: ['alice@example.com'],
        tags: [
          { name: 'template', value: 'digest-weekly-v1' },
          { name: 'org_id', value: '10' },
          { name: 'user_id', value: '7' },
        ],
        complaint: { complaintFeedbackType: 'abuse' },
      },
    };
    const { body, headers } = signedRequest(payload);

    const res = await fetch(`${baseUrl}/webhooks/resend`, { method: 'POST', headers, body });

    expect(res.status).toBe(200);
    expect(mockTrackEvent).toHaveBeenCalledWith(
      10,
      7,
      'email.complained',
      expect.objectContaining({
        messageId: 'msg-xyz',
        recipientEmail: 'al***@example.com',
        complaintType: 'abuse',
      }),
    );
  });

  it('falls back to trackEventSystem when org_id/user_id tags are missing', async () => {
    const payload = {
      type: 'email.bounced',
      data: {
        email_id: 'msg-no-tags',
        to: 'orphan@example.com',
        tags: [{ name: 'template', value: 'digest-weekly-v1' }],
      },
    };
    const { body, headers } = signedRequest(payload);

    const res = await fetch(`${baseUrl}/webhooks/resend`, { method: 'POST', headers, body });

    expect(res.status).toBe(200);
    expect(mockTrackEventSystem).toHaveBeenCalledWith(
      'email.bounced',
      expect.objectContaining({
        messageId: 'msg-no-tags',
        recipientEmail: 'or***@example.com',
        template: 'digest-weekly-v1',
      }),
    );
    expect(mockTrackEvent).not.toHaveBeenCalled();
  });

  it('falls back to trackEventSystem when org_id is non-numeric', async () => {
    const payload = {
      type: 'email.bounced',
      data: {
        email_id: 'msg-bad-tag',
        to: 'a@b.com',
        tags: [
          { name: 'org_id', value: 'not-a-number' },
          { name: 'user_id', value: '7' },
        ],
      },
    };
    const { body, headers } = signedRequest(payload);

    const res = await fetch(`${baseUrl}/webhooks/resend`, { method: 'POST', headers, body });

    expect(res.status).toBe(200);
    expect(mockTrackEventSystem).toHaveBeenCalledTimes(1);
    expect(mockTrackEvent).not.toHaveBeenCalled();
  });

  it('acks unknown event types without emitting analytics', async () => {
    const payload = {
      type: 'email.delivered',
      data: { email_id: 'msg-d', to: 'a@b.com' },
    };
    const { body, headers } = signedRequest(payload);

    const res = await fetch(`${baseUrl}/webhooks/resend`, { method: 'POST', headers, body });

    expect(res.status).toBe(200);
    expect(mockTrackEvent).not.toHaveBeenCalled();
    expect(mockTrackEventSystem).not.toHaveBeenCalled();
  });

  it('idempotently acks repeated deliveries with the same svix-id', async () => {
    const payload = {
      type: 'email.bounced',
      data: {
        email_id: 'msg-idemp',
        to: 'a@b.com',
        tags: [
          { name: 'org_id', value: '10' },
          { name: 'user_id', value: '7' },
        ],
      },
    };
    const first = signedRequest(payload, { svixId: 'msg_replay_test' });
    const second = signedRequest(payload, { svixId: 'msg_replay_test' });

    const r1 = await fetch(`${baseUrl}/webhooks/resend`, { method: 'POST', headers: first.headers, body: first.body });
    const r2 = await fetch(`${baseUrl}/webhooks/resend`, { method: 'POST', headers: second.headers, body: second.body });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(mockTrackEvent).toHaveBeenCalledTimes(2);
  });
});

describe('POST /webhooks/resend payload validation', () => {
  // The signature says the body came from Resend. It says nothing about the
  // body's shape, and svix 2 stopped returning a parsed payload at all, so the
  // route parses and validates the raw body itself. Before that, a tags value
  // that was not an array reached tags.find and threw, turning a malformed
  // delivery into a 500.
  it('ignores a signed payload whose tags are not an array, without crashing', async () => {
    const { body, headers } = signedRequest({
      type: 'email.bounced',
      data: { email_id: 'msg-bad-tags', to: 'a@b.com', tags: 'org_id=10' },
    });

    const res = await fetch(`${baseUrl}/webhooks/resend`, { method: 'POST', headers, body });

    expect(res.status).toBe(200);
    expect(mockTrackEvent).not.toHaveBeenCalled();
    expect(mockTrackEventSystem).not.toHaveBeenCalled();
  });

  // 200 rather than 4xx is deliberate. A retry re-sends the same bytes and they
  // parse the same way, so answering 4xx would only buy an endless redelivery
  // loop over an event we were never going to act on.
  it('acks rather than rejects a signed payload that is missing type', async () => {
    const { body, headers } = signedRequest({ data: { email_id: 'msg-no-type' } });

    const res = await fetch(`${baseUrl}/webhooks/resend`, { method: 'POST', headers, body });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
  });

  it('still rejects a bad signature rather than acking it', async () => {
    const { body, headers } = signedRequest({ type: 'email.bounced', data: {} }, { tamperSig: true });

    const res = await fetch(`${baseUrl}/webhooks/resend`, { method: 'POST', headers, body });

    expect(res.status).toBe(400);
  });
});
