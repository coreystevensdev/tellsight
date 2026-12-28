export const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

export const AI_TIMEOUT_MS = 15_000; // 15s total, TTFT < 2s
export const FREE_PREVIEW_WORD_LIMIT = 50;

// Anthropic API pricing per 1M tokens (Sonnet 4.6 default, model configured
// via CLAUDE_MODEL env var, defaulting to claude-sonnet-4-6). These
// are estimates for the admin dashboard cost tile, NOT billing. Update when
// the default model changes or Anthropic publishes new rates.
export interface ClaudeModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
}

// Base model ids, matched exactly or with Anthropic's eight-digit dated suffix.
// Do not use unrestricted prefix matching here: `claude-opus-5-5` is a distinct
// model from `claude-opus-5`, not a dated release of it.
export const CLAUDE_PRICING: Record<string, ClaudeModelPricing> = {
  'claude-sonnet-4-5': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-sonnet-4-6': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-sonnet-5': { inputPerMillion: 2, outputPerMillion: 10 },
  'claude-opus-4-5': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-opus-4-6': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-opus-4-7': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-opus-4-8': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-opus-5': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-haiku-4-5': { inputPerMillion: 1, outputPerMillion: 5 },
};

export const DEFAULT_CLAUDE_MODEL_ID = 'claude-sonnet-4-6' as const;

export function pricingForClaudeModel(model: string): ClaudeModelPricing | null {
  const entry = Object.entries(CLAUDE_PRICING).find(([baseModel]) => {
    if (model === baseModel) return true;
    const suffix = model.slice(baseModel.length);
    return model.startsWith(baseModel) && /^-\d{8}$/.test(suffix);
  });
  return entry?.[1] ?? null;
}

export const KNOWN_CLAUDE_MODEL_PREFIXES = Object.keys(CLAUDE_PRICING);

export function estimateClaudeCostUsd(
  inputTokens: number,
  outputTokens: number,
  modelId: string = DEFAULT_CLAUDE_MODEL_ID,
): number {
  const rates = pricingForClaudeModel(modelId);
  if (!rates) throw new Error(`No Claude pricing configured for model: ${modelId}`);
  return (inputTokens * rates.inputPerMillion + outputTokens * rates.outputPerMillion) / 1_000_000;
}

export const RATE_LIMITS = {
  auth: { max: 10, windowMs: 60_000 },
  ai: { max: 5, windowMs: 60_000 },
  public: { max: 60, windowMs: 60_000 },
  // Authenticated endpoints that do non-trivial compute per request (SQL
  // aggregations, regression math, etc.) but aren't LLM-gated. User-keyed,
  // generous enough for page load + occasional refresh (~3-5/min typical),
  // tight enough to catch loop-bug or abuse patterns (60+/min).
  dashboardCompute: { max: 30, windowMs: 60_000 },
  // Q&A ran on the `ai` bucket, which is 5/min and shared with AI-summary
  // generation, so a short run of follow-up questions started returning 429s on
  // unrelated summary regeneration and the other way round. Its own bucket at
  // 10/min: interactive enough for a conversation, and it also bounds how often
  // a caller can reach the Agent-tier entitlement check, which is a transaction
  // with SET LOCAL and used to run unthrottled.
  qa: { max: 10, windowMs: 60_000 },
  // Tier 1 stat-correction annotations have no DB-level dedup (unlike Tier 2,
  // which the partial unique index on active corrections already covers), so
  // this caps duplicate submissions against one statInstanceId directly.
  statCorrectionTier1: { max: 3, windowMs: 300_000 },
} as const;

export const ROLES = {
  OWNER: 'owner',
  MEMBER: 'member',
} as const;

export const INVITES = {
  DEFAULT_EXPIRY_DAYS: 7,
  TOKEN_BYTES: 32,
} as const;

export const SHARES = {
  DEFAULT_EXPIRY_DAYS: 30,
  TOKEN_BYTES: 32,
} as const;

export const PASSWORD_RESET = {
  EXPIRY_HOURS: 1,
  TOKEN_BYTES: 32,
} as const;

export const PASSWORD_MIN_LENGTH = 8;

