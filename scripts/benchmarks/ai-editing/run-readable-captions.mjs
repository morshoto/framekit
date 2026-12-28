// node run-readable-captions.mjs BASELINE_CLI CANDIDATE_CLI JAPANESE_FONT NEW_OUTPUT_DIRECTORY
// macOS synthetic speech, deterministic transcript times, local review only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { hash, installedFixture } from './installed-fixture.mjs';
import { prepareOutputDirectory } from './music-quality.mjs';

const [baseline, candidate, japaneseFont, output] = process.argv.slice(2).map((arg) => resolve(arg));
if (!output || baseline === candidate) throw new Error('Expected distinct package CLIs, Japanese font and new output directory');
const identity = async (cli) => JSON.parse(await readFile(join(dirname(cli), '../dist-package/apps/mcp-server/src/build-identity.json'), 'utf8'));
const before = await identity(baseline), after = await identity(candidate);
assert.equal(before.commit, '96ea66102fa659ad06e966489084172dea3aa5b8');
await prepareOutputDirectory(output);
const fps = 30, duration = 8, frames = duration * fps;
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { maxBuffer: 16 * 1024 * 1024 });
const timings = [[0.5, 0.9], [2, 3.4], [5, 5.6]];
const languages = [
  { language: 'en', voice: 'Samantha', width: 17, speed: 14,
    phrases: [['Wait.'], ['Read', 'this', 'line,', 'then', 'pause.'], ['Thank', 'you.']] },
  { language: 'ja', voice: 'Kyoko', width: 8, speed: 7, font: japaneseFont,
    phrases: [['はい。'], ['今日は、', '新しい', '機能です。'], ['ありがとう。']] },
];

// Compare every decoded frame against exact half-open intervals on a known
// dark background. Text identity and aesthetics remain a separate review.
function inspect(path, cues) {
  const pixels = ffmpeg('-i', path, '-vf', 'scale=320:180', '-fps_mode', 'passthrough', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1');
  assert.equal(pixels.length, frames * 320 * 180);
  const edges = [];
  let visible = false;
  for (let i = 0; i < frames; i++) {
    const gray = pixels.subarray(i * 320 * 180, (i + 1) * 320 * 180);
    const active = gray.reduce((sum, value) => sum + Number(value > 170), 0) > 10;
    const expected = cues.some(({ first, end }) => first <= i && i < end);
    assert.equal(active, expected, `Caption visibility at frame ${i}`);
    if (active !== visible) edges.push(i);
    visible = active;
  }
  return { frames, edges, mismatches: 0 };
}

const cases = [];
for (const { language, voice, width, speed, font, phrases } of languages) {
  const separator = language === 'en' ? ' ' : '';
  const video = join(output, language + '.mp4');
  const words = phrases.flatMap((phrase, i) => {
    const [start, end] = timings[i];
    const boundary = (index) => Math.round((start + index * (end - start) / phrase.length) * 1000) / 1000;
    return phrase.map((text, index) => ({ text, confidence: 0.99,
      start: boundary(index), end: boundary(index + 1) }));
  });
  const audio = phrases.map((phrase, i) => {
    const file = join(output, language + '-' + i + '.aiff');
    execFileSync('say', ['-v', voice, '-r', '190', '-o', file, phrase.join(separator)]);
    return file;
  });
  const filters = timings.map(([start], i) => `[${i + 1}:a]adelay=${start * 1000}:all=1[a${i}]`);
  filters.push('[a0][a1][a2]amix=inputs=3:normalize=0,apad[out]');
  ffmpeg('-f', 'lavfi', '-i', 'color=c=0x153551:s=640x360:r=30:d=8', ...audio.flatMap((file) => ['-i', file]),
    '-filter_complex', filters.join(';'), '-map', '0:v', '-map', '[out]', '-t', '8', '-c:v', 'libx264', '-threads', '1',
    '-preset', 'ultrafast', '-c:a', 'aac', '-ar', '48000', '-ac', '1', video);
  const run = async (cli, version, usePolicy) => {
    const directory = join(output, language + (usePolicy ? '-candidate' : '-baseline'));
    return installedFixture({ cli, directory, video, duration, font, words,
      vadSegments: timings.map(([start, end]) => ({ start, end, kind: 'speech', confidence: 0.99 })) },
    async ({ call, input, render, projectId, sequenceId }) => {
      Object.assign(input.caption, { maxCharsPerLine: width, wordSeparator: separator,
        ...(usePolicy ? { readability: { language, maxCharactersPerSecond: speed, minDurationSeconds: 1.2, minGapSeconds: 0.2 } } : {}) });
      const result = await call('headless.decision.plan', input);
      assert.equal(result.status, 'available', result.reason);
      const groups = result.plan.decisions.filter((item) => item.kind === 'caption').map((item) => item.group);
      assert.deepEqual(groups.map((group) => group.lines.join(separator)), phrases.map((phrase) => phrase.join(separator)));
      assert.deepEqual(groups.flatMap((group) => group.words.map((word) => word.text)), words.map((word) => word.text));
      const cues = groups.map(({ sequenceRange, lines, readability }, i) => {
        const first = Math.round(sequenceRange.start * fps), end = Math.round(sequenceRange.end * fps);
        const length = Array.from(phrases[i].join(separator)).length;
        assert.equal(first, Math.round(timings[i][0] * fps));
        if (usePolicy) {
          assert.deepEqual(readability.unmet, []);
          assert.ok(end - first >= Math.ceil(fps * Math.max(1.2, length / speed) - 1e-9));
        }
        return { first, end, lines, cps: length * fps / (end - first), readability };
      });
      const approval = await call('headless.decision.approved-preview-captions', { ...input, planDigest: result.plan.planDigest });
      assert.deepEqual(approval.preview.after.timeline.sequence.titles.map((title) => title.text), cues.map(({ lines }) => lines.join('\n')));
      const applied = await call('headless.decision.approved-execute-captions', { projectId, sequenceId, previewToken: approval.previewToken, approved: true });
      assert.equal(applied.status, 'applied');
      const path = join(directory, 'captions.mp4');
      await render(applied.edit.after.timeline.revision, path);
      return { file: { path, sha256: await hash(path), version }, cues, decoded: inspect(path, cues) };
    });
  };
  const a = await run(baseline, before.version, false), b = await run(candidate, after.commit, true);
  cases.push({ id: 'caption-' + language, source: { path: video, sha256: await hash(video) }, baseline: a.file, candidate: b.file,
    brief: 'Short and multiline captions (' + language + '). Synthetic speech with estimated fixture times.',
    timestamps: timings.map(([start]) => start), questions: ['Is there enough time to read every line?', 'Is the line break natural?'],
    measurements: { baseline: { cues: a.cues, decoded: a.decoded }, candidate: { cues: b.cues, decoded: b.decoded }, humanReview: 'REVIEW_REQUIRED' } });
}
await writeFile(join(output, 'cases.json'), JSON.stringify(cases, null, 2) + '\n');
console.log(cases.map(({ id, measurements }) => [id, measurements.baseline.decoded, measurements.candidate.decoded]));
