import './lib/sentry.js'; // must be first, instruments modules before they load

import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import pinoHttp from 'pino-http';
import {
  env,
  isPlaidConfigured,
  isQbConfigured,
  isShopifyConfigured,
  isSquareConfigured,
  isXeroConfigured,
} from './config.js';
import { logger, logSerializers } from './lib/logger.js';
import { correlationId } from './middleware/correlationId.js';
import { originCheck } from './middleware/originCheck.js';
import { errorHandler } from './middleware/errorHandler.js';
import { rateLimitPublic } from './middleware/rateLimiter.js';
import healthRouter from './routes/health.js';
import authRouter from './routes/auth.js';
import { publicInviteRouter } from './routes/invites.js';
import { publicShareRouter } from './routes/sharing.js';
import { publicDigestUnsubscribeRouter } from './routes/digestUnsubscribe.js';
import { digestTrackingRouter } from './routes/digestTracking.js';
import { publicAlertMuteRouter } from './routes/alertMute.js';
import { alertTrackingRouter } from './routes/alertTracking.js';
import protectedRouter from './routes/protected.js';
import dashboardRouter from './routes/dashboard.js';
import { publicCitationRouter } from './routes/aiSummary.js';
import { stripeWebhookRouter } from './routes/stripeWebhook.js';
import { resendWebhookRouter } from './routes/resendWebhook.js';
import { integrationsCallbackRouter } from './routes/integrations.js';
import { initSyncWorker, shutdownWorker } from './services/integrations/worker.js';
import { initScheduler } from './services/integrations/scheduler.js';
import { initSyncWorker as initShopifySyncWorker, shutdownWorker as shutdownShopifyWorker } from './services/integrations/shopify/worker.js';
import { initScheduler as initShopifyScheduler } from './services/integrations/shopify/scheduler.js';
import { initSyncWorker as initSquareSyncWorker, shutdownWorker as shutdownSquareWorker } from './services/integrations/square/worker.js';
import { initScheduler as initSquareScheduler } from './services/integrations/square/scheduler.js';
import { initSyncWorker as initPlaidSyncWorker, shutdownWorker as shutdownPlaidWorker } from './services/integrations/plaid/worker.js';
import { initScheduler as initPlaidScheduler } from './services/integrations/plaid/scheduler.js';
import { initSyncWorker as initXeroSyncWorker, shutdownWorker as shutdownXeroWorker } from './services/integrations/xero/worker.js';
import { initScheduler as initXeroScheduler } from './services/integrations/xero/scheduler.js';
import {
  initDigestCronJob,
  initDigestOrchestratorWorker,
  initDigestOrgWorker,
  initDigestSendWorker,
  initDigestNudgeWorker,
  shutdownDigestCron,
  shutdownDigestWorkers,
  closeDigestQueues,
} from './jobs/digest/index.js';
import {
  initAlertsCronJob,
  initAlertsOrchestratorWorker,
  initAlertsEvaluateOrgWorker,
  initAlertsSendWorker,
  shutdownAlertsCron,
  shutdownAlertsWorkers,
  closeAlertsQueues,
} from './jobs/alerts/index.js';
import {
  initAgentOrchestratorCronJob,
  initAgentOrchestratorWorker,
  initAgentEvaluateOrgWorker,
  shutdownAgentOrchestratorCron,
  shutdownAgentOrchestratorWorkers,
  closeAgentOrchestratorQueues,
} from './jobs/agentOrchestrator/index.js';
import {
  initStatCorrectionsCronJob,
  initStatCorrectionsExpireWorker,
  shutdownStatCorrectionsCron,
  shutdownStatCorrectionsWorker,
  closeStatCorrectionsQueue,
} from './jobs/statCorrections/index.js';
import { initEmailProvider } from './services/email/index.js';
import { logStripeKeyStatus } from './services/subscription/stripeHealth.js';
import {
  logClaudeKeyStatus,
  startClaudeHealthRefresh,
  stopClaudeHealthRefresh,
} from './services/aiInterpretation/claudeClient.js';
import { redis } from './lib/redis.js';
import { queryClient, adminClient } from './lib/db.js';
import { assertRlsEnforced } from './lib/rlsPreflight.js';
import { abortAll as abortAllStreams } from './lib/activeStreams.js';
import { Sentry, setupExpressErrorHandler } from './lib/sentry.js';
import { httpRequestDuration } from './lib/metrics.js';
import { metricsRouter } from './routes/metrics.js';