// dot-notation past-tense, matches the pattern in analytics_events.event_name
export const ANALYTICS_EVENTS = {
  USER_SIGNED_UP: 'user.signed_up',
  USER_SIGNED_IN: 'user.signed_in',
  USER_SIGNED_OUT: 'user.signed_out',
  ORG_CREATED: 'org.created',
  ORG_INVITE_SENT: 'org.invite_sent',
  ORG_INVITE_ACCEPTED: 'org.invite_accepted',
  DATASET_UPLOADED: 'dataset.uploaded',
  DATASET_CONFIRMED: 'dataset.confirmed',
  DATASET_DELETED: 'dataset.deleted',
  AI_SUMMARY_REQUESTED: 'ai.summary_requested',
  AI_SUMMARY_COMPLETED: 'ai.summary_completed',
  AI_SUMMARY_VALIDATION_FLAGGED: 'ai.summary_validation_flagged',
  AI_CHART_REF_INVALID: 'ai.chart_ref_invalid',
  AI_CITE_REF_INVALID: 'ai.cite_ref_invalid',
  AI_SUMMARY_DIRECTIVE_LANGUAGE_FLAGGED: 'ai.summary_directive_language_flagged',
  INSIGHT_CHART_OPENED: 'insight.chart_opened',
  SHARE_LINK_CREATED: 'share_link.created',
  INSIGHT_EXPORTED: 'insight.exported',
  DASHBOARD_VIEWED: 'dashboard.viewed',
  CHART_FILTERED: 'chart.filtered',
  AI_PREVIEW_VIEWED: 'ai_preview.viewed',
  SUBSCRIPTION_UPGRADE_INTENDED: 'subscription.upgrade_intended',
  SUBSCRIPTION_UPGRADED: 'subscription.upgraded',
  SUBSCRIPTION_CANCELLED: 'subscription.cancelled',
  SUBSCRIPTION_PAYMENT_FAILED: 'subscription.payment_failed',
  SUBSCRIPTION_EXPIRED: 'subscription.expired',
  SUBSCRIPTION_STATUS_CHECKED: 'subscription.status_checked',
  TRANSPARENCY_PANEL_OPENED: 'transparency_panel.opened',
  THEME_CHANGED: 'theme.changed',
  DATASET_RENAMED: 'dataset.renamed',
  DATASET_ACTIVATED: 'dataset.activated',
  INTEGRATION_CONNECTED: 'integration.connected',
  INTEGRATION_DISCONNECTED: 'integration.disconnected',
  INTEGRATION_SYNCED: 'integration.synced',
  INTEGRATION_SYNC_FAILED: 'integration.sync_failed',
  DIGEST_SENT: 'digest.sent',
  DIGEST_FAILED: 'digest.failed',
  DIGEST_SKIPPED: 'digest.skipped',
  // The render outcome had no durable record: it lived only in a container log
  // line, and the 2026-11-22 run's logs were gone 13 minutes later when a deploy
  // replaced the container. That left the first real render unmeasurable after
  // waiting a week for it, which is why the outcome is an event now.
  DIGEST_CHART_RENDERED: 'digest.chart_rendered',
  DIGEST_CHART_DEGRADED: 'digest.chart_degraded',
  // The one-time notice that an org's digest has stopped on stale data. Distinct
  // from digest.skipped, which fires on every tick a send is passed over.
  DIGEST_PAUSED_NOTICE_SENT: 'digest.paused_notice_sent',
  DIGEST_PREFERENCE_CHANGED: 'digest.preference_changed',
  DIGEST_OPENED: 'digest.opened',
  DIGEST_CLICKED: 'digest.clicked',
  EMAIL_BOUNCED: 'email.bounced',
  EMAIL_COMPLAINED: 'email.complained',
  FINANCIALS_UPDATED: 'financials.updated',
  CATEGORY_PLANS_UPDATED: 'category_plans.updated',
  FORECAST_REQUESTED: 'forecast.requested',
  RUNWAY_ENABLED: 'runway.enabled',
  // RUNWAY_ENABLED only fires on success, so "never shown", "shown and ignored"
  // and "tried and failed" produced one indistinguishable silence: zero events
  // for all three. These split them apart.
  RUNWAY_PROMPTED: 'runway.prompted',
  FINANCIALS_REJECTED: 'financials.rejected',
  ALERT_RULE_CREATED: 'alert_rule.created',
  ALERT_RULE_UPDATED: 'alert_rule.updated',
  ALERT_RULE_DELETED: 'alert_rule.deleted',
  ALERT_FIRED: 'alert.fired',
  ALERT_QUOTA_SUPPRESSED: 'alert.quota_suppressed',
  ALERT_MUTED: 'alert.muted',
  ALERT_UNMUTED: 'alert.unmuted',
  ALERT_CLICKED: 'alert.clicked',
  QA_QUESTION_ASKED: 'qa.question_asked',
  QA_QUESTION_COMPLETED: 'qa.question_completed',
  QA_QUESTION_FAILED: 'qa.question_failed',
  SUBSCRIPTION_AGENT_TIER_ENABLED: 'subscription.agent_tier_enabled',
  SUBSCRIPTION_AGENT_TIER_DISABLED: 'subscription.agent_tier_disabled',
} as const;

