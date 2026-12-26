import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { destinationTimelineDigest, validateDestinationFcpxml } from '@framekit/final-cut/fcpxml';
import { firstLight, reference } from '../../../scripts/benchmarks/first-light-destination.ts';
import { compareFirstLightXml } from '../../../scripts/benchmarks/first-light.ts';
import { SingleUseDelivery } from '../../../adapters/final-cut/typescript/src/single-use-delivery.ts';
import { digest } from '../../../adapters/final-cut/typescript/src/delivery-journal.ts';
import { diagnoseRecovery } from '../../../apps/mcp-server/src/tools/recovery-diagnostics.ts';
import { decideFirstLight, firstLightScope } from './decision.mjs';

function history(root) {
  const fingerprint = name => digest(readFileSync(join(root, name)));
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
    builds: [binding.mcpBuild, binding.extensionBuild, binding.editorBuild].join('-'),
    focus: binding.focusChanges.join(), readback: binding.readbackScope.join(), epoch: binding.enforcementEpoch,
  };
}

// Test-only application boundary. A saved job short-circuits every capability and sender probe.
export function session(root, request, environment) {
  const trace = ['status'];
  const file = name => join(root, name);
  if (existsSync(file('approval'))) {
    const { binding, attemptId } = JSON.parse(readFileSync(file('approval'), 'utf8'));
    if (binding.jobId !== request.job) throw Error('DELIVERY_JOB_MISMATCH');
    const passive = new SingleUseDelivery(root, { readbackAuthority: () => ({ eligible: false }) });
    const attempt = passive.status(binding, attemptId);
    trace.push('history');
    return { trace, attempt, diagnostics: diagnoseRecovery({
      ...history(root), attempt, attemptId, jobId: binding.jobId, operationId: binding.operationId, owner: 'previous-process',
    }) };
  }

  trace.push('history');
  const records = history(root);
  trace.push('capabilities');
  const { builds, observe, evidence, tick, receiver, consent } = environment;
  const timeline = firstLight();
  const initial = observe();
  const { manifest, manifestSha256, xml } = reference(initial);
  const build = [builds.mcpBuild, builds.extensionBuild, builds.editorBuild].join('-') === firstLightScope.builds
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
  writeFileSync(stage, xml, { flag: 'wx' });
  const { attemptId } = request;
  const binding = {
    jobId: request.job, operationId: request.operation, generation: 1,
    searchFingerprint: records.search?.fingerprint, publishFingerprint: records.publish?.fingerprint,
    ...builds, enforcementEpoch: environment.epoch,
    xmlDigest: manifest.xmlSha256, manifestDigest: manifestSha256,
    mediaDigests: manifest.media.map(media => media.sha256), destinationUrl: manifest.destinationUrl,
    parentIdentity: manifest.parentIdentity, event: manifest.event.name, project: manifest.project.name,
    focusChanges: ['fixture-console'], readbackScope: ['fixture-baseline'], expiresAt: consent?.expiresAt,
  };
  const scope = scoped(binding);
  const eligibility = decideFirstLight(scope, evidence, tick());
  const diagnostics = attempt => diagnoseRecovery({
    ...records, scope, eligibility, now: tick(), build,
    console: 'unlocked', local: { retrieve: digest(readFileSync(stage)) === binding.xmlDigest ? 'ready' : 'blocked',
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
    const latest = history(root);
    const snapshot = observe();
    const current = { ...binding, ...builds, searchFingerprint: latest.search?.fingerprint,
      publishFingerprint: latest.publish?.fingerprint, destinationUrl: snapshot.destinationUrl,
      parentIdentity: snapshot.parentIdentity, mediaDigests: snapshot.media.map(m => m.sha256) };
    return { binding: current, eligible: decideFirstLight(scoped(current), evidence, tick()).eligibility === 'simulation-only' };
  };
  receiver.activate(() => authority().eligible);
  const sender = () => new SingleUseDelivery(root, {
    async preflight() {
      const bytes = readFileSync(stage);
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
  writeFileSync(file('approval'), JSON.stringify({ binding, attemptId }), { flag: 'wx' });
  delivery.prepare(binding, attemptId);
  delivery.approve(binding, attemptId);
  return { trace, diagnostics, delivery, sender, binding, attemptId };
}
