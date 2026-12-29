import { appendFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const unknown = 'NOT_CHECKED';
const text = (v, pattern) => typeof v === 'string' && pattern.test(v) ? v : unknown;
const enumValue = (v, values) => values.split(' ').includes(v) ? v : unknown;
const state = (v, values) => enumValue(typeof v === 'string' ? v.toUpperCase() : '', values);
const number = v => typeof v === 'string' && /^(0|[1-9]\d{0,14})$/.test(v) ? Number(v) : unknown;
const code = v => text(v, /^(?:DRAFT_(?:TAG|NOTES|TAG_AND_NOTES|TARGET|PERMISSION|AMBIGUOUS_WRITE|CONFLICT|MISSING|READ_ERROR)|NPM_(?:AUTHORIZATION|IDENTITY|JOURNAL|LIFECYCLE|MODE|REGISTRY|PENDING|ABSENT|CONFLICT|INTEGRITY|PROVENANCE|AMBIGUOUS_WRITE|BLOCKED|UNAVAILABLE|VERIFY|PUBLISH|AUTH|TIMEOUT)|PREPARATION_FAILED|DISPATCH_(?:FAILED|PENDING|UNKNOWN|REJECTED)|TARGET_FAILED|DEPLOY_FAILED|VERIFICATION_FAILED|INPUT_BLOCKED|CHECKS_FAILED)$/);

function advice(r) {
  if ([r.integrity, r.provenance].includes('CONFLICT') || /CONFLICT|AMBIGUOUS_WRITE|INTEGRITY|PROVENANCE/.test(r.failureCode))
    return 'Stop. Escalate to the maintainer with the checked digest and run links. Do not repeat a write.';
  if (r.failureCode === 'NPM_ABSENT') return 'Confirm absence in read-only preflight. Check earlier reservations before considering any write.';
  if (r.failureCode === 'DISPATCH_UNKNOWN') return 'Stop. Escalate with caller, mode, tag and SHA. Inspect dispatch history and do not redispatch.';
  if (r.failureCode === 'DISPATCH_REJECTED') return 'Check workflow permissions and inputs with the maintainer before any new request.';
  if (r.failureCode === 'DISPATCH_PENDING') return 'Wait for the linked downstream run. Do not redispatch.';
  if (r.stage === 'dispatch' && r.failureCode === 'DEPLOY_FAILED') return 'Inspect the failed downstream attempt and reservations. Use verify-only before any recovery.';
  if (r.npm === 'PENDING' || r.npm === 'BLOCKED' || r.failureCode.startsWith('NPM_'))
    return 'Stop writes. Use verify-only and inspect the existing publication reservation. Escalate uncertain state.';
  if (r.stage === 'dispatch') return 'Check the downstream run and dispatch history. A dispatch receipt does not verify publication.';
  if (['DRAFT_TAG','DRAFT_NOTES','DRAFT_TAG_AND_NOTES'].includes(r.failureCode))
    return 'Use preflight. Only consider repair-draft after confirming the sole eligible empty draft and exact target.';
  if (r.outcome !== 'SUCCESS' || r.failureCode !== unknown)
    return 'Stop. Inspect the failed stage, then use read-only preflight on trusted main.';
  if (r.npm === 'PUBLISHED' && r.integrity === 'VERIFIED' && r.provenance === 'VERIFIED')
    return 'Check GitHub release state and scope separately. Record independent distribution evidence.';
  if (r.npm === 'ABSENT') return 'Confirm absence and authorization in preflight. Escalate any earlier write before selecting a recovery mode.';
  return 'Inspect the linked run and use verify-only to collect missing evidence.';
}

// Construct both outputs from a closed vocabulary. Never interpolate event
// payloads, command errors, request headers, runner paths or dispatch reasons.
export function makeReport(e) {
  const tag = text(e.RELEASE_TAG, /^v(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/);
  const repo = text(e.GITHUB_REPOSITORY, /^[a-zA-Z0-9-]{1,39}\/framekit$/);
  const link = id => repo !== unknown && number(id) > 0 ? 'https://github.com/' + repo + '/actions/runs/' + id : unknown;
  const report = {
    schemaVersion: 1, version: tag === unknown ? unknown : tag.slice(1), tag,
    sha: text(e.RELEASE_SHA, /^[a-f0-9]{40}$/),
    scope: enumValue(e.RELEASE_SCOPE, 'artifact-only full'),
    mode: enumValue(e.MODE, 'preflight verify-only repair-draft publish-npm resume-release automatic'),
    stage: enumValue(e.STAGE, 'prepare resolve bind dispatch checks build deploy verify inspect repair complete'),
    outcome: state(e.OUTCOME, 'SUCCESS FAILURE BLOCKED SKIPPED CANCELLED PENDING UNKNOWN REJECTED'),
    failureCode: code(e.FAILURE_CODE),
    draft: state(e.DRAFT, 'VERIFIED MISMATCH MISSING PUBLIC ELIGIBLE BLOCKED'),
    notes: state(e.NOTES, 'VERIFIED MISMATCH'),
    npm: state(e.NPM, 'ABSENT PENDING PUBLISHED BLOCKED'),
    integrity: state(e.INTEGRITY, 'VERIFIED CONFLICT MISSING'),
    provenance: state(e.PROVENANCE, 'VERIFIED CONFLICT MISSING'),
    assets: state(e.ASSETS, 'VERIFIED NOT_REQUIRED CONFLICT MISSING'),
    attempts: number(e.ATTEMPTS), runAttempt: number(e.GITHUB_RUN_ATTEMPT),
    actor: text(e.GITHUB_ACTOR, /^(?!github_pat_|gh[pousr]_)[a-zA-Z0-9-]{1,39}(?:\[bot\])?$/),
    run: link(e.GITHUB_RUN_ID), linkedRun: link(e.LINKED_RUN_ID),
  };
  return { ...report, next: advice(report) };
}

export function renderReport(report) {
  return ['## Release recovery', '', '| Field | Observed |', '|---|---|',
    ...Object.entries(report).filter(([k]) => k !== 'next').map(([k,v]) => '| ' + k + ' | ' + v + ' |'),
    '', report.next, ''].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = makeReport(process.env);
  writeFileSync('release-recovery.json', JSON.stringify(report, null, 2) + '\n');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, renderReport(report));
}