export type AnalyticsEventName =
  (typeof ANALYTICS_EVENTS)[keyof typeof ANALYTICS_EVENTS];

// The browser can only post these. Everything else in ANALYTICS_EVENTS is
// emitted server-side, and letting a client forge one meant it could write the
// metadata that two admin aggregates then read: ai.summary_completed carried the
// token counts behind the cost tile, alert.clicked the fireId behind the
// compliance panel.
//
// Derived from the actual trackClientEvent call sites in apps/web, not chosen.
// ai.summary_requested is here because the client genuinely emits it on a stale
// refresh as well as the server; the two exploited names are not, because
// nothing in the browser ever sends them.
//
// trackClientEvent's parameter is typed to this set, so a client call site using
// anything else fails type-check rather than silently 400ing into the
// swallowed catch in lib/analytics.ts.
export const CLIENT_POSTABLE_EVENTS = [
  ANALYTICS_EVENTS.AI_PREVIEW_VIEWED,
  ANALYTICS_EVENTS.AI_SUMMARY_REQUESTED,
  ANALYTICS_EVENTS.CHART_FILTERED,
  ANALYTICS_EVENTS.DASHBOARD_VIEWED,
  ANALYTICS_EVENTS.INSIGHT_CHART_OPENED,
  ANALYTICS_EVENTS.RUNWAY_PROMPTED,
  ANALYTICS_EVENTS.INSIGHT_EXPORTED,
  ANALYTICS_EVENTS.SHARE_LINK_CREATED,
  ANALYTICS_EVENTS.SUBSCRIPTION_UPGRADE_INTENDED,
  ANALYTICS_EVENTS.THEME_CHANGED,
  ANALYTICS_EVENTS.TRANSPARENCY_PANEL_OPENED,
] as const;

export type ClientAnalyticsEventName = (typeof CLIENT_POSTABLE_EVENTS)[number];

// Inline chart-reference token emitted by the LLM to bind a paragraph to a
// chart. Centralized here so every consumer (validator,
// stream hook, post-stream parser, shared-link strip, OG metadata strip)
// sees the same definition. If the token shape ever changes, this is the
// only file that needs to know.
//
// Factory-style exports because a shared RegExp with the /g flag carries
// lastIndex state across uses, each caller gets a fresh regex.
export function statTagGlobal(): RegExp {
  return /<stat\s+id="\w+"\s*\/>/g;
}
export function statTagCapture(): RegExp {
  return /<stat\s+id="(\w+)"\s*\/>/g;
}
export function statTagOpenFragment(): RegExp {
  return /<stat(?:\s[^>]*)?$/;
}

// Convenience: strip all fully-formed <stat id="..."/> tokens from text.
// Does NOT handle boundary-split fragments, that's useAiStream's concern
// (mid-stream UX) and this helper is for post-stream or server-side calls
// where the full text is already in hand.
export function stripAllStatTags(text: string): string {
  return text.replace(statTagGlobal(), '');
}