const app = express();

// Two different paths reach this app and they are different depths, which is
// why this is an address list and not a hop count.
//
// A browser fetch to /api/* hits Caddy, which appends the caller, then the
// Next.js rewrite proxies it on and appends another. A server-rendered page
// instead calls apiServer, which hand-builds the fetch and appends nothing, so
// the same caller arrives one entry shallower. Any single number is wrong for
// one of them: 2 made apiServer's chain spoofable, 1 collapsed every rewrite
// onto Caddy's container address.
//
// Trusting the private docker addresses instead stops at the first public entry,
// which is the one Caddy appended, at either depth. A caller cannot prepend past
// it because their values sit further out than the appended one.
//
// Measured against the live box on 2026-10-22: one, two, and three prepended
// addresses all still resolved to the real caller.
app.set('trust proxy', 'loopback, uniquelocal');

// Before helmet so the scraper does not need to handle security headers. The
// bearer gate lives in the router, where it can be tested.
app.use(metricsRouter);

// request duration histogram, wraps all routes
app.use((req, res, next) => {
  const end = httpRequestDuration.startTimer();
  res.on('finish', () => {
    const route = req.route?.path ?? req.path;
    end({ method: req.method, route, status: String(res.statusCode) });
  });
  next();
});

app.use(helmet({
  contentSecurityPolicy: false, // API serves JSON/SSE, not HTML, CSP is the frontend's job
  crossOriginResourcePolicy: { policy: 'cross-origin' }, // BFF proxy forwards from a different port
}));
app.use(correlationId);
app.use(stripeWebhookRouter);
app.use(resendWebhookRouter);
app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());
app.use(originCheck);
app.use(
  pinoHttp({
    logger,
    // pino-http installs the stock err serializer over the logger's own otherwise.
    serializers: logSerializers,
    autoLogging: {
      ignore: (req) => (req.url?.startsWith('/health') || req.url === '/metrics') ?? false,
    },
  }),
);
app.use(healthRouter);
app.use(authRouter);
app.use('/integrations', rateLimitPublic, integrationsCallbackRouter);
app.use(rateLimitPublic, publicInviteRouter);
app.use(rateLimitPublic, publicShareRouter);
app.use(rateLimitPublic, publicDigestUnsubscribeRouter);
// Tracking endpoints sit OUTSIDE the public rate limiter on purpose. Apple Mail
// Privacy Protection proxies all pixel fetches through shared Apple IPs; a
// 60/min/IP cap silently undercounts opens for any cohort routed through one
// proxy address. The HMAC token is the abuse defense, an unauthenticated hit
// just returns the 42-byte GIF and emits nothing. Click ingest gets the same
// posture for symmetry (corporate proxies share IPs the same way).
app.use(digestTrackingRouter);
app.use(alertTrackingRouter);
// Same posture as digestTrackingRouter: the mute-rule token is the abuse
// defense, no rate limiter needed on top of it.
app.use(publicAlertMuteRouter);
app.use(rateLimitPublic, dashboardRouter);
app.use('/ai-summaries', rateLimitPublic, publicCitationRouter);
app.use(rateLimitPublic, protectedRouter);
setupExpressErrorHandler(app);
app.use(errorHandler);

