import type { SubscriptionTier } from '../../db/queries/subscriptions.js';
import { aiSummariesQueries } from '../../db/queries/index.js';
import type { db, DbTransaction } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import { aiSummaryNotCachedTotal } from '../../lib/metrics.js';
import { ANALYTICS_EVENTS } from 'shared/constants';
import { findDirectiveLanguage } from 'shared/agent';
import { trackEvent } from '../analytics/trackEvent.js';
import {
  stripInvalidCiteRefs,
  stripInvalidStatRefs,
  validateCiteRefs,
  validateStatRefs,
  validateSummary,
} from '../curation/index.js';
import type { ComputedStat } from '../curation/index.js';
import { transparencyMetadataSchema } from '../curation/index.js';

interface FinalizeStreamSummaryInput {
  orgId: number;
  datasetId: number;
  userId: number;
  tier: SubscriptionTier;
  promptVersion: string;
  fullText: string;
  promptedStats: ComputedStat[];
  referenceText: string;
  metadata: ReturnType<typeof transparencyMetadataSchema.parse>;
  client?: typeof db | DbTransaction;
  checks?: StreamSummaryChecks;
}

export interface StreamSummaryChecks {
  cachedText: string;
  statRefReport: ReturnType<typeof validateStatRefs>;
  citeReport: ReturnType<typeof validateCiteRefs>;
  validationReport: ReturnType<typeof validateSummary>;
  summarySaved: boolean;
}

// The only place the keep rule is written. The cache gate below and the `done` event both read it,
// so they cannot drift apart.
const isKeepable = (status: string) => status === 'clean' || status === 'warnings';

/**
 * The strip-then-validate chain, with no logging or IO, so streamHandler can run it before it
 * writes `done` and hand the result back here rather than it running twice.
 *
 * Order is why this is one unit: validateSummary reads the STRIPPED text, because that is what
 * gets stored and what every later view and share link prints. Validating fullText instead would
 * judge text the reader never sees and change the verdict.
 */
export function checkStreamSummary({
  fullText,
  promptedStats,
  referenceText,
  datasetId,
}: Pick<
  FinalizeStreamSummaryInput,
  'fullText' | 'promptedStats' | 'referenceText' | 'datasetId'
>): StreamSummaryChecks {
  const statRefReport = validateStatRefs(fullText, promptedStats);
  let cachedText = fullText;
  if (statRefReport.invalidRefs.length > 0) {
    cachedText = stripInvalidStatRefs(fullText, statRefReport.invalidRefs);
  }

  const citeReport = validateCiteRefs(cachedText, promptedStats, datasetId);
  if (citeReport.invalidRefs.length > 0) {
    cachedText = stripInvalidCiteRefs(cachedText, citeReport.invalidRefs);
  }

  const validationReport = validateSummary(cachedText, promptedStats, { referenceText });
  return {
    cachedText,
    statRefReport,
    citeReport,
    validationReport,
    summarySaved: isKeepable(validationReport.status),
  };
}

export async function finalizeStreamSummary({
  orgId,
  datasetId,
  userId,
  tier,
  promptVersion,
  fullText,
  promptedStats: pipelineStats,
  referenceText,
  metadata,
  client,
  checks,
}: FinalizeStreamSummaryInput): Promise<void> {
  // streamHandler runs the chain before it writes `done`, so the reader can be told, and passes the
  // result back here rather than letting it run twice. The fallback covers callers that do not
  // stream, such as runFullPipeline.
  const { cachedText, statRefReport, citeReport, validationReport, summarySaved } =
    checks ??
    checkStreamSummary({ fullText, promptedStats: pipelineStats, referenceText, datasetId });

  // Either kind of id is model-written and can carry a customer name, so only the count is recorded.
  if (statRefReport.invalidRefs.length > 0) {
    const invalidRefCount = statRefReport.invalidRefs.length;
    logger.warn(
      { orgId, datasetId, invalidRefCount, promptVersion },
      'AI summary referenced unknown stat IDs, stripped before cache',
    );
    trackEvent(orgId, userId, ANALYTICS_EVENTS.AI_CHART_REF_INVALID, {
      datasetId,
      tier,
      promptVersion,
      invalidRefCount,
      validStatIds: pipelineStats.map((stat) => stat.statType),
    });
  }

  if (citeReport.invalidRefs.length > 0) {
    const invalidRefCount = citeReport.invalidRefs.length;
    logger.warn(
      { orgId, datasetId, invalidRefCount, promptVersion },
      'AI summary referenced unknown stat instance IDs, stripped before cache',
    );
    trackEvent(orgId, userId, ANALYTICS_EVENTS.AI_CITE_REF_INVALID, {
      datasetId,
      tier,
      promptVersion,
      invalidRefCount,
    });
  }

  if (validationReport.status === 'clean') {
    logger.info(
      {
        orgId,
        datasetId,
        numbersChecked: validationReport.numbersChecked,
        allowedValueCount: validationReport.allowedValueCount,
      },
      'AI summary validation clean',
    );
  } else {
    logger.warn(
      {
        orgId,
        datasetId,
        status: validationReport.status,
        numbersChecked: validationReport.numbersChecked,
        unmatchedCount: validationReport.unmatchedNumbers.length,
        promptVersion,
      },
      'AI summary validation flagged unmatched numbers',
    );
    trackEvent(orgId, userId, ANALYTICS_EVENTS.AI_SUMMARY_VALIDATION_FLAGGED, {
      datasetId,
      tier,
      promptVersion,
      status: validationReport.status,
      numbersChecked: validationReport.numbersChecked,
      unmatchedCount: validationReport.unmatchedNumbers.length,
      unmatchedSample: validationReport.unmatchedNumbers.slice(0, 3),
    });
  }

  const directivePhrases = findDirectiveLanguage(fullText);
  if (directivePhrases.length > 0) {
    logger.warn(
      { orgId, datasetId, phrases: directivePhrases, promptVersion },
      'AI summary contained banned directive language',
    );
    trackEvent(orgId, userId, ANALYTICS_EVENTS.AI_SUMMARY_DIRECTIVE_LANGUAGE_FLAGGED, {
      datasetId,
      tier,
      promptVersion,
      phrases: directivePhrases,
    });
  }

  // Every later view and share link reads the cached row, so an unlisted status stays uncached.
  if (!summarySaved) {
    aiSummaryNotCachedTotal.inc({ tier });
    logger.warn(
      {
        orgId,
        datasetId,
        status: validationReport.status,
        unmatchedCount: validationReport.unmatchedNumbers.length,
        promptVersion,
      },
      'AI summary not cached, validator marked it suspicious',
    );
    return;
  }

  try {
    await aiSummariesQueries.storeSummary({
      orgId,
      datasetId,
      content: cachedText,
      metadata,
      promptVersion,
      client,
    });
    logger.info({ orgId, datasetId }, 'AI summary streamed and cached');
  } catch (cacheErr) {
    // DrizzleQueryError's message carries the summary in its params, and its name is just Error.
    logger.warn(
      {
        orgId,
        datasetId,
        errName: (cacheErr as object | null)?.constructor?.name,
        pgCode: (cacheErr as { cause?: { code?: unknown } } | null)?.cause?.code,
      },
      'failed to cache AI summary, stream already delivered',
    );
  }
}