// Per-stat-instance citation token, a different mechanism from
// <stat id="statType"/> above: many per paragraph, keyed by statInstanceId
// (colon-delimited, so the id capture allows anything but a closing quote).
// The id attribute itself is optional too: an LLM that emits a bare
// `<cite>`/`<cite/>`, drops the id, or drops the self-closing slash still
// gets captured here instead of leaking as literal text, with an empty or
// undefined id group in the bare case; validateCiteRefs rejects a bad id and
// ignores a missing one, the strip functions discard both unconditionally.
export function citeTagGlobal(): RegExp {
  return /<cite(?:\s+id="[^"]*")?\s*\/?>/g;
}
export function citeTagCapture(): RegExp {
  return /<cite(?:\s+id="([^"]*)")?\s*\/?>/g;
}
// Also hides a bare "<cite" or "<cite/" fragment with no attribute at all,
// not just one mid-attribute, since the id is now optional in the tag itself.
export function citeTagOpenFragment(): RegExp {
  return /<cite\/?(?:\s[^>]*)?$/;
}
// Covers the orphaned </cite> an off-script open/close pair leaves behind
// once the (now-optional-slash) opening regex above eats the opening half.
export function citeClosingTagGlobal(): RegExp {
  return /<\/cite\s*>/g;
}
// Mirrors citeTagOpenFragment for the closing half, a chunk boundary can
// split "</cite>" mid-token during streaming just as easily as the opener.
export function citeClosingTagOpenFragment(): RegExp {
  return /<\/(?:c|ci|cit|cite)?$/;
}
// Separate from citeTagGlobal because it matches the non-self-closing open
// tag plus its enclosed content as one unit: the model sometimes writes
// <cite id="x">some text</cite> instead of the self-closing form, and
// stripping the tags alone would leave "some text" behind as literal prose.
// Whatever the model put inside the tag is discarded along with it -- the
// prompt only ever instructs the self-closing form, so enclosed content is
// treated as malformed output, not a value worth salvaging. The body can't
// contain another <cite or </cite>, so a tag's own match never swallows a
// second tag nested or chained inside it -- but that also means a tag
// wrapping another cite tag fails to match here at all and falls through
// to the tag-only pass below, where the wrapper's own directly-owned text
// still leaks (nested cite tags aren't valid grammar to begin with; DW-94
// scoped this to the single, non-nested tag case).
export function citeTagEnclosedGlobal(): RegExp {
  return /<cite(?:\s+id="([^"]*)")?\s*>(?:(?!<\/?cite)[\s\S])*?<\/cite\s*>/g;
}
export function stripAllCiteTags(text: string): string {
  return text.replace(citeTagGlobal(), '').replace(citeClosingTagGlobal(), '');
}

// Every rendered surface strips both tag families together, this is the one
// call site those surfaces should use instead of composing the two themselves.
export function stripAllDisplayTags(text: string): string {
  return stripAllCiteTags(stripAllStatTags(text));
}

export const AUTH = {
  ACCESS_TOKEN_EXPIRY: '15m',
  REFRESH_TOKEN_EXPIRY_DAYS: 7,
  OAUTH_STATE_EXPIRY_SECONDS: 600,
  COOKIE_NAMES: {
    ACCESS_TOKEN: 'access_token',
    REFRESH_TOKEN: 'refresh_token',
    OAUTH_STATE: 'oauth_state',
  },
  GOOGLE_AUTH_URL: 'https://accounts.google.com/o/oauth2/v2/auth',
  GOOGLE_TOKEN_URL: 'https://oauth2.googleapis.com/token',
  GOOGLE_JWKS_URL: 'https://www.googleapis.com/oauth2/v3/certs',
  GOOGLE_SCOPES: 'openid email profile',
} as const;

export const SEED_ORG = {
  slug: 'seed-demo',
  name: 'Sunrise Cafe',
} as const;

export const AI_MONTHLY_QUOTA = {
  free: 3,
  pro: 100,
} as const;

export const MAX_DATASETS_PER_ORG = 20;

export const CSV_REQUIRED_COLUMNS = ['date', 'amount', 'category'] as const;
export const CSV_OPTIONAL_COLUMNS = ['label', 'parent_category', 'counterparty'] as const;
export const CSV_MAX_ROWS = 50_000;
export const ACCEPTED_FILE_TYPES = ['.csv', 'text/csv', 'application/vnd.ms-excel'] as const;

export const CHART_CONFIG = {
  ANIMATION_DURATION_MS: 500,
  ANIMATION_EASING: 'ease-in-out' as const,
  SKELETON_PULSE_MS: 1500,
  RESIZE_DEBOUNCE_MS: 200,
  LAZY_THRESHOLD: 0.1,
  SKELETON_FADE_MS: 150,
} as const;

