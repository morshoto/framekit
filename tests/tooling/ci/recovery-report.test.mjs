import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeReport, renderReport } from '../../../.github/release/recovery-report.mjs';

const base = { GITHUB_REPOSITORY: 'morshoto/framekit', GITHUB_ACTOR: 'maintainer', GITHUB_RUN_ID: '456', GITHUB_RUN_ATTEMPT: '2',
  RELEASE_TAG: 'v0.3.3', RELEASE_SCOPE: 'artifact-only', RELEASE_SHA: 'a'.repeat(40), MODE: 'preflight', OUTCOME: 'success' };

test('early failures retain unknowns, draft and publication evidence stay independent', () => {
  const early = makeReport({ OUTCOME: 'failure', STAGE: 'prepare' });
  assert.equal(early.schemaVersion, 1);
  for (const key of ['version','tag','sha','draft','notes','npm','assets','integrity','provenance','attempts']) assert.equal(early[key], 'NOT_CHECKED');
  const report = makeReport({ ...base, OUTCOME: 'failure', FAILURE_CODE: 'DRAFT_NOTES', NOTES: 'mismatch', DRAFT: 'verified', ATTEMPTS: '0' });
  assert.equal(report.version, '0.3.3');
  assert.equal(report.attempts, 0);
  assert.equal(report.draft, 'VERIFIED');
  assert.equal(report.notes, 'MISMATCH');
  assert.match(report.next, /repair-draft/);
  assert.equal(report.npm, 'NOT_CHECKED');
});

test('blocked conflicts, ambiguous writes and downstream failures never recommend another publish', () => {
  for (const extra of [{ INTEGRITY: 'CONFLICT' }, { PROVENANCE: 'CONFLICT' }, { FAILURE_CODE: 'DRAFT_AMBIGUOUS_WRITE' }, { NPM: 'PENDING' }]) {
    const r = makeReport({ ...base, ...extra, OUTCOME: 'blocked' });
    assert.match(r.next, /Stop|Escalate/);
    assert.doesNotMatch(r.next, /publish-npm|resume-release/);
  }
  const r = makeReport({ ...base, MODE: 'publish-npm', STAGE: 'dispatch', OUTCOME: 'failure', LINKED_RUN_ID: '5678' });
  assert.equal(r.outcome, 'FAILURE');
  assert.match(renderReport(r), /actions\/runs\/5678/);
  assert.match(r.next, /dispatch|downstream/);
  assert.doesNotMatch(makeReport({ ...base, MODE: 'publish-npm', STAGE: 'dispatch' }).next, /publication verified/i);
});

test('untrusted text, tokens, headers, paths and Markdown never reach either output', () => {
  for (const attack of ['Bearer secret', 'ghp_' + '1234567890', '/tmp/private/x', '::error::injected', 'abc\n## h', 'x|y', 'https://evil.invalid', JSON.stringify({ Authorization: '[redacted]' })]) {
    const report=makeReport(Object.fromEntries([...Object.keys(base),'FAILURE_CODE','ATTEMPTS','DRAFT','LINKED_RUN_ID','NOTES','STAGE','NPM','INTEGRITY','ASSETS','PROVENANCE','REASON'].map(k=>[k,attack])));
    assert.ok(!JSON.stringify(report).includes(attack));
    assert.ok(!renderReport(report).includes(attack));
  }
});

test('both languages document safe invocation of the five manual recovery modes', () => {
  const doc=readFileSync('docs/release.md','utf8');
  for(const mode of ['preflight','verify-only','repair-draft','publish-npm','resume-release']){
    const lines=doc.split('\n').filter(line=>line.startsWith('gh workflow run deploy-npm-manual.yml ')&&line.includes('mode='+mode+' '));
    assert.equal(lines.length,1);
    assert.match(lines[0],/--ref main .*release_tag="\$tag".*expected_sha="\$sha"/);
    assert.equal(lines[0].includes('confirm_publish=true'),['publish-npm','resume-release'].includes(mode));
    assert.equal(lines[0].includes('reason="\$reason"'),!['preflight','verify-only'].includes(mode));
  }
  assert.match(doc,/復旧/);
});

