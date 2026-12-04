import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const read = path => readFile(new URL(path, import.meta.url), 'utf8');
test('first video guide is discoverable and describes independent verification', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  for (const phrase of ['ffmpeg', 'ffprobe', 'preview', 'FCPXML', 'troubleshooting']) assert.match(guide, new RegExp(phrase, 'i'));
  assert.match(await read('../content/docs/en/quick-start.mdx'), /\/en\/docs\/your-first-video\//);
  assert.match(await read('../src/lib/docs/source.ts'), /slug: 'your-first-video'/);
});

test('first video routes failures to the symptom guide', async () => {
  assert.match(await read('../content/docs/en/your-first-video.mdx'), /\/en\/docs\/troubleshooting\//);
});

test('does not assert an unspecified repository license', async () => {
  assert.doesNotMatch(await read('../content/docs/en/your-first-video.mdx'), /under its license/i);
});

test('records the approved current-environment prompt run without claiming plugin installation', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /framekit-local[^\n]*current Codex[^\n]*7168ccca/i);
  assert.match(guide, /user approved[^\n]*preview/i);
  assert.doesNotMatch(guide, /prompt was exercised with the installed/i);
});

test('distinguishes the scripted workflow from the plugin prompt run', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /scripted[^\n]*separate[^\n]*framekit-local/i);
});

test('shows how to inspect before and after timeline evidence', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /evidence\.before/);
  assert.match(guide, /evidence\.after/);
});

test('attributes the independently licensed sample and pins its bytes', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /Sample_Flash_Animation\.webm/);
  assert.match(guide, /CC0 1\.0/);
  assert.match(guide, /e96efec0c3bf57836b54cbead8d195564ee4e1303a320b343b4fda6642ce5904/);
});

test('the proposed prompt uses the separately licensed sample', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /Use the downloaded sample\.webm/);
  assert.match(guide, /400 × 290[^\n]*12 fps/);
});

test('includes an actual output frame for the licensed sample', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /\/images\/first-video-cc0-output\.png/);
  assert.ok((await readFile(new URL('../public/images/first-video-cc0-output.png', import.meta.url))).length > 0);
});

test('gives a pinned, reproducible direct MCP path', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /@morshoto\/framekit@0\.2\.6/);
  assert.match(guide, /first-video\.mjs sample\.webm/);
  assert.match(guide, /Type `yes`/);
});

test('explains how to interpret an interrupted render checkpoint', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /`edited`[^\n]*revision/i);
  assert.match(guide, /`previewed`[^\n]*does not prove/i);
});

test('provides an independent source-to-output frame check', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /\[source\]\[render\]ssim/);
  assert.match(guide, /SSIM[^\n]*audio/i);
});

test('explains that the sample audio is silent', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /sample[^\n]*audio[^\n]*silent/i);
});

test('describes candidate identity and missing-package diagnostics', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /embedded[^\n]*version[^\n]*commit/i);
  assert.match(guide, /server not found[^\n]*install/i);
});

test('explains that registered media is checked before preview', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /registered[^\n]*digest[^\n]*before preview/i);
});

test('publishes the verified prompt and describes observed calls', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /headless\.edit\.approved-preview[^\n]*headless\.edit\.approved-execute[^\n]*headless\.render/);
  assert.doesNotMatch(guide, /not yet been verified/i);
  assert.match(await read('../src/lib/docs/source.ts'), /slug: 'your-first-video'[^\n]*status: 'ready'/);
});

test('distinguishes current local MCP evidence from the plugin run', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /framekit-local[^\n]*current Codex/i);
  assert.match(guide, /framekit-local[^\n]*not[^\n]*published.plugin/i);
});

test('candidate music workflow configures source audio analysis', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  const candidate = guide.split('## Candidate: review an interview short')[1];
  assert.ok(candidate, 'candidate walkthrough exists');
  const config = candidate.match(/```toml\n([\s\S]*?)```/)?.[1];
  assert.ok(config, 'candidate client configuration exists');
  assert.match(config, /^FRAMEKIT_AUDIO_ANALYZER = "\/absolute\/path\/to\/runtime\/ffmpeg-audio-backend\.py"$/m);
  assert.match(config, /^FRAMEKIT_AUDIO_ANALYZER_VERSION = "[^"]+"$/m);
  assert.match(candidate, /audio backend requires Python 3\.9 or newer/);
  assert.match(candidate, /source.audio analysis[^.]*not[^.]*audib/i);
});