async function start() {
  try {
    await redis.connect();
  } catch (err) {
    logger.error({ err }, 'Redis connect failed, shutting down');
    process.exit(1);
  }

  // Every tenant boundary here is a database policy, and they all stop applying
  // if DATABASE_URL names the migration role. Checked before any worker or the
  // listener starts, because the failure is silent at query time.
  try {
    await assertRlsEnforced(env.NODE_ENV);
  } catch (err) {
    logger.error({ err }, 'RLS preflight failed, shutting down');
    process.exit(1);
  }

  initEmailProvider(env);

  // Fire and forget. A rejected key must not stop the app booting: the dashboard,
  // the digests and the connectors all work without billing, and coupling their
  // availability to Stripe's would be worse than a broken checkout.
  void logStripeKeyStatus();

  // Same reason: config.ts asserts the Claude key is a non-empty string and
  // nothing else looks until a user asks for a summary. Caught, unlike Stripe's,
  // because this one resolves the provider and so can reject.
  void logClaudeKeyStatus().catch((err: unknown) => {
    logger.error({ err }, 'Claude boot probe failed');
  });

  // The boot probe answers once. Without this, an instance serving no AI
  // traffic reports that one answer for the life of the container.
  startClaudeHealthRefresh();

  if (isQbConfigured(env)) {
    initSyncWorker();
    await initScheduler();
  } else {
    logger.info({}, 'QuickBooks integration not configured, sync worker disabled');
  }

  if (isShopifyConfigured(env)) {
    initShopifySyncWorker();
    await initShopifyScheduler();
  } else {
    logger.info({}, 'Shopify integration not configured, sync worker disabled');
  }

  if (isSquareConfigured(env)) {
    initSquareSyncWorker();
    await initSquareScheduler();
  } else {
    logger.info({}, 'Square integration not configured, sync worker disabled');
  }

  if (isPlaidConfigured(env)) {
    initPlaidSyncWorker();
    await initPlaidScheduler();
  } else {
    logger.info({}, 'Plaid integration not configured, sync worker disabled');
  }

  if (isXeroConfigured(env)) {
    initXeroSyncWorker();
    await initXeroScheduler();
  } else {
    logger.info({}, 'Xero integration not configured, sync worker disabled');
  }

  // Email digest pipeline: cron registration is unconditional once the email
  // provider is wired (validated at boot by config.ts refines). Four workers
  // bind to four queues (orchestrator, org, send, nudge) with their own
  // concurrency.
  initDigestOrchestratorWorker();
  initDigestOrgWorker();
  initDigestSendWorker();
  initDigestNudgeWorker();
  await initDigestCronJob();

  // Alerts pipeline: three queues (orchestrator, evaluate-org, send), fed by
  // this daily cron plus the on-CSV-upload trigger in datasets.ts.
  initAlertsOrchestratorWorker();
  initAlertsEvaluateOrgWorker();
  initAlertsSendWorker();
  await initAlertsCronJob();

  // Agent pipeline: nightly-only, two-queue shape (orchestrator, evaluate-org).
  // No send queue -- auto_notify findings persist and fold into the next
  // weekly digest instead of sending their own email.
  initAgentOrchestratorWorker();
  initAgentEvaluateOrgWorker();
  await initAgentOrchestratorCronJob();

  // Stat corrections: daily sweep flips approved Tier 2 corrections to
  // 'expired' once expiresAt passes, without this an approved correction
  // would suppress its stat forever.
  initStatCorrectionsExpireWorker();
  await initStatCorrectionsCronJob();

  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, env: env.NODE_ENV }, 'API server started');
  });

  // SSE streams can run up to 15s, give them time to finish
  server.keepAliveTimeout = 20_000;

  let shuttingDown = false;

  async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    const aborted = abortAllStreams();
    logger.info({ signal, activeStreams: aborted }, 'Shutdown signal received, draining connections');

    server.close(async () => {
      try {
        // brief pause for aborted streams to flush final SSE events
        if (aborted > 0) await new Promise((r) => setTimeout(r, 500));
        await Sentry.flush(2000);
        stopClaudeHealthRefresh();
        await shutdownDigestCron();
        await shutdownDigestWorkers();
        await closeDigestQueues();
        await shutdownAlertsCron();
        await shutdownAlertsWorkers();
        await closeAlertsQueues();
        await shutdownAgentOrchestratorCron();
        await shutdownAgentOrchestratorWorkers();
        await closeAgentOrchestratorQueues();
        await shutdownStatCorrectionsCron();
        await shutdownStatCorrectionsWorker();
        await closeStatCorrectionsQueue();
        await shutdownWorker();
        await shutdownShopifyWorker();
        await shutdownSquareWorker();
        await shutdownPlaidWorker();
        await shutdownXeroWorker();
        await redis.quit();
        await queryClient.end({ timeout: 5 });
        await adminClient.end({ timeout: 5 });
        logger.info({}, 'All connections closed, exiting');
        process.exit(0);
      } catch (err) {
        logger.error({ err }, 'Error during connection cleanup');
        process.exit(1);
      }
    });

    // hard kill if drain takes too long (30s covers worst-case SSE + query finish)
    setTimeout(() => {
      logger.error({}, 'Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, 30_000).unref();
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start();
