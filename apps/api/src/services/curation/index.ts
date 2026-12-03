import type { BusinessProfile, OrgFinancials } from 'shared/types';

import { logger } from '../../lib/logger.js';
import {
  dataRowsQueries,
  aiSummariesQueries,
  statCorrectionsQueries,
  categoryPlansQueries,
} from '../../db/queries/index.js';
import type { db, DbTransaction } from '../../lib/db.js';
import { computeStats } from './computation.js';
import { costBlindSources, counterpartyBlindSources } from './computationPrimitives.js';
import { rankInsights, scoringConfig } from './scoring.js';
import { assemblePrompt } from './assembly.js';
import { validateSummary, validateStatRefs, stripInvalidStatRefs, validateCiteRefs, stripInvalidCiteRefs } from './validator.js';
import { generateInterpretation } from '../aiInterpretation/claudeClient.js';
import { transparencyMetadataSchema } from './types.js';
import type { ScoredInsight } from './types.js';

export interface CurationPipelineResult {
  // Ranked and capped to scoringConfig.topN -- the array this function has
  // always returned, used by the stat-detail path, NL Q&A, and alert rule
  // matching.
  insights: ScoredInsight[];
  // Every scored candidate, same order, before the topN cap. assemblePrompt
  // needs this rather than `insights`: filtering below-floor stats out of an
  // already-capped array can only shrink it, never backfill from a thicker
  // stat ranked just past the cut.
  scoredPool: ScoredInsight[];
  // The connectors feeding this dataset when every one of them is revenue-only,
  // empty otherwise. Returned rather than recomputed downstream because the
  // rows are already here and nothing else has them: the digest and the
  // dashboard would each need their own query to ask the same question.
  //
  // This is what stops a revenue-only org being told nothing. The pipeline
  // happily produces eight insights for one, all of them totals and averages,
  // and before this nothing distinguished that from a quiet week (DW-279).
  costBlindSources: string[];
  // Orthogonal to the above: a source can see both sides of the ledger and
  // still name nobody, so customer concentration has its own blindness.
  counterpartyBlindSources: string[];
}

export async function runCurationPipeline(
  orgId: number,
  datasetId: number,
  client?: typeof db | DbTransaction,
  financials?: OrgFinancials | null,
  // Callers that already fetched the org's active corrections for another
  // reason (evaluateOrg.ts needs the same set for a side-channel query) can
  // pass it through here instead of paying for a second identical query.
  activeCorrectionIds?: string[],
): Promise<CurationPipelineResult> {
  const rows = await dataRowsQueries.getRowsByDataset(orgId, datasetId, client);

  if (rows.length === 0) {
    logger.warn({ orgId, datasetId }, 'curation pipeline got 0 rows, dataset may not exist');
    return { insights: [], scoredPool: [], costBlindSources: [], counterpartyBlindSources: [] };
  }

  logger.info({ orgId, datasetId, rowCount: rows.length }, 'curation pipeline started');

  // Fetched here rather than taken as a parameter, the way rows are: plans are
  // per-org and orgId is already an argument, so making every caller fetch them
  // would add a sixth positional parameter and a way to forget. Passing the same
  // `client` means they inherit exactly the RLS treatment the rows above get,
  // which in every production path is dbAdmin from a worker with no request
  // context.
  const categoryPlans = await categoryPlansQueries.listCategoryPlans(orgId, client);

  const stats = computeStats(rows, {
    trendMinPoints: scoringConfig.thresholds.trendMinDataPoints,
    financials: financials ?? null,
    categoryPlans,
  });
  if (categoryPlans.length > 0) {
    logger.info({ orgId, planCount: categoryPlans.length }, 'curation included category plans');
  }
  logger.info({ orgId, statCount: stats.length }, 'curation layer 1 complete');

  const resolvedCorrectionIds =
    activeCorrectionIds ?? (await statCorrectionsQueries.getActiveCorrectionStatIds(orgId, client));
  const excludedStatIds = new Set(resolvedCorrectionIds);
  if (excludedStatIds.size > 0) {
    logger.info({ orgId, datasetId, excludedCount: excludedStatIds.size }, 'excluding approved stat corrections from scoring');
  }

  const scoredPool = rankInsights(stats, excludedStatIds, datasetId);
  const insights = scoredPool.slice(0, scoringConfig.topN);
  logger.info({ orgId, insightCount: insights.length }, 'curation layer 2 complete');

  const blindSources = costBlindSources(rows);
  const anonymousSources = counterpartyBlindSources(rows);
  if (blindSources.length > 0) {
    // Logged at info rather than warn: the org is not broken, it connected
    // something that cannot answer half the questions. An operator reading this
    // is looking at a tier problem, not an incident.
    logger.info(
      { orgId, datasetId, sources: blindSources, insightCount: insights.length },
      'dataset has no cost-visible source, margin and break-even are not computable',
    );
  }

  return {
    insights,
    scoredPool,
    costBlindSources: blindSources,
    counterpartyBlindSources: anonymousSources,
  };
}

