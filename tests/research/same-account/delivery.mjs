import { lstatSync, readdirSync } from 'node:fs';
import { publish, readRegular } from './staged.mjs';

const existsSync = path => !!lstatSync(path, { throwIfNoEntry: false });
function buildKey(builds) {
  const tuple = [builds?.mcpBuild, builds?.extensionBuild, builds?.editorBuild];
  return tuple.every(value => typeof value === 'string' && value.trim()) ? JSON.stringify(tuple) : '';
}
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { destinationTimelineDigest, validateDestinationFcpxml } from '@framekit/final-cut/fcpxml';
import { firstLight, reference } from '../../../scripts/benchmarks/first-light-destination.ts';
import { compareFirstLightXml } from '../../../scripts/benchmarks/first-light.ts';
import { SingleUseDelivery } from '../../../adapters/final-cut/typescript/src/single-use-delivery.ts';
import { DeliveryJournal, digest } from '../../../adapters/final-cut/typescript/src/delivery-journal.ts';
import { diagnoseRecovery } from '../../../apps/mcp-server/src/tools/recovery-diagnostics.ts';
import { decideFirstLight, firstLightScope } from './decision.mjs';

function history(root) {
  const fingerprint = name => digest(readRegular(join(root, name)));
  return {
    search: existsSync(join(root, 'search')) ? { fingerprint: fingerprint('search'), observation: 'unknown' } : undefined,
    publish: existsSync(join(root, 'publish')) ? { fingerprint: fingerprint('publish'), job: 'ambiguous' } : undefined,
  };
}

function scoped(binding) {
  return {
    searchV2Fingerprint: binding.searchFingerprint, publishV3Fingerprint: binding.publishFingerprint,
    job: binding.jobId, xmlDigest: binding.xmlDigest, manifestDigest: binding.manifestDigest,
    destination: binding.destinationUrl, parent: binding.parentIdentity, event: binding.event, project: binding.project,
    builds: buildKey(binding),
    focus: binding.focusChanges.join(), readback: binding.readbackScope.join(), epoch: binding.enforcementEpoch,
  };
}

function passiveHistory(root) {
  try { return { records: history(root) }; }
  catch { return { records: {}, reason: 'history-unavailable' }; }
}

