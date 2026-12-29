import { authorizeDispatch } from './target.mjs';
import { verifyAncestry } from './ancestry.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { validateRecoveryInputs } from './recovery-inputs.mjs';
import { assertDistributionMetadata, inspectCandidate } from './scope.mjs';

function requireState(value, code) {
  if (!value) throw new Error('RECOVERY_' + code);
}

export function inspect(input, ref, io) {
  const { release_tag, mode, expected_sha, caller_run_id } = validateRecoveryInputs(input, ref);
  requireState(!caller_run_id, 'INVALID_CALLER');
  // A draft in need of repair can still have a temporary GitHub tag_name.
  // Its immutable Git tag, commit and manifests must pass independently.
  const repair = mode === 'repair-draft';
  const { id, tag, sha, scope, release } = (repair ? io.candidate : io.resolve)(release_tag, expected_sha);
  requireState(tag === release_tag && /^[a-f0-9]{40}$/.test(sha)
    && (!expected_sha || sha === expected_sha), 'TARGET');
  if (repair) return { tag, sha, scope, mode };
  const result = { id, tag, sha, scope, mode, draft:release.draft ? 'verified' : 'public' };
  if (scope === 'artifact-only') Object.assign(result,{notes:'verified',assets:'verified'});
  return result;
}

// Read metadata only. A matching record cannot certify the actual tarball
// or its signatures. Those checks belong to the original Release workflow.
export function registryState({tag,sha}, packument, original) {
  const name = '@morshoto/framekit';
  const version = tag.slice(1);
  const latest = packument?.['dist-tags']?.latest;
  requireState(packument?.name === name && typeof latest === 'string'
    && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(latest)
    && packument.versions?.[latest]?.name === name && packument.versions[latest].version === latest, 'REGISTRY');
  if (!Object.hasOwn(packument.versions,version)) return 'absent';
  const found = packument.versions[version];
  requireState(found?.name === name && found.version === version && found.gitHead === sha
    && /^sha512-[A-Za-z0-9+/]{86}==$/.test(found.dist?.integrity)
    && found.dist?.attestations?.provenance?.predicateType === 'https://slsa.dev/provenance/v1', 'CONFLICT');
  assertDistributionMetadata(found, original, sha);
  return 'published';
}

export function delegate(input, ref, sha, caller, io) {
  const request = validateRecoveryInputs(input, ref);
  requireState(request.confirm_publish && !request.caller_run_id && caller && sha
    && (!request.expected_sha || request.expected_sha === sha), 'INVALID_LINK');
  const inputs = validateRecoveryInputs({ ...request, expected_sha:sha, caller_run_id:caller },ref);
  requireState(authorizeDispatch(inputs,ref), 'INVALID_LINK');
  const title = 'Recovery ' + inputs.mode + ' ' + inputs.release_tag + ' caller ' + caller + ' sha ' + sha;
  const matches = run => run?.event === 'workflow_dispatch' && run.head_branch === 'main'
    && run.path === '.github/workflows/release.yml' && run.display_title === title
    && Number.isSafeInteger(run.id) && run.id > 0;
  let id;
  // A rerun shares its caller ID and cannot prove the first POST was lost.
  if ((io.attempt ?? 1) === 1) {
    try { id = io.dispatch({ref:'main',inputs})?.workflow_run_id; }
    catch (error) {
      if (error.message === 'RECOVERY_REJECTED') throw error;
    }
  }
  if (!Number.isSafeInteger(id) || id <= 0) {
    // A title match is diagnostic only. Never promote it to a receipt.
    for (let i = 0; i < 4; i++) {
      if (i) io.sleep(5000);
      let candidates;
      try { candidates = io.list().filter(matches); }
      catch { break; }
      if (!candidates.length) continue;
      if (candidates.length === 1) io.output({linked_run_id:String(candidates[0].id)});
      break;
    }
    throw new Error('RECOVERY_UNKNOWN');
  }
  io.output({linked_run_id:String(id),outcome:'pending'});
  let errors = 0;
  for (let i = 0; i < 240; i++) {
    if (i) io.sleep(15000);
    let run;
    try { run = io.read(id); }
    catch {
      if (++errors >= 4) break;
      continue;
    }
    errors = 0;
    requireState(matches(run) && run.id === id, 'RUN_LINK');
    if (run.status !== 'completed') continue;
    requireState(run.conclusion === 'success', 'DOWNSTREAM');
    io.output({outcome:'success'});
    return;
  }
  throw new Error('RECOVERY_PENDING');
}

function candidate(tag) {
  const git = (...args) => execFileSync('git', args, { encoding:'utf8',stdio:'pipe' }).trim();
  const sha = git('rev-parse','--verify','refs/tags/' + tag + '^{commit}');
  verifyAncestry(tag, sha);
  return { tag, sha, scope:inspectCandidate(tag,sha) };
}