export const AUDIT_ACTIONS = {
  AUTH_LOGIN: 'auth.login',
  AUTH_LOGOUT: 'auth.logout',
  AUTH_TOKEN_REFRESHED: 'auth.token_refreshed',
  AUTH_SIGNUP: 'auth.signup',
  AUTH_PASSWORD_RESET_REQUESTED: 'auth.password_reset_requested',
  AUTH_PASSWORD_RESET_COMPLETED: 'auth.password_reset_completed',
  ACCOUNT_DELETED: 'account.deleted',
  ORG_INVITE_SENT: 'org.invite_sent',
  ORG_INVITE_ACCEPTED: 'org.invite_accepted',
  ORG_INVITE_REVOKED: 'org.invite_revoked',
  ORG_MEMBER_REMOVED: 'org.member_removed',
  DATASET_UPLOADED: 'dataset.uploaded',
  DATASET_DELETED: 'dataset.deleted',
  DATASET_RENAMED: 'dataset.renamed',
  SUBSCRIPTION_CHECKOUT: 'subscription.checkout',
  SUBSCRIPTION_CANCELLED: 'subscription.cancelled',
  INTEGRATION_CONNECTED: 'integration.connected',
  INTEGRATION_DISCONNECTED: 'integration.disconnected',
  ADMIN_ORG_VIEWED: 'admin.org_viewed',
  ADMIN_STAT_CORRECTION_RESOLVED: 'admin.stat_correction_resolved',
  SETTINGS_DIGEST_CHANGED: 'settings.digest_changed',
  SHARE_CREATED: 'share.created',
  SHARE_REVOKED: 'share.revoked',
  FINANCIALS_UPDATED: 'financials.updated',
  CATEGORY_PLANS_UPDATED: 'category_plans.updated',
  PROPOSAL_APPROVED: 'proposal.approved',
  PROPOSAL_REJECTED: 'proposal.rejected',
  ADMIN_AGENT_TIER_ENABLED: 'admin.agent_tier_enabled',
  ADMIN_AGENT_TIER_DISABLED: 'admin.agent_tier_disabled',
  ADMIN_LOG_LEVEL_CHANGED: 'admin.log_level_changed',
  ADMIN_CONNECTOR_BACKFILLED: 'admin.connector_backfilled',
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];

export const AI_DISCLAIMER =
  'AI-generated analysis, not financial advice. Verify with your accountant.' as const;

// Marks the demo summary the seed fills in itself when it can't get one from Claude.
export const SAMPLE_PROMPT_VERSION = 'sample' as const;

export const SAMPLE_DISCLAIMER = 'Sample analysis, not financial advice.' as const;

export const ALERT_DISCLAIMER =
  'Information only. Not financial advice. Consult your accountant for decisions.' as const;

export { DIGEST_UTM_PARAMS, buildAlertUtmParams } from './utm.js';

// Alert email charts render server-side in apps/api, where `apps/web/app/globals.css`'s
// `--color-chart-*` custom properties don't exist (no browser, no cascade). These are the
// same colors hex-translated from that file's light theme so the email charts match the
// dashboard's palette; update both places together if the design tokens change.
export const EMAIL_CHART_COLORS = {
  revenue: '#009d7b',
  revenueDot: '#00906b',
  expense: '#3284d0',
  success: '#31aa40',
  destructive: '#cc272e',
  grid: '#e4e4e4',
  background: '#ffffff',
  mutedForeground: '#717171',
} as const;

export const DEMO_MODE_STATES = {
  SEED_ONLY: 'seed_only',
  SEED_PLUS_USER: 'seed_plus_user',
  USER_ONLY: 'user_only',
  EMPTY: 'empty',
} as const;

// What Pro costs, in the app's own words. The amount actually charged is the
// Stripe price named by STRIPE_PRICE_ID, and checkStripeHealth compares the two
// at boot, because they disagreed once already: the upgrade button said $29
// while checkout charged $29.99.
export const PRO_PRICE_CENTS = 2999;

// Built from the integer rather than carried alongside it, so the number shown
// and the number compared against Stripe cannot drift apart. Whole dollars lose
// the trailing zeros, so 2900 reads "$29", a branch the current price never
// takes. A function rather than two module-level temporaries so a test can
// reach it.
export function formatPriceCents(cents: number): string {
  const dollars = Math.floor(cents / 100);
  const remainder = cents % 100;
  return remainder === 0 ? `$${dollars}` : `$${dollars}.${String(remainder).padStart(2, '0')}`;
}

export const PRO_PRICE_DISPLAY = formatPriceCents(PRO_PRICE_CENTS);

// Shopify is the only connector whose connect call needs input from the user,
// so it is the only one that can be asked to start with a value the provider
// will refuse. The rule lived in apps/api, which apps/web cannot import, so the
// button either duplicated it or skipped the check and let the server answer.
// It skipped it, and a disabled button with nothing to say was the result.
export const SHOPIFY_SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export function isShopifyShopDomain(shop: string): boolean {
  return SHOPIFY_SHOP_DOMAIN.test(shop);
}
