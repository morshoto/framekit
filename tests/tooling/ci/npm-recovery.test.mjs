import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from 'js-yaml';
import { validateRecoveryInputs } from '../../../.github/release/recovery-inputs.mjs';

const ref = 'refs/heads/main';
const valid = { release_tag:'v0.3.3', expected_sha:'a'.repeat(40) };
const check = (input, branch=ref) => validateRecoveryInputs({ ...valid, ...input }, branch);

test('manual deployment defaults to inspection and rejects unsafe or ambiguous inputs', () => {
  assert.deepEqual(check({}), { ...valid, mode:'preflight', confirm_publish:false, reason:'', caller_run_id:'' });
  for (const mode of ['preflight','verify-only','repair-draft']) {
    assert.equal(check({ mode, reason:'Check draft binding', confirm_publish:'false' }).mode, mode);
    assert.throws(() => check({ mode, reason:'Check draft binding', confirm_publish:'true' }));
  }
  for (const mode of ['publish-npm','resume-release']) {
    for (const confirm_publish of [true,'true']) {
      assert.equal(check({ mode, reason:'Retry timeout', caller_run_id:'782', confirm_publish }).confirm_publish, true);
    }
    for (const confirm_publish of [false,'false','yes','TRUE',1,undefined]) {
      assert.throws(() => check({ mode, reason:'Retry timeout', confirm_publish }));
    }
    assert.throws(() => check({ mode, confirm_publish:true, reason:'   ' }));
  }
  for (const bad of [{mode:'repair-draft'}, {mode:'publish'}, {release_tag:'v01.2.3'}, {release_tag:'v1.2.3-rc.1'},
    {release_tag:'v1.2.3\n'}, {release_tag:'--ref=other'}, {expected_sha:'abc'}, {expected_sha:'A'.repeat(40)},
    {caller_run_id:'-3'}, {reason:'ok\nnew=1'}, {reason:'x'.repeat(201)}, {script:'echo 123'}, {tarball:'evil'}]) {
    assert.throws(() => check(bad));
  }
  for (const branch of ['main','refs/heads/topic','refs/tags/v0.3.3']) assert.throws(() => check({},branch));
});

import { readFileSync } from 'node:fs';
import { delegate, inspect, registryState } from '../../../.github/release/manual-deploy.mjs';

const active = { ...valid, mode:'publish-npm', confirm_publish:true, reason:'Restore deployment' };
const target = { id:32, tag:valid.release_tag, sha:valid.expected_sha, scope:'artifact-only',
  release:{draft:false,assets:[]} };
const run = {id:66, event:'workflow_dispatch', head_branch:'main', path:'.github/workflows/release.yml',
  display_title:'Recovery publish-npm v0.3.3 caller 42 sha ' + valid.expected_sha,status:'completed',conclusion:'success'};
function request(input, states, outputs = {}) {
  const calls = [];
  const result = delegate(input, ref, valid.expected_sha, '42', {
    dispatch(body) { calls.push(body); return {workflow_run_id:66}; },
    read(id) { assert.equal(id,66); return states.shift(); },
    sleep() {}, output(data) { Object.assign(outputs,data); },
  });
  return {calls,result,outputs};
}

test('manual recovery waits for one identified run, with no replay on uncertain dispatch', () => {
  const ok = request(active,[{...run,status:'queued'},run]);
  assert.deepEqual(ok.calls,[{ref:'main',inputs:{...active,caller_run_id:'42'}}]);
  assert.deepEqual(ok.outputs,{linked_run_id:'66',outcome:'success'});
  const resume = {...active,mode:'resume-release'};
  assert.equal(request(resume,[{...run,display_title:'Recovery resume-release v0.3.3 caller 42 sha ' + valid.expected_sha}]).calls.length,1);
  for (const delta of [{id:67},{display_title:'unrelated'},{event:'push'},{head_branch:'other'},
    {path:'.github/workflows/other.yml'},{conclusion:'failure'},{conclusion:'cancelled'},{conclusion:'skipped'}]) {
    const out = {};
    assert.throws(() => request(active,[{...run,...delta}],out), /RECOVERY_/);
    assert.notEqual(out.outcome,'success');
  }
  let sent = 0;
  for (const state of ['unknown','pending']) {
    assert.throws(() => delegate(active,ref,valid.expected_sha,'42',{
      dispatch(){sent++;return state==='unknown' ? {} : {workflow_run_id:66};},
      read(){return {...run,status:'pending'};},sleep(){},output(){},
    }),/RECOVERY_/);
  }
  assert.equal(sent,2);
  for (const mode of ['repair-draft','verify-only','preflight']) {
    assert.throws(() => request({...active,mode,confirm_publish:false},[run]),/RECOVERY_/);
  }
  assert.throws(() => delegate(active,ref,'b'.repeat(40),'42',{}),/RECOVERY_/);
});

