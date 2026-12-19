// node run-inserted-captions.mjs BASELINE_CLI CANDIDATE_CLI SAMPLE_00_WAV NEW_OUTPUT_DIRECTORY
// Use extract-human-targets.py and human-timing-case.json. Only the target
// boundaries come from the corpus. Surrounding words use fixture observations.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { hash, installedFixture, time } from './installed-fixture.mjs';
import { prepareOutputDirectory } from './music-quality.mjs';

const [baseline, candidate, wav, output] = process.argv.slice(2).map((arg) => resolve(arg));
if (!output || baseline === candidate) throw new Error('Expected distinct CLIs, Prosodic ABX sample-00.wav and new output directory');
assert.equal(await hash(wav), '8b817f7f4869b27eaecf0d6a90c1b33e7a64ce208b927c31196d370d4b20b318');
const identity = async (cli) => JSON.parse(await readFile(join(dirname(cli), '../dist-package/apps/mcp-server/src/build-identity.json'), 'utf8'));
const before = await identity(baseline), after = await identity(candidate);
assert.equal(before.commit, '96ea66102fa659ad06e966489084172dea3aa5b8');
await prepareOutputDirectory(output);
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args]);
const video = join(output, 'known-content.mp4');
ffmpeg('-f', 'lavfi', '-i', 'color=c=0x153551:s=640x360:r=30:d=3', '-i', wav, '-af', 'apad', '-t', '3',
  '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast', '-c:a', 'aac', '-ar', '48000', '-ac', '1', video);
const recognized = [['I', 0, 0.1], ['read', 0.1, 0.3], ['the', 0.3, 0.5], ['before', 1.1, 1.4],
  ['the', 1.4, 1.5], ['full', 1.5, 1.7], ['article.', 1.7, 2.16]];
const words = recognized.map(([text, start, end]) => ({ text, start, end, confidence: 0.99 }));
const insertion = { text: 'abstract', sourceStartTime: time(15, 30), sequenceStartTime: time(15, 30),
  durationTime: time(18, 30), uncertaintySeconds: 1 / 30, reviewed: true };

const sample = (path, frame) => {
  const input = ffmpeg('-i', path, '-vf', 'select=eq(n\\,' + frame + '),crop=640:80:0:140,scale=1920:240,format=gray,lut=y=if(gt(val\\,160)\\,0\\,255)',
    '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1');
  return execFileSync('tesseract', ['stdin', 'stdout', '-l', 'eng', '--psm', '7'], { input, encoding: 'utf8' }).trim();
};