// Test-only application boundary. A saved job short-circuits every capability and sender probe.
export function session(root, request, environment) {
  if (!isAbsolute(root) || root.split('/').some(part => part === '.' || part === '..')) throw Error('DELIVERY_STORE_INVALID');
  root = root.replace(/\/+$/, '') || '/';
  if (!lstatSync(root).isDirectory()) throw Error("DELIVERY_STORE_INVALID");
  const trace = ['status'];
  const file = name => join(root, name);
  if (!existsSync(file('approval')) && readdirSync(root).some(name => /^[a-f0-9]{64}\./.test(name))
      && !existsSync(file('approval'))) {
    trace.push('history');
    // A chain alone can describe a checkpoint, never recover consent or authorize a sender.
    let checkpoint;
    try {
      const first = JSON.parse(readRegular(file(digest(request.job) + '.1')).toString());
      if (/^[a-f0-9]{64}$/.test(first.identity)) {
        checkpoint = new DeliveryJournal(root, request.job, first.identity).read().phase;
      }
    } catch { /* Corrupt or unrelated chains remain inspect-only. */ }
    return { trace, checkpoint, reason: 'incomplete-history', diagnostics: diagnoseRecovery(passiveHistory(root).records) };
  }
  if (existsSync(file('approval'))) {
    const { binding, attemptId } = JSON.parse(readRegular(file('approval')).toString());
    if (binding.jobId !== request.job || [
      [request.operation, binding.operationId], [request.attemptId, attemptId], [request.destination, binding.destinationUrl],
      [request.event, binding.event], [request.project, binding.project],
    ].some(([given, saved]) => given !== undefined && given !== saved)) throw Error('DELIVERY_JOB_MISMATCH');
    const passive = new SingleUseDelivery(root, { readbackAuthority: () => ({ eligible: false }) });
    const attempt = passive.status(binding, attemptId);
    trace.push('history');
    const { records, reason } = passiveHistory(root);
    return { trace, attempt, reason, diagnostics: diagnoseRecovery({
      ...records, attempt, attemptId, jobId: binding.jobId, operationId: binding.operationId, owner: 'previous-process',
    }) };
  }

  trace.push('history');
  const records = history(root);
  trace.push('capabilities');
  const { builds, observe, evidence, tick, receiver, consent } = environment;
  const timeline = firstLight();
  const initial = observe();
  const { manifest, manifestSha256, xml } = reference(initial);
  const build = buildKey(builds) === firstLightScope.builds
    ? 'aligned' : 'mismatch';
  if (request.destination !== manifest.destinationUrl || request.event !== manifest.event.name ||
      request.project !== manifest.project.name) {
    return { trace, reason: 'request-mismatch', diagnostics: diagnoseRecovery({ ...records, build, console: 'unlocked' }) };
  }
  const stage = file('review.fcpxml');
  const validate = (bytes, snapshot, controlled) => {
    const result = validateDestinationFcpxml({
      bytes, manifest, approvedManifestSha256: manifestSha256,
      current: { ...snapshot, revision: timeline.revision, timelineDigest: destinationTimelineDigest(timeline),
        controlThroughCreation: controlled },
    });
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!compareFirstLightXml(text, initial.media[0].url).projectNameMatchesExactly) throw Error('PROJECT_NAME');
    return result.status === 'validated';
  };
  validate(Buffer.from(xml), initial, false);
  const preparation = JSON.stringify([request.job, request.operation, request.attemptId, manifestSha256]);
  publish(file('preparation'), preparation);
  validate(publish(stage, xml), initial, false);
  const { attemptId } = request;
  const binding = {
    jobId: request.job, operationId: request.operation, generation: 1,
    searchFingerprint: records.search?.fingerprint, publishFingerprint: records.publish?.fingerprint,
    mcpBuild: builds?.mcpBuild, extensionBuild: builds?.extensionBuild, editorBuild: builds?.editorBuild,
    enforcementEpoch: environment.epoch,
    xmlDigest: manifest.xmlSha256, manifestDigest: manifestSha256,
    mediaDigests: manifest.media.map(media => media.sha256), destinationUrl: manifest.destinationUrl,
    parentIdentity: manifest.parentIdentity, event: manifest.event.name, project: manifest.project.name,
    focusChanges: ['fixture-console'], readbackScope: ['fixture-baseline'], expiresAt: consent?.expiresAt,
  };
  const scope = scoped(binding);
  const eligibility = decideFirstLight(scope, evidence, tick());
  const diagnostics = attempt => diagnoseRecovery({
    ...records, scope, eligibility, now: tick(), build,
    console: 'unlocked', local: { retrieve: digest(readRegular(stage)) === binding.xmlDigest ? 'ready' : 'blocked',
      xmlGeneration: 'ready' }, // proven by compilation and independent comparison above
    ...attempt && { attempt, attemptId, operationId: binding.operationId, jobId: binding.jobId, owner: 'current' },
  });
  if (eligibility.eligibility !== 'simulation-only' || request.simulate !== true) return { trace, diagnostics: diagnostics() };
  const approved = { scope, operation: binding.operationId, attemptId, expiresAt: binding.expiresAt };
  if (!isDeepStrictEqual(consent, approved)) {
    return { trace, diagnostics: diagnostics(), reason: 'approval-mismatch' };
  }
  trace.push('approval');
  const approval = JSON.stringify({ binding, attemptId });
  const authority = () => {
    if (!readRegular(stage).equals(Buffer.from(xml)) || !readRegular(file('approval')).equals(Buffer.from(approval)) ||
        !readRegular(file('preparation')).equals(Buffer.from(preparation))) throw Error('DELIVERY_RECORD_CONFLICT');
    const latest = history(root);
    const snapshot = observe();
    const current = { ...binding, mcpBuild: environment.builds?.mcpBuild, editorBuild: environment.builds?.editorBuild,
      extensionBuild: environment.builds?.extensionBuild, enforcementEpoch: environment.epoch, searchFingerprint: latest.search?.fingerprint,
      publishFingerprint: latest.publish?.fingerprint, destinationUrl: snapshot.destinationUrl,
      parentIdentity: snapshot.parentIdentity, mediaDigests: snapshot.media.map(m => m.sha256) };
    return { binding: current, eligible: decideFirstLight(scoped(current), environment.evidence, tick()).eligibility === 'simulation-only' };
  };
  receiver.activate(() => authority().eligible);
  const sender = () => new SingleUseDelivery(root, {
    async preflight() {
      const bytes = readRegular(stage);
      validate(bytes, observe(), receiver.controlled());
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    },
    validate(text) {
      return { ...authority(), controlledThroughCreation: validate(Buffer.from(text), observe(), receiver.controlled()) };
    },
    async open(text) { return receiver.open(text, attemptId); },
    readbackAuthority: authority,
    async observe() {
      const observed = receiver.read();
      return { binding: { ...authority().binding, xmlDigest: digest(observed.text), destinationUrl: observed.destination },
        attemptId: observed.attemptId, independentlyVerified: observed.clean && receiver.controlled() &&
          validate(Buffer.from(observed.text), observe(), true) };
    },
  });
  const delivery = sender();
  if (!Number.isSafeInteger(binding.expiresAt) || binding.expiresAt <= Date.now()) throw Error('DELIVERY_APPROVAL_EXPIRED');
  delivery.prepare(binding, attemptId);
  publish(file('approval'), approval);
  delivery.approve(binding, attemptId);
  return { trace, diagnostics, delivery, sender, binding, attemptId };
}
