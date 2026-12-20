import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { headlessProbeEnvironment } from './corpus.mjs';

export const hash = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');
export const time = (value, timescale = 1) => ({ value: String(value), timescale: String(timescale) });

/** Programmatic fixture confirmation only. The supplied observations are test
 * data, not a claim that a recognizer or a listener verified these words. */
export async function installedFixture({ cli, directory, video, music, duration, words, vadSegments, existingGainDb, font, sourceTimebase=time(1,1000) }, run) {
  await mkdir(directory);
  const analyzer = join(directory, 'fixture-speech.mjs');
  await writeFile(analyzer, `#!/usr/bin/env node
let body = '';
for await (const chunk of process.stdin) body += chunk;
const {media, revision, range = {start: 0, end: media.duration}} = JSON.parse(body);
process.stdout.write(JSON.stringify({
  schemaVersion: 1, mediaId: media.mediaId, sourceIdentity: media, revision, requestedRange: range, observedRange: range,
  provider: { id: 'command.speech', provider: 'command', version: 'fixture-vad@1' },
  words: ${JSON.stringify(words)}, vadSegments: ${JSON.stringify(vadSegments)}, sourceTimebase: ${JSON.stringify(sourceTimebase)},
}));\n`, { mode: 0o700 });
  const env = {
    ...headlessProbeEnvironment({ PATH: process.env.PATH, HOME: directory }, directory),
    FRAMEKIT_AUDIO_ANALYZER: '', FRAMEKIT_SPEECH_ANALYZER: analyzer, FRAMEKIT_SPEECH_ANALYZER_VERSION: 'fixture-vad@1',
    FRAMEKIT_SPEECH_REQUIRE_VAD: '1', FRAMEKIT_SPEECH_ANALYZER_MODEL_ID: 'fixture', FRAMEKIT_TELEMETRY_MODE: 'off',
    ...(font ? { FRAMEKIT_RENDER_FONT: font } : {}),
  };
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--headless'], env, stderr: 'pipe' });
  const client = new Client({ name: 'installed-editorial-fixture', version: '1.0.0' });
  const call = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    if (response.isError || response.content?.[0]?.type !== 'text') throw new Error(`${name}: ${JSON.stringify(response.content)}`);
    return JSON.parse(response.content[0].text);
  };
  try {
    await client.connect(transport);
    const projectId = 'editorial-fixture', sequenceId = 'sequence';
    const timeline = { schemaVersion: 1, project: { id: projectId, name: 'Disposable editorial fixture' },
      sequence: { id: sequenceId, name: 'Sequence', durationTime: time(0), frameDuration: time(1, 30), occurrences: [],
        storyElements: [], markers: [], captions: [], titles: [], transitions: [] },
      resources: [], revision: { id: 'r0', sequence: 0, timestamp: '2026-10-05T00:00:00.000Z' } };
    const created = await call('headless.project.create', { timeline });
    const media = await call('headless.media.register', { projectId, sourcePath: video, expectedRevision: created.timeline.revision });
    const bed = music && await call('headless.media.register', { projectId, sourcePath: music, expectedRevision: media.project.timeline.revision });
    const preview = await call('headless.edit.approved-preview', { projectId, sequenceId,
      expectedRevision: (bed || media).project.timeline.revision, operations: [{ type: 'insert-occurrence', occurrence: {
        id: 'interview', name: 'Interview', mediaId: media.resource.id, startTime: time(0), durationTime: time(duration),
        sourceStartTime: time(0), track: 0, role: 'video' } },
        ...(existingGainDb === undefined ? [] : [{ type: 'insert-occurrence', occurrence: {
          id: 'prior-bed', name: 'Prior bed', mediaId: bed.resource.id, startTime: time(0), durationTime: time(duration),
          sourceStartTime: time(0), track: 2, role: 'music', gainDb: existingGainDb } }])] });
    assert.equal(preview.after.timeline.sequence.occurrences[0].mediaId, media.resource.id);
    const placed = await call('headless.edit.approved-execute', { projectId, sequenceId, previewToken: preview.previewToken, approved: true });
    const revision = placed.after.timeline.revision, target = { projectId, sequenceId, expectedRevision: revision };
    await call('media.understand', { projectId, mediaId: media.resource.id });
    const specified = (value) => ({ kind: 'specified', value });
    const brief = { schemaVersion: 1, id: 'fixture', version: 1, purpose: specified('interview'), audience: { kind: 'no-preference' },
      durationSeconds: { min: duration - 1, max: duration + 1 }, aspectRatio: '16:9', theme: 'natural', visualDirection: 'natural',
      requiredContent: [], excludedContent: [], sourceCoverage: [], speechPolicy: specified('preserve'),
      musicPolicy: specified(music ? 'background' : 'none'), captionPolicy: specified(music ? 'none' : 'basic'), inferences: [], reviewPrompts: [] };
    const draft = await call('headless.brief.create', { ...target, brief });
    await call('headless.brief.accept', { ...target, expectedDigest: draft.record.digest, confirmed: true });
    const pin = async (kind) => (await call('headless.analysis.pin', { ...target, mediaId: media.resource.id, kind, range: { start: 0, end: duration } })).ref;
    const input = { projectId, timelineId: sequenceId, revision, occurrenceId: 'interview', speechRef: await pin('speech'), vadRef: await pin('vad'),
      caption: { style: 'basic', maxWordsPerGroup: 6, maxCharsPerLine: 38, maxLines: 2 },
      music: { occurrenceId: 'bed', ...(bed ? { music: { mediaId: bed.resource.id, source: music, sourceDigest: bed.resource.sourceDigest,
        mediaKind: 'audio', duration: Number(bed.resource.metadata.durationTime.value) / Number(bed.resource.metadata.durationTime.timescale) } } : {}),
        placement: { start: 0, end: duration, startTime: time(0), durationTime: time(duration) }, targetLane: 1,
        context: { speech: 'present', audioEvidence: 'unavailable' }, capabilities: { staticMusicPreview: true, ducking: false, fades: false } } };
    const render = async (expectedRevision, outputPath) => {
      const result = await call('headless.render', { projectId, sequenceId, expectedRevision, parameters: {
        outputPath, format: 'mp4', width: 640, height: 360, frameRate: time(30) } });
      assert.equal(result.status, 'passed', JSON.stringify(result));
    };
    return await run({ call, input, render, projectId, sequenceId, briefDigest: draft.record.digest });
  } finally {
    await client.close();
    await transport.close();
  }
}