export interface FullPipelineResult {
  content: string;
  fromCache: boolean;
}

// Only tests call this. The dashboard summary streams through streamHandler, where
// finalizeStreamSummary keeps a suspicious summary out of the cache. This stores one
// anyway, so a production caller needs that guard first.
export async function runFullPipeline(
  orgId: number,
  datasetId: number,
  businessProfile?: BusinessProfile | null,
): Promise<FullPipelineResult> {
  const cached = await aiSummariesQueries.getCachedSummary(orgId, datasetId);
  if (cached) {
    logger.info({ orgId, datasetId }, 'ai_summaries cache hit');
    return { content: cached.content, fromCache: true };
  }

  logger.warn({ orgId, datasetId }, 'ai_summaries cache miss, generating fresh summary');

  // Pull the financial subset directly from the business profile JSONB, the runway
  // fields (cashOnHand, cashAsOfDate, businessStartedDate, monthlyFixedCosts) live
  // alongside onboarding fields. Pass only the financial subset into the pipeline.
  const financials = businessProfile
    ? {
        cashOnHand: businessProfile.cashOnHand,
        cashAsOfDate: businessProfile.cashAsOfDate,
        businessStartedDate: businessProfile.businessStartedDate,
        monthlyFixedCosts: businessProfile.monthlyFixedCosts,
      }
    : null;

  const { scoredPool } = await runCurationPipeline(orgId, datasetId, undefined, financials);
  const { system, user, metadata, promptedStats, referenceText } = assemblePrompt(
    scoredPool,
    datasetId,
    undefined,
    businessProfile,
  );

  const validatedMetadata = transparencyMetadataSchema.parse(metadata);

  logger.info(
    { orgId, datasetId, promptVersion: metadata.promptVersion, statCount: metadata.insightCount },
    'calling Claude API',
  );

  const content = await generateInterpretation({ system, user });
  const pipelineStats = promptedStats;

  // Tier 2 chart-ref check, same defense-in-depth as finalizeStreamSummary.ts.
  // Strip hallucinated stat refs before the cache write.
  //
  // No AI_CHART_REF_INVALID analytics emit here because runFullPipeline has
  // no userId/tier in scope. The log.warn below is the observable signal;
  // finalizeStreamSummary.ts is the only path that fires the analytics event.
  const refReport = validateStatRefs(content, pipelineStats);
  const chartRefsStripped = refReport.invalidRefs.length > 0
    ? stripInvalidStatRefs(content, refReport.invalidRefs)
    : content;
  if (refReport.invalidRefs.length > 0) {
    logger.warn(
      { orgId, datasetId, invalidRefs: refReport.invalidRefs, promptVersion: metadata.promptVersion },
      'AI summary referenced unknown stat IDs, stripped before cache',
    );
  }

  // Tier 2b citation check, same shape but at instance granularity. Runs
  // against chartRefsStripped (not raw content) so this pass and Tier 2
  // above can never re-introduce what the other just removed.
  //
  // We return `cachedContent` (stripped) rather than raw `content` so the
  // first-call response matches what the next cache hit will return. The
  // alternative, returning raw on first call, stripped on later calls
  // would set a trap where users see different text depending on cache state.
  const citeReport = validateCiteRefs(chartRefsStripped, pipelineStats, datasetId);
  const cachedContent = citeReport.invalidRefs.length > 0
    ? stripInvalidCiteRefs(chartRefsStripped, citeReport.invalidRefs)
    : chartRefsStripped;
  if (citeReport.invalidRefs.length > 0) {
    logger.warn(
      { orgId, datasetId, invalidRefs: citeReport.invalidRefs, promptVersion: metadata.promptVersion },
      'AI summary referenced unknown stat instance IDs, stripped before cache',
    );
  }

  const report = validateSummary(content, pipelineStats, { referenceText });
  if (report.status === 'clean') {
    logger.info(
      { orgId, datasetId, numbersChecked: report.numbersChecked },
      'AI summary validation clean',
    );
  } else {
    logger.warn(
      {
        orgId,
        datasetId,
        status: report.status,
        unmatched: report.unmatchedNumbers,
        promptVersion: metadata.promptVersion,
      },
      'AI summary validation flagged unmatched numbers',
    );
  }

  await aiSummariesQueries.storeSummary({
    orgId,
    datasetId,
    content: cachedContent,
    metadata: validatedMetadata,
    promptVersion: metadata.promptVersion,
  });

  logger.info({ orgId, datasetId }, 'ai summary stored in cache');

  return { content: cachedContent, fromCache: false };
}

export type { ComputedStat, ScoredInsight, ScoringConfig, AssembledContext, TransparencyMetadata } from './types.js';
export { StatType, transparencyMetadataSchema } from './types.js';
export { assemblePrompt } from './assembly.js';
export { validateSummary, validateStatRefs, stripInvalidStatRefs, validateCiteRefs, stripInvalidCiteRefs } from './validator.js';
export type { ValidationReport, UnmatchedNumber, ValidateOptions, StatRefReport } from './validator.js';