test('the reporter writes redacted files without printing caller data even when dispatch fails', async t => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const cwd=mkdtempSync(join(tmpdir(),'offline-recovery-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const run=spawnSync(process.execPath,[resolve('.github/release/recovery-report.mjs')],{
    cwd, encoding:'utf8', env:{...base,GITHUB_STEP_SUMMARY:join(cwd,'summary.md'),STAGE:'dispatch',OUTCOME:'failure',FAILURE_CODE:'DISPATCH_FAILED',
      LINKED_RUN_ID:'98',REASON:JSON.stringify({ Authorization: '[redacted]' }),GH_TOKEN:'[redacted]',GITHUB_ACTOR:'unsafe\n::error::secret'},
  });
  assert.equal(run.status,0);
  const json=readFileSync(join(cwd,'release-recovery.json'),'utf8');
  const md=readFileSync(join(cwd,'summary.md'),'utf8');
  assert.equal(JSON.parse(json).failureCode,'DISPATCH_FAILED');
  assert.equal(md,renderReport(JSON.parse(json)));
  assert.doesNotMatch(json+md+run.stdout+run.stderr,/redacted|secret|Authorization|::error|unsafe/);
});

test('each documented command passes the intended values to a mock dispatcher', async () => {
  const { validateRecoveryInputs } = await import('../../../.github/release/recovery-inputs.mjs');
  const commands=readFileSync('docs/release.md','utf8').split('\n').filter(line=>line.startsWith('gh workflow run deploy-npm-manual.yml '));
  assert.equal(commands.length,5);
  for (const line of commands) {
    // Parse only the allowlisted CLI grammar. Never execute documentation text.
    const argv=line.split(' ');
    assert.deepEqual(argv.slice(0,6),['gh','workflow','run','deploy-npm-manual.yml','--ref','main']);
    const vars={'"$tag"':base.RELEASE_TAG,'"$sha"':base.RELEASE_SHA,'"$reason"':'incident 5'};
    const fields={};
    for(let i=6;i<argv.length;i+=2){
      assert.ok(['-F','-f'].includes(argv[i]));
      const [key,value]=argv[i+1].split('=');
      assert.ok(['mode','release_tag','expected_sha','confirm_publish','reason'].includes(key));
      assert.ok(!Object.hasOwn(fields,key));
      fields[key]=vars[value]??value;
    }
    assert.equal(fields.expected_sha,base.RELEASE_SHA);
    assert.equal(fields.release_tag,base.RELEASE_TAG);
    assert.equal(fields.confirm_publish,String(['publish-npm','resume-release'].includes(fields.mode)));
    const request = validateRecoveryInputs(fields, 'refs/heads/main');
    assert.equal(request.mode, fields.mode);
    assert.equal(request.expected_sha, base.RELEASE_SHA);
    assert.equal(request.confirm_publish, fields.confirm_publish === 'true');
  }
});

test('all three reporting paths consume verified outputs with read-only permissions', async () => {
  const { load } = await import('js-yaml');
  for (const name of ['release-check', 'release', 'deploy-npm-manual']) {
    const workflow = load(readFileSync('.github/workflows/' + name + '.yml', 'utf8'));
    const job = workflow.jobs['recovery-report'];
    assert.match(job.if, /^always\(\)/);
    assert.deepEqual(job.permissions, { contents: 'read' });
    assert.equal(job.steps[0].with['persist-credentials'], false);
    const report = job.steps.find(step => step.run === 'node .github/release/recovery-report.mjs');
    for (const key of ['DRAFT','NOTES','RELEASE_SCOPE','RELEASE_SHA','LINKED_RUN_ID','MODE','OUTCOME']) {
      assert.ok(report.env[key], name + ': ' + key);
    }
    for (const value of Object.values(report.env)) {
      assert.doesNotMatch(value, /secrets\.|inputs\.reason/);
      for (const [, upstream, output] of value.matchAll(/needs\.([a-z-]+)\.outputs\.([a-z_]+)/g)) {
        assert.ok(job.needs.includes(upstream));
        assert.ok(workflow.jobs[upstream].outputs[output], name + ': ' + upstream + '.' + output);
      }
    }
  }
});

test('operator guidance separates missing packages from dispatch uncertainty', () => {
  for (const [code,outcome,action] of [
    ['NPM_ABSENT','blocked',/absence/i],['DISPATCH_UNKNOWN','unknown',/escalate/i],
    ['DISPATCH_REJECTED','rejected',/permissions/i],['DISPATCH_PENDING','pending',/wait/i],
    ['DEPLOY_FAILED','failure',/failed downstream/i],
  ]) {
    const r=makeReport({...base,STAGE:code === 'NPM_ABSENT' ? 'inspect':'dispatch',OUTCOME:outcome,FAILURE_CODE:code});
    assert.equal(r.failureCode,code);
    assert.equal(r.outcome,outcome.toUpperCase());
    assert.match(r.next,action);
  }
});
