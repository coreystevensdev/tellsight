// A role's trust policy names the exact OIDC subjects it will accept, and a
// workflow's subject is decided by how the job is written, not by where the
// role is declared. The two drift apart silently in both directions: an apply
// that drops a subject breaks the workflow presenting it, and a workflow that
// starts presenting a new one breaks on its next run. Neither turns anything
// red at the time.
//
// #382 is the worked example. It bound the deploy to a production environment,
// which changed its subject to environment:production, and touched only the
// workflow. The live role was given the second subject outside terraform and
// ec2.tf kept declaring one, so every plan for twelve days proposed removing
// the only subject the deploy can present.
//
// Reads `aws iam get-role` JSON on stdin, or --from-terraform <ec2.tf>.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const REPO = process.env.GITHUB_REPOSITORY ?? 'coreystevensdev/tellsight';
const WORKFLOWS = '.github/workflows';

// The one hand-maintained link in here: a workflow names a secret, terraform
// names a resource, and nothing in either file connects them. An unrecognised
// secret is a failure rather than a skip, so a new role cannot arrive unchecked.
const ROLE_BY_SECRET = {
  AWS_ROLE_ARN: { tf: 'github_actions', aws: 'tellsight-github-actions' },
  AWS_ALARM_DRIFT_ROLE_ARN: { tf: 'alarm_drift', aws: 'tellsight-alarm-drift' },
};

const problems = [];
const fail = (msg) => problems.push(msg);

// Jobs sit at two-space indent under `jobs:`, their own keys at four. Splitting
// on the job headers is enough to ask per-job questions without a yaml parser,
// which this cannot have: the drift workflow runs on the runner's bare node so
// it never needs pnpm installed to check production.
function jobsOf(text) {
  const at = text.search(/^jobs:\s*$/m);
  if (at === -1) return [];
  const body = text.slice(at);
  const headers = [...body.matchAll(/^ {2}([A-Za-z0-9_-]+):\s*$/gm)];
  return headers.map((h, i) => ({
    name: h[1],
    text: body.slice(h.index, headers[i + 1]?.index ?? body.length),
  }));
}

