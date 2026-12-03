import { agentProposalSchema, type AgentProposal } from 'shared/agent';

import { logger } from '../../lib/logger.js';
import { validateSummary } from './validator.js';
import type { ComputedStat } from './types.js';

// A stat's declared direction, where it has one. The detail shapes that carry
// one each use their own vocabulary, so this reads the field rather than mapping
// it onto anything shared. See ADR 0003.
function declaredDirection(stat: ComputedStat): string | undefined {
  const d = (stat.details as { direction?: unknown }).direction;
  return typeof d === 'string' ? d : undefined;
}

// Schema validation, evidence-scope check, figure check and direction check for
// one candidate proposal. Called from the tool-call path (curation/proposals.ts).
// Logs and returns null rather than throwing, a partial result is more useful
// than a hard failure when only some of a batch is bad.
//
// Takes the stats keyed by the id the prompt printed, because every check needs
// both halves: the key set to scope evidence, and the stat itself to verify
// against.
export function validateProposalCandidate(
  candidate: unknown,
  statsById: Map<string, ComputedStat>,
): AgentProposal | null {
  const result = agentProposalSchema.safeParse(candidate);
  if (!result.success) {
    logger.warn(
      { issues: result.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })) },
      'agent proposal failed schema validation',
    );
    return null;
  }

  // Trim before scope-checking -- the model is asked to copy IDs out of
  // `[cite: id]` tokens verbatim and occasionally picks up incidental
  // whitespace, which would otherwise fail a strict Map.has() match.
  const trimmedEvidence = result.data.evidence.map((id) => id.trim());
  const outOfScope = trimmedEvidence.filter((id) => !statsById.has(id));
  if (outOfScope.length > 0) {
    logger.info(
      { kind: result.data.kind, outOfScopeCount: outOfScope.length },
      'agent proposal dropped: evidence cites out-of-scope stat IDs',
    );
    return null;
  }

  // An instance id embeds the stat's category, which is the tenant's own label
  // (a customer, a product line), so logs carry the stat type instead.
  const evidenceTypes = trimmedEvidence.map((id) => statsById.get(id)!.statType);

  // The scope check above proves the proposal cited real stats. It says nothing
  // about whether the numbers in the prose came from them, which is the failure
  // the dashboard summary has had covered since validateSummary existed and this
  // path never did.
  //
  // The dashboard can only flag: by the time the full text exists it has already
  // streamed to the browser. A proposal is a complete object before anything
  // uses it, so the same check can reject here. Any unmatched figure is enough,
  // where a summary tolerates up to three, because a proposal is a title and a
  // couple of sentences and the prompt explicitly allows proposing nothing.
  //
  // Allowed values come from the whole pipeline stat set rather than just this
  // proposal's evidence. Scoping it to the evidence would also catch a figure
  // lifted from an uncited stat, but a finding that connects two stats while
  // citing one is a real shape, and dropping those is a worse trade than missing
  // that case.
  const prose = [result.data.title, result.data.explanation, result.data.recommendation]
    .filter((part): part is string => Boolean(part))
    .join('\n');
  const figures = validateSummary(prose, [...statsById.values()]);
  if (figures.unmatchedNumbers.length > 0) {
    logger.info(
      {
        kind: result.data.kind,
        evidenceTypes,
        numbersChecked: figures.numbersChecked,
        unmatchedCount: figures.unmatchedNumbers.length,
      },
      'agent proposal dropped: figures not derivable from the computed stats',
    );
    return null;
  }

  // Direction, by literal comparison against the token the stat itself declares.
  // Omitting `movement` is always fine; stating one that disagrees is not. Two
  // cases deliberately pass without comparison, both from ADR 0003: more than one
  // direction-bearing stat cited is ambiguous rather than wrong, because "margin
  // shrank while revenue grew" is a shape the prompt asks for.
  const movement = result.data.movement;
  if (movement !== undefined) {
    const directions = trimmedEvidence
      .map((id) => declaredDirection(statsById.get(id)!))
      .filter((d): d is string => d !== undefined);

    if (directions.length === 0) {
      // The field goes, the finding stays. ADR 0003 argued the whole-proposal
      // drop for the contradiction case below and justified this one in a single
      // line, and the first agent baseline measured the difference: 19 proposals
      // deleted here, all of them the same correct 2.4-month runway flag, against
      // 0 declared contradictions in 67 calls (DW-263). Nothing downstream reads
      // `movement` either, so clearing it costs nothing a reader would notice.
      logger.info(
        { kind: result.data.kind, movement, evidenceTypes },
        'agent proposal movement cleared: cited stats declare no direction',
      );
      return { ...result.data, evidence: trimmedEvidence, movement: undefined };
    }
    if (directions.length === 1 && directions[0] !== movement) {
      logger.info(
        {
          kind: result.data.kind,
          movement,
          statDirection: directions[0],
          evidenceTypes,
        },
        'agent proposal dropped: stated movement contradicts the cited stat',
      );
      return null;
    }
  }

  return { ...result.data, evidence: trimmedEvidence };
}