async function run(cli, version, manual) {
  const directory = join(output, manual ? 'candidate' : 'baseline');
  return installedFixture({ cli, directory, video, duration: 3, words,
    vadSegments: [{ start: 0, end: 2.16, kind: 'speech', confidence: 0.99 }] },
  async ({ call, input, render, projectId, sequenceId, briefDigest }) => {
    const inspect = async () => (await call('headless.project.inspect', { projectId })).timeline;
    const original = await inspect();
    const artifact = join(directory, 'state/analysis-artifacts', input.speechRef.artifactDigest.slice(7));
    const digest = await hash(artifact);
    assert.equal('sha256:' + digest, input.speechRef.artifactDigest);
    assert.deepEqual(JSON.parse(await readFile(artifact, 'utf8')).speech.words.map((word) => word.text), words.map((word) => word.text));
    input.caption.maxWordsPerGroup = 8;
    if (manual) input.caption.insertions = [insertion];
    const result = await call('headless.decision.plan', input);
    assert.equal(result.status, 'available', result.reason);
    const groups = result.plan.decisions.filter((item) => item.kind === 'caption').map((item) => item.group);
    assert.deepEqual(groups.flatMap((group) => group.words.map((word) => word.text)), words.map((word) => word.text));
    const preview = (request) => call('headless.decision.approved-preview-captions', { ...request, planDigest: result.plan.planDigest });
    if (manual) {
      assert.deepEqual(groups.map((group) => group.lines.join(' ')), ['I read the', 'abstract', 'before the full article.']);
      assert.deepEqual(groups[1].words, []);
      for (const change of [{ text: 'alternative' }, { durationTime: time(17, 30) }]) {
        await assert.rejects(preview({ ...input, caption: { ...input.caption, insertions: [{ ...insertion, ...change }] } }), /STALE_DECISION_PLAN/);
      }
    }
    if (manual) {
      const old = await preview(input);
      const revised = { ...input, caption: { ...input.caption, insertions: [{ ...insertion, text: 'alternative' }] } };
      const next = await call('headless.decision.plan', revised);
      assert.equal(next.status, 'available', next.reason);
      await call('headless.decision.approved-preview-captions', { ...revised, planDigest: next.plan.planDigest });
      await assert.rejects(call('headless.decision.approved-execute-captions',
        { projectId, sequenceId, previewToken: old.previewToken, approved: true }), /DECISION_PREVIEW_INVALID/);
      assert.deepEqual(await inspect(), original);
    }
    const approved = await preview(input);
    if (manual) assert.deepEqual(approved.insertions, [groups[1].insertion]);
    assert.deepEqual(await inspect(), original);
    const apply = () => call('headless.decision.approved-execute-captions', { projectId, sequenceId, previewToken: approved.previewToken, approved: true });
    const applied = await apply();
    assert.equal(applied.status, 'applied');
    await assert.rejects(apply(), /DECISION_PREVIEW_INVALID/);
    assert.deepEqual(await inspect(), applied.edit.after.timeline);
    const path = join(directory, 'captions.mp4');
    const expectedRevision = applied.edit.after.timeline.revision;
    await render(expectedRevision, path);
    const samples = [14, 15, 32, 33].map((frame) => ({ frame, text: sample(path, frame) }));
    assert.deepEqual(samples.filter(({ text }) => /\babstract\b/i.test(text)).map(({ frame }) => frame), manual ? [15, 32] : [], JSON.stringify(samples));
    if (manual) {
      const target = { projectId, sequenceId, expectedRevision };
      await call('headless.brief.accept', { ...target, expectedDigest: briefDigest, confirmed: true });
      const pin = async (kind) => (await call('headless.analysis.pin', { ...target, kind, mediaId: input.speechRef.source.mediaId,
        range: { start: 0, end: 3 } })).ref;
      const refreshed = { ...input, revision: expectedRevision, speechRef: await pin('speech'), vadRef: await pin('vad') };
      const next = await call('headless.decision.plan', refreshed);
      assert.equal(next.status, 'available', next.reason);
      const repeat = { ...refreshed, planDigest: next.plan.planDigest };
      await assert.rejects(call('headless.decision.approved-preview-captions', repeat), /CAPTION_PREVIEW_OVERLAP/);
      const existing = applied.edit.after.timeline.sequence.titles;
      const replaced = await call('headless.decision.approved-preview-captions', { ...repeat, replaceTitleIds: existing.map((item) => item.id) });
      assert.deepEqual(replaced.preview.after.timeline.sequence.titles, existing);
      assert.deepEqual(await inspect(), applied.edit.after.timeline);
    }
    await call('headless.edit.undo', { projectId, sequenceId, expectedRevision, undoId: applied.edit.undoId });
    assert.deepEqual((await inspect()).sequence, original.sequence);
    assert.equal(await hash(artifact), digest);
    return { file: { path, sha256: await hash(path), version }, samples, artifactDigest: input.speechRef.artifactDigest };
  });
}
const a = await run(baseline, before.version, false), b = await run(candidate, after.commit, true);
const corpus = JSON.parse(await readFile(new URL('./human-timing-case.json', import.meta.url), 'utf8'));
const cases = [{ id: 'caption-inserted-speech', source: { path: video, sha256: await hash(video) }, baseline: a.file, candidate: b.file,
  brief: 'Known speech with a deliberately incomplete fixture transcript. ' + corpus.credit + ', ' + corpus.datasetUrl +
    ', https://creativecommons.org/licenses/by/4.0/ — EN_S001_A_001, padded audio with solid background and subtitles.',
  timestamps: [0.5, 1.1], questions: ['Which captions match the spoken sentence?', 'Are the word boundaries and dwell readable?'],
  measurements: { baseline: a.samples, candidate: b.samples, reference: [0.53, 1.09], insertion, humanReview: 'REVIEW_REQUIRED' } }];
await writeFile(join(output, 'cases.json'), JSON.stringify(cases, null, 2) + '\n');
console.log(cases[0].measurements);
