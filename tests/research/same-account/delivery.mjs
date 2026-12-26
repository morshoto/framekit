import { lstatSync } from 'node:fs';
import { offlineJob, readRegular, buildKey, verificationOnly } from '../../../adapters/final-cut/typescript/src/offline-delivery.ts';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { firstLight, reference } from '../../../scripts/benchmarks/first-light-destination.ts';
import { compareFirstLightXml } from '../../../scripts/benchmarks/first-light.ts';
import { SingleUseDelivery } from '../../../adapters/final-cut/typescript/src/single-use-delivery.ts';
import { digest } from '../../../adapters/final-cut/typescript/src/delivery-journal.ts';
import { diagnoseRecovery, passiveDeliveryReport } from '../../../apps/mcp-server/src/tools/recovery-diagnostics.ts';
import { decideFirstLight, firstLightScope } from './decision.mjs';

function history(root) {
  const existsSync = path => !!lstatSync(path, { throwIfNoEntry: false });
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

// Test-only application boundary. A saved job short-circuits every capability and sender probe.
export function session(root, request, environment) {
  const trace = ['status'];
  const job = offlineJob(root, request.job);
  const attempt = job.inspect(request);
  if (attempt) {
    trace.push('history');
    let records = {};
    let reason;
    try { records = history(root); } catch { reason = 'history-unavailable'; }
    if (attempt.reason === 'incomplete-history') {
      return { trace, ...attempt, diagnostics: diagnoseRecovery(records) };
    }
    return { trace, reason, ...passiveDeliveryReport(attempt, records) };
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
  const review = job.prepare(request, timeline, { xml, manifest, manifestSha256 }, initial);
  const validate = (bytes, snapshot, controlled) => {
    const result = review.validate(bytes, snapshot, controlled);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!compareFirstLightXml(text, initial.media[0].url).projectNameMatchesExactly) throw Error('PROJECT_NAME');
    return result;
  };
  validate(review.artifact(), initial, false);
  const { attemptId } = request;
  const binding = {
    ...review.fields, generation: 1,
    searchFingerprint: records.search?.fingerprint, publishFingerprint: records.publish?.fingerprint,
    mcpBuild: builds?.mcpBuild, extensionBuild: builds?.extensionBuild, editorBuild: builds?.editorBuild,
    enforcementEpoch: environment.epoch,
    focusChanges: ['fixture-console'], readbackScope: ['fixture-baseline'], expiresAt: consent?.expiresAt,
  };
  const scope = scoped(binding);
  const eligibility = decideFirstLight(scope, evidence, tick());
  const diagnostics = attempt => diagnoseRecovery({
    ...records, scope, eligibility, now: tick(), build,
    console: 'unlocked', local: { retrieve: review.retrievable() ? 'ready' : 'blocked',
      xmlGeneration: 'ready' }, // proven by compilation and independent comparison above
    ...attempt && { attempt, attemptId, operationId: binding.operationId, jobId: binding.jobId, owner: 'current' },
  });
  if (eligibility.eligibility !== 'simulation-only' || request.simulate !== true) return { trace, diagnostics: diagnostics() };
  const approved = { scope, operation: binding.operationId, attemptId, expiresAt: binding.expiresAt };
  if (!isDeepStrictEqual(consent, approved)) {
    return { trace, diagnostics: diagnostics(), reason: 'approval-mismatch' };
  }
  trace.push('approval');
  const authority = () => {
    review.checkApproval(binding);
    const latest = history(root);
    const snapshot = observe();
    const current = { ...binding, mcpBuild: environment.builds?.mcpBuild, editorBuild: environment.builds?.editorBuild,
      extensionBuild: environment.builds?.extensionBuild, enforcementEpoch: environment.epoch, searchFingerprint: latest.search?.fingerprint,
      publishFingerprint: latest.publish?.fingerprint, destinationUrl: snapshot.destinationUrl,
      parentIdentity: snapshot.parentIdentity, mediaDigests: snapshot.media.map(m => m.sha256) };
    return { binding: current, eligible: decideFirstLight(scoped(current), environment.evidence, tick()).eligibility === 'simulation-only' };
  };
  receiver.activate(() => authority().eligible);
  const ports = {
    async preflight() {
      const bytes = review.artifact();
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
  };
  const sender = () => new SingleUseDelivery(root, ports);
  const delivery = sender();
  if (!Number.isSafeInteger(binding.expiresAt) || binding.expiresAt <= Date.now()) throw Error('DELIVERY_APPROVAL_EXPIRED');
  delivery.prepare(binding, attemptId);
  review.saveApproval(binding);
  delivery.approve(binding, attemptId);
  return { trace, diagnostics, delivery, sender, binding, attemptId, verify: verificationOnly(root, ports) };
}