// An `environment` replaces the ref in the subject rather than joining it, so a
// job that declares one never presents refs/heads/main at all. Both spellings
// appear in the wild: `environment: production` and a block with `name:`.
function environmentOf(jobText) {
  const inline = /^ {4}environment:[ \t]*([^\s#]+)[ \t]*$/m.exec(jobText);
  if (inline) return inline[1].replace(/^['"]|['"]$/g, '');
  const block = /^ {4}environment:\s*\n(?: {6}.*\n)*? {6}name:[ \t]*([^\s#]+)/m.exec(jobText);
  return block ? block[1].replace(/^['"]|['"]$/g, '') : null;
}

function subjectsFromWorkflows() {
  const wanted = new Map(); // aws role name -> Set of subjects
  let found = 0;

  for (const file of readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))) {
    const text = readFileSync(join(WORKFLOWS, file), 'utf8');
    const jobsAt = text.search(/^jobs:\s*$/m);
    const onBlock = jobsAt === -1 ? text : text.slice(0, jobsAt);
    const prTriggered = /^\s{2}pull_request:?\s*$/m.test(onBlock);

    for (const job of jobsOf(text)) {
      const secret = /role-to-assume:.*?secrets\.([A-Z0-9_]+)/s.exec(job.text)?.[1];
      if (!secret) continue;
      found += 1;

      const role = ROLE_BY_SECRET[secret];
      if (!role) {
        fail(`${file}:${job.name} assumes secrets.${secret}, which maps to no role here. Add it to ROLE_BY_SECRET.`);
        continue;
      }

      // A pull_request run presents repo:owner/repo:pull_request, and PR-authored
      // code must never hold a role. The guard is the only thing making that
      // subject unreachable, so its absence is the finding, not the subject.
      const guarded = /github\.event_name\s*!=\s*'pull_request'/.test(job.text);
      if (prTriggered && !guarded) {
        fail(`${file}:${job.name} assumes a role and its workflow triggers on pull_request with no event_name guard.`);
        continue;
      }

      const env = environmentOf(job.text);
      const subject = env
        ? `repo:${REPO}:environment:${env}`
        : `repo:${REPO}:ref:refs/heads/main`;

      if (!wanted.has(role.aws)) wanted.set(role.aws, new Set());
      wanted.get(role.aws).add(subject);
      console.log(`  ${file}:${job.name} -> ${role.aws}`);
      console.log(`      presents ${subject}${env ? `  (environment ${env})` : ''}`);
    }
  }

  if (found === 0) {
    console.error('No role-assuming job found in any workflow. Either the');
    console.error('role-to-assume regex stopped matching or the workflows moved.');
    console.error('Not a pass.');
    process.exit(1);
  }
  return wanted;
}

// Terraform mode reads the sub condition straight out of the HCL. jsonencode
// keeps it readable, so the list or scalar after the sub key is the grant.
function subjectsFromTerraform(path) {
  const tf = readFileSync(path, 'utf8');
  const accepted = new Map();
  for (const m of tf.matchAll(/resource\s+"aws_iam_role"\s+"([^"]+)"([\s\S]*?)\n}/g)) {
    const [, tfName, body] = m;
    const entry = Object.values(ROLE_BY_SECRET).find((r) => r.tf === tfName);
    if (!entry) continue;
    const sub = /githubusercontent\.com:sub"\s*=\s*(\[[\s\S]*?\]|"[^"]*")/.exec(body)?.[1];
    if (!sub) {
      fail(`${path}: ${tfName} declares no githubusercontent.com:sub condition.`);
      continue;
    }
    accepted.set(entry.aws, new Set([...sub.matchAll(/"([^"]+)"/g)].map((s) => s[1])));
  }
  return accepted;
}

// get-role returns one role, so the workflow concatenates a call per role into
// an array. Every role in ROLE_BY_SECRET has to appear: a role left out of the
// input would otherwise be a role nothing compared.
function subjectsFromAws(json) {
  const roles = [JSON.parse(json)].flat().map((d) => d.Role).filter(Boolean);
  if (roles.length === 0) {
    console.error('Expected `aws iam get-role` JSON, or an array of them, each');
    console.error('with a Role key. Got none. Not a pass.');
    process.exit(1);
  }

  const accepted = new Map();
  for (const role of roles) {
    const subs = new Set();
    for (const st of [role.AssumeRolePolicyDocument?.Statement].flat()) {
      const v = st?.Condition?.StringEquals?.['token.actions.githubusercontent.com:sub'];
      if (v) [v].flat().forEach((s) => subs.add(s));
    }
    accepted.set(role.RoleName, subs);
  }

  for (const { aws } of Object.values(ROLE_BY_SECRET)) {
    if (!accepted.has(aws)) fail(`${aws} is in ROLE_BY_SECRET and absent from the get-role input, so nothing checked it.`);
  }
  return accepted;
}

const tfArg = process.argv.indexOf('--from-terraform');
const mode = tfArg === -1 ? 'deployed' : 'terraform';
const accepted =
  mode === 'terraform' ? subjectsFromTerraform(process.argv[tfArg + 1]) : subjectsFromAws(readFileSync(0, 'utf8'));

console.log(`What the workflows present (repo ${REPO}):`);
const wanted = subjectsFromWorkflows();

console.log(`\nWhat ${mode === 'terraform' ? 'ec2.tf declares' : 'the live role accepts'}:`);
for (const [role, subs] of accepted) {
  console.log(`  ${role}: ${[...subs].join(', ') || '(none)'}`);
}

console.log('');
for (const [role, subs] of accepted) {
  const need = wanted.get(role);
  if (!need) {
    fail(`${role} accepts subjects but no workflow assumes it. An unused grant is a grant.`);
    continue;
  }
  for (const s of need) {
    if (!subs.has(s)) fail(`${role} does not accept "${s}", which a workflow presents. That workflow cannot assume it.`);
  }
  for (const s of subs) {
    if (!need.has(s)) fail(`${role} accepts "${s}", which no workflow presents. Either it is stale or a consumer is unparsed.`);
  }
}

// A role every workflow wants but neither source declares would otherwise pass
// by never being compared.
for (const role of wanted.keys()) {
  if (!accepted.has(role)) fail(`${role} is assumed by a workflow and absent from ${mode === 'terraform' ? 'ec2.tf' : 'the describe output'}.`);
}

if (problems.length) {
  console.error(`${problems.length} problem${problems.length === 1 ? '' : 's'}:`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(`Every subject a workflow presents is accepted, and nothing extra is.`);
