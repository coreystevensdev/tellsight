// Fails when a production dependency carries a high or critical advisory that
// nobody has looked at.
//
// The reason this is a script and not `pnpm audit --audit-level high` in a CI
// step: most of what an audit reports in a monorepo is not reachable from the
// deployed artifact, so a bare threshold goes red on noise, gets muted within a
// week, and then reports nothing forever. The list below is the difference. An
// advisory leaves this gate one of two ways, fixed or written down with a
// reason, and anything else fails the build.
//
// Fixing is the default and usually a pnpm override. body-parser, multer and
// dompurify were all closed that way on 2026-10-25. Acknowledge only when the
// fix does not exist yet or is genuinely not applicable, and say which.

import { execFileSync } from 'node:child_process';

import {
  classifyAudit,
  parseAuditReport,
  type Acknowledgement,
  type Advisory,
} from './safety-gates/dependency-audit.js';

const ACKNOWLEDGED: Acknowledgement[] = [
  {
    module: 'domutils',
    reviewed: '2026-12-25',
    reason:
      'CPU and memory blowups in removeSubsets() and getFeed(), reached only via ' +
      'apps/api > @react-email/render > html-to-text > htmlparser2 > domutils. ' +
      'html-to-text runs only for plainText renders, which this app never asks for, ' +
      'and it calls parseDocument, not the feed or subset helpers. The fix is in ' +
      'domutils 4, and forcing it means moving htmlparser2 two majors under html-to-text.',
    revisit:
      'when html-to-text moves to htmlparser2 12, or if anything here renders plainText ' +
      'or imports domutils or htmlparser2 directly',
  },
];

function audit(): Advisory[] {
  let raw: string;
  try {
    raw = execFileSync('pnpm', ['audit', '--prod', '--json'], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    // pnpm exits non-zero whenever it finds anything at all, so a non-zero exit
    // is the normal case here and the output is still on stdout.
    const out = (err as { stdout?: string }).stdout;
    if (!out) throw err;
    raw = out;
  }

  return parseAuditReport(raw);
}

const { unacknowledged, covered, obsolete } = classifyAudit(audit(), ACKNOWLEDGED);

for (const acknowledgement of covered) {
  console.log(`OK (acknowledged ${acknowledgement.reviewed}): ${acknowledgement.module}`);
}

// An acknowledgement for something the audit no longer reports is stale, and a
// stale entry is how a list like this stops describing reality.
for (const ack of obsolete) {
  console.log(`STALE: ${ack.module} is acknowledged but no longer reported. Remove the entry.`);
}

if (unacknowledged.length > 0) {
  console.error(`\nFAIL: ${unacknowledged.length} unacknowledged high/critical advisories\n`);
  for (const a of unacknowledged) {
    const via = a.findings?.[0]?.paths?.[0] ?? 'unknown path';
    console.error(`  [${a.severity}] ${a.module_name}: ${a.title}`);
    console.error(`     patched in: ${a.patched_versions ?? 'unknown'}`);
    console.error(`     via: ${via}\n`);
  }
  console.error('Fix it with a pnpm override, or add an entry to ACKNOWLEDGED in this file');
  console.error('with a reason and a revisit condition.');
  process.exit(1);
}

console.log(`\nPASS: no unacknowledged high or critical advisories in production dependencies`);