test('manual inspection verifies the pinned candidate before permitting a mode', () => {
  const controls = { resolve:() => target, candidate:() => target, registry:()=>'present' };
  for (const mode of ['verify-only','preflight','repair-draft']) {
    const checked = inspect({...valid,mode,reason:'Inspect draft'},ref,controls);
    assert.equal(checked.sha,valid.expected_sha);
    assert.equal(checked.mode,mode);
  }
  assert.throws(() => inspect(active,ref,{...controls,resolve:()=>({...target,sha:'f'.repeat(40)})}),/RECOVERY_/);
  assert.throws(() => inspect({...active,caller_run_id:'13'},ref,controls),/RECOVERY_/);
  const version = {name:'@morshoto/framekit',version:'0.3.3',gitHead:valid.expected_sha,
    dist:{integrity:'sha512-'+'a'.repeat(86)+'==',attestations:{provenance:{predicateType:'https://slsa.dev/provenance/v1'}}}};
  const doc = {name:version.name,versions:{'0.3.3':version},'dist-tags':{latest:'0.3.3'}};
  assert.equal(registryState(target,doc,{}),'published');
  const metadata = { license: 'AGPL-3.0-only', dependencies: { example: '1.2.3' } };
  const published = { ...doc, versions: { '0.3.3': { ...version, ...metadata } } };
  assert.equal(registryState(target,published,metadata),'published');
  assert.throws(() => registryState(target,doc,metadata), { code: 'NPM_CONFLICT', message: /npm.*license/ });
  assert.throws(() => registryState(target,published,{...metadata, dependencies:{}}), /npm.*dependencies/);
  assert.equal(registryState({...target,tag:'v0.3.2'},doc),'absent');
  assert.throws(() => registryState({...target,sha:'f'.repeat(40)},doc),/RECOVERY_CONFLICT/);
  assert.throws(() => registryState(target,{}),/RECOVERY_REGISTRY/);
  assert.throws(() => registryState(target,{...doc,'dist-tags':{latest:'0.3.3-rc.1'},
    versions:{...doc.versions,'0.3.3-rc.1':{...version,version:'0.3.3-rc.1'}}}),/RECOVERY_REGISTRY/);
});