function output(values) {
  appendFileSync(process.env.GITHUB_OUTPUT,Object.entries(values).map(([key,value]) => key + '=' + value + '\n').join(''));
}

function actions(path, body) {
  const args = ['api','-H','X-GitHub-Api-Version: 2026-03-10','repos/' + process.env.GITHUB_REPOSITORY + '/actions/' + path];
  if (body) args.push('--method','POST','--input','-');
  try {
    return JSON.parse(execFileSync('gh',args,{ encoding:'utf8',stdio:'pipe',timeout:30000,input:JSON.stringify(body) }));
  } catch (error) {
    if (body && /\(HTTP (400|401|403|404|422)\)/.test(error.stderr ?? '')) throw new Error('RECOVERY_REJECTED');
    throw new Error('RECOVERY_UNKNOWN');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stage = process.argv[2];
  const { REQUEST, GITHUB_REF, EXPECTED_SHA, GITHUB_RUN_ID } = process.env;
  let failure = 'INPUT_BLOCKED';
  try {
    const input = JSON.parse(REQUEST);
    validateRecoveryInputs(input,GITHUB_REF);
    if (stage === 'inspect') {
      failure = 'TARGET_FAILED';
      const { resolveRelease } = await import('./target.mjs');
      let target;
      try {
        target = inspect(input,GITHUB_REF,{resolve:resolveRelease,candidate});
      } catch (error) {
        // Diagnostics cannot turn a failed target check into authorization.
        const checked = validateRecoveryInputs(input,GITHUB_REF);
        if (checked.mode !== 'preflight') throw error;
        const { tag, sha, scope } = candidate(checked.release_tag);
        if (checked.expected_sha && checked.expected_sha !== sha) throw error;
        output({tag,sha,scope,mode:checked.mode});
        const { inspectDraft } = await import('./bind-draft.mjs');
        const state = {};
        try { inspectDraft(tag,sha,state); }
        catch (diagnostic) {
          if (['DRAFT_TAG','DRAFT_NOTES','DRAFT_TAG_AND_NOTES','DRAFT_MISSING','DRAFT_TARGET','DRAFT_CONFLICT'].includes(diagnostic.code)) {
            failure = diagnostic.code;
            output(state);
          }
        }
        throw error;
      }
      output(target);
      if (['preflight','verify-only'].includes(target.mode)) {
        failure = 'NPM_UNAVAILABLE';
        const { jsonRequest } = await import('./publication.mjs');
        const record = await jsonRequest('https://registry.npmjs.org/@morshoto%2Fframekit');
        const original = JSON.parse(execFileSync('git', ['show', target.sha + ':package.json'], { encoding: 'utf8' }));
        const npm = registryState(target,record,original);
        output({npm});
        if (target.mode === 'verify-only' && npm !== 'published') throw new Error('RECOVERY_ABSENT');
      }
    } else if (stage === 'dispatch') {
      failure = 'INPUT_BLOCKED';
      delegate(input,GITHUB_REF,EXPECTED_SHA,GITHUB_RUN_ID,{
        attempt:Number(process.env.GITHUB_RUN_ATTEMPT ?? 1),
        list: () => actions('workflows/release.yml/runs?event=workflow_dispatch&branch=main&per_page=100').workflow_runs,
        dispatch: body => actions('workflows/release.yml/dispatches',body),
        read: id => actions('runs/' + id),
        sleep: ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms),
        output,
      });
    } else throw new Error('RECOVERY_INVALID_STAGE');
  } catch (error) {
    if (error.code === 'NPM_CONFLICT') {
      failure = 'NPM_CONFLICT';
      console.error(error.message);
    }
    const code = new Map([['RECOVERY_ABSENT','NPM_ABSENT'],['RECOVERY_CONFLICT','NPM_CONFLICT'],
      ['RECOVERY_PENDING','DISPATCH_PENDING'],['RECOVERY_UNKNOWN','DISPATCH_UNKNOWN'],
      ['RECOVERY_RUN_LINK','DISPATCH_UNKNOWN'],['RECOVERY_REJECTED','DISPATCH_REJECTED'],
      ['RECOVERY_DOWNSTREAM','DEPLOY_FAILED']]).get(error.message) ?? failure;
    output({failure_code:code,...(stage === 'dispatch' ? {outcome:({
      DEPLOY_FAILED:'failure',DISPATCH_PENDING:'pending',DISPATCH_REJECTED:'rejected',DISPATCH_UNKNOWN:'unknown',
    })[code] ?? 'blocked'} : {})});
    console.error(code);
    process.exitCode = 1;
  }
}