test('manual workflow grants scoped permissions and never implements a second publisher', () => {
  const yaml = readFileSync('.github/workflows/deploy-npm-manual.yml','utf8');
  assert.match(yaml,/workflow_dispatch:/);
  assert.match(yaml,/default: preflight/);
  assert.match(yaml,/default: false/);
  assert.match(yaml,/cancel-in-progress: false/);
  assert.match(yaml,/group: manual-npm-.*inputs.release_tag/);
  assert.deepEqual(Object.entries(load(yaml).jobs).filter(([, job]) => job.permissions?.['id-token']).map(([id]) => id), ['registry-only']);
  assert.equal(yaml.match(/id-token: write/g)?.length, 1);
  assert.doesNotMatch(yaml,/npm publish|NODE_AUTH_TOKEN|NPM_TOKEN|secrets\.|pull_request|push:/);
  assert.equal(yaml.match(/actions: write/g)?.length,1);
  const checkouts = yaml.split('uses: actions/checkout@').slice(1);
  assert.equal(checkouts.length, 6);
  for (const checkout of checkouts) assert.match(checkout.split('\n      - ')[0], /persist-credentials: false/);
  assert.match(yaml,/needs.inspect.outputs.mode == 'repair-draft'[\s\S]*bind-draft.mjs --repair-draft/);
  assert.match(yaml,/needs.inspect.outputs.mode == 'publish-npm'.*needs.inspect.outputs.mode == 'resume-release'/);
  assert.doesNotMatch(yaml,/run:.*\$\{\{.*inputs/);
});

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('CLI correlates an API receipt and redacts uncertain dispatch errors without replay', t => {
  const cwd = mkdtempSync(join(tmpdir(),'manual-workflow-'));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  // An isolated PATH containing only the mock client cannot invoke real gh.
  writeFileSync(join(cwd,'gh'),'#!' + process.execPath + '\n' + `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const post = args.includes('POST');
    const path = post ? 'workflows/release.yml/dispatches' : 'runs/66';
    if (!args.includes('repos/mock/framekit/actions/' + path) || !args.includes('X-GitHub-Api-Version: 2026-03-10')) process.exit(3);
    if (post) {
      fs.appendFileSync('bodies',fs.readFileSync(0,'utf8')+'\\n');
      if (process.env.LOST) { console.error('PRIVATE'); process.exit(1); }
      console.log('{"workflow_run_id":66}');
    } else console.log(process.env.RUN);
  `,{mode:0o755});
  const execute = (env={}) => spawnSync(process.execPath,[join(process.cwd(),'.github/release/manual-deploy.mjs'),'dispatch'],
    {cwd,encoding:'utf8',env:{PATH:cwd,GITHUB_REPOSITORY:'mock/framekit',GITHUB_REF:ref,GITHUB_RUN_ID:'42',
      GITHUB_OUTPUT:'outputs',RUN:JSON.stringify(run),REQUEST:JSON.stringify({...active,expected_sha:''}),EXPECTED_SHA:valid.expected_sha,...env}});
  assert.equal(execute({GITHUB_REF:'refs/heads/other'}).status,1);
  assert.equal(execute().status,0);
  assert.match(readFileSync(join(cwd,'outputs'),'utf8'),/linked_run_id=66\noutcome=pending\noutcome=success/);
  const lost = execute({LOST:'yes'});
  assert.equal(lost.status,1);
  assert.equal(lost.stderr.trim(),'DISPATCH_UNKNOWN');
  const bodies = readFileSync(join(cwd,'bodies'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
  assert.deepEqual(bodies,Array(2).fill({ref:'main',inputs:{...active,caller_run_id:'42'}}));
});

test('preflight diagnoses damaged draft fields without invoking any repair', async () => {
  const { bindDraft } = await import('../../../.github/release/bind-draft.mjs');
  const tag = target.tag;
  for (const [temporary, raw, expected] of [[true,false,'DRAFT_TAG'],[false,true,'DRAFT_NOTES'],[true,true,'DRAFT_TAG_AND_NOTES']]) {
    const draft = {id:73,name:tag,draft:true,prerelease:false,assets:[],target_commitish:target.sha,
      tag_name:temporary ? 'untagged-9cf8399e5b27b2efd8a4' : tag,body:raw ? 'raw' : 'prepared'};
    let writes = 0;
    const state = {};
    const io = {inspectOnly:true,state,list:()=>[draft],read:()=>draft,reachableTag:()=>target.sha,
      prepare:()=> 'prepared',patch:()=>{writes++;}};
    assert.throws(() => bindDraft(tag,target.sha,'0.3.3',io),{code:expected});
    assert.equal(state.notes,raw ? 'mismatch' : 'verified');
    assert.equal(state.draft,temporary ? 'mismatch' : 'verified');
    assert.equal(writes,0);
  }
});

test('accepted dispatch tolerates delayed visibility without repeating the POST', () => {
  let posts=0, reads=0;
  const out={};
  delegate(active,ref,valid.expected_sha,'42',{
    dispatch(){ posts++; return {workflow_run_id:66}; },
    read(){ if (++reads === 1) throw Error('404'); return run; },
    sleep(){}, output(data){ Object.assign(out,data); },
  });
  assert.equal(posts,1);
  assert.deepEqual(out,{linked_run_id:'66',outcome:'success'});
  assert.throws(() => request(active,[{...run, display_title:run.display_title.replace(valid.expected_sha,'b'.repeat(40))}]),/RUN_LINK/);
});

test('lost receipts and caller reruns only link unique exact candidates and stay unresolved', () => {
  for (const attempt of [1,2]) for (const list of [[run],[],[run,{...run,id:67}],
    [{...run,display_title:run.display_title.replace('caller 42','caller 43')}],
    [{...run,display_title:run.display_title.replace(valid.expected_sha,'b'.repeat(40))}]]) {
    let posts=0;
    const out={};
    assert.throws(() => delegate(active,ref,valid.expected_sha,'42',{
      attempt,dispatch(){ posts++; throw Error('lost'); },list:()=>list,
      sleep(){},output(data){ Object.assign(out,data); },
    }),/RECOVERY_UNKNOWN/);
    assert.equal(posts,attempt === 1 ? 1 : 0);
    assert.equal(out.linked_run_id,list[0] === run && list.length === 1 ? '66' : undefined);
    assert.notEqual(out.outcome,'success');
  }
});

test('definite rejection, exhausted reads and child failure stay distinct', () => {
  for (const [expected,io] of [
    ['REJECTED',{dispatch(){throw Error('RECOVERY_REJECTED');}}],
    ['PENDING',{read(){throw Error('404');}}],
    ['DOWNSTREAM',{read:()=>({...run,conclusion:'failure'})}],
  ]) {
    assert.throws(() => delegate(active,ref,valid.expected_sha,'42',{
      dispatch:()=>({workflow_run_id:66}),sleep(){},output(){},...io,
    }),new RegExp('RECOVERY_'+expected));
  }
});

test('both dispatch paths share release authorization before submitting', () => {
  const check = readFileSync('.github/workflows/release-check.yml','utf8');
  assert.match(check,/target.mjs --validate[\s\S]*gh workflow run release.yml/);
  const release = load(readFileSync('.github/workflows/release.yml','utf8'));
  assert.match(release['run-name'],/caller .* sha .*inputs.expected_sha/);
  assert.match(release.on.workflow_dispatch.inputs.mode.description,/deploy-npm-manual/);
});
