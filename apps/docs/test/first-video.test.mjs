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

test('links to the recorded output and a frame for optional inspection', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  for (const extension of ['mp4', 'png']) {
    const artifact = `/images/first-video-cc0-output.${extension}`;
    assert.ok(guide.includes(`](${artifact})`));
    assert.ok((await readFile(new URL(`../public${artifact}`, import.meta.url))).length > 0);
  }
  assert.doesNotMatch(guide, /!\[[^\]]*\]\(\/images\/first-video-cc0-output/);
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
  const { getDocument } = await import('../src/lib/docs/source.ts');
  assert.equal(getDocument('en', 'your-first-video')?.status, 'ready');
});

test('distinguishes current local MCP evidence from the plugin run', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  assert.match(guide, /framekit-local[^\n]*current Codex/i);
  assert.match(guide, /framekit-local[^\n]*not[^\n]*published.plugin/i);
});

test('published interview short walkthrough installs v0.3.0 without candidate caveats', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  const walkthrough = guide.split('## Review an interview short')[1];
  assert.ok(walkthrough, 'published interview short walkthrough exists');
  assert.doesNotMatch(guide, /^## Candidate:/m);
  assert.doesNotMatch(guide, /morshoto-framekit-0\.3\.0\.tgz/);
  assert.doesNotMatch(guide, /d24989ac/);
  assert.doesNotMatch(guide, /do not assert that 0\.3\.0 has been published/i);
  assert.doesNotMatch(guide, /not yet been independently exercised/i);
  assert.match(walkthrough, /npm install --prefix client --no-save --no-package-lock @morshoto\/framekit@0\.3\.0 @modelcontextprotocol\/sdk@1\.32\.2/);
  assert.match(walkthrough, /3183c31c93fba54e1d5df23a5199451f4e8502af/);
});

test('interview short walkthrough configures source audio analysis and preserves boundaries', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  const walkthrough = guide.split('## Review an interview short')[1];
  assert.ok(walkthrough, 'published interview short walkthrough exists');
  const config = walkthrough.match(/```toml\n([\s\S]*?)```/)?.[1];
  assert.ok(config, 'walkthrough client configuration exists');
  assert.match(config, /^\[mcp_servers\.framekit-tutorial\]$/m);
  assert.doesNotMatch(config, /framekit-candidate/);
  assert.match(config, /^FRAMEKIT_AUDIO_ANALYZER = "\/absolute\/path\/to\/runtime\/ffmpeg-audio-backend\.py"$/m);
  assert.match(config, /^FRAMEKIT_AUDIO_ANALYZER_VERSION = "[^"]+"$/m);
  assert.match(walkthrough, /audio backend requires Python 3\.9 or newer/);
  assert.match(walkthrough, /source.audio analysis[^.]*not[^.]*audib/i);
  assert.match(walkthrough, /FCPXML is an interchange artifact, not\s+proof of import, playback, editability or Undo in Final Cut Pro/i);
});

test('interview short walkthrough provides a bounded prompt and verified observations', async () => {
  const guide = await read('../content/docs/en/your-first-video.mdx');
  const walkthrough = guide.split('## Review an interview short')[1];
  assert.ok(walkthrough, 'published interview short walkthrough exists');
  assert.doesNotMatch(walkthrough, /29\s+caption/i);
  assert.match(walkthrough, /10-second/i);
  assert.match(walkthrough, /300 decoded video frames/i);
  assert.match(walkthrough, /10\.000000/);
  assert.match(walkthrough, /d4d3ea4e5d486b0fd7750e6e697e6dd059337e4d084bf7a4caab0619dcdf4dff/);
  assert.match(walkthrough, /2965a6f3eb0ee48ed75b98e1742b6fe8cf93cd2c9e03ab8d5581d743df261597/);
});

for (const locale of ['en', 'ja']) {
  test(`${locale} installation explains recovery before the first headless render`, async () => {
    const guide = await read(`../content/docs/${locale}/installation.mdx`);
    assert.ok(guide.includes('./node_modules/.bin/framekit doctor runtime --json'));
    assert.match(guide, /FFMPEG_UNAVAILABLE.*FFMPEG_BIN.*FFPROBE_BIN.*(?:rerun|再実行)/i);
    assert.match(guide, /ANALYZER_NOT_CONFIGURED.*FRAMEKIT_AUDIO_ANALYZER/);
    assert.match(guide, /ANALYZER_READINESS_UNCHECKED.*(?:separately|別途)/);
    assert.match(guide, /FINAL_CUT_CONNECTION_UNCHECKED.*(?:MP4|動画)/);
  });
}

test('both locales use the same pinned sample with the published server', async () => {
  const commands = await Promise.all(['en', 'ja'].map(async locale => {
    const guide = await read(`../content/docs/${locale}/installation.mdx`);
    const block = guide.split('```sh\n').find(section => section.startsWith('mkdir framekit-first-edit'));
    assert.ok(block, locale);
    const script = block.split('```')[0];
    assert.match(script, /@morshoto\/framekit@0\.3\.4 @modelcontextprotocol\/sdk@1\.32\.2/);
    assert.match(script, /raw\.githubusercontent\.com\/morshoto\/framekit\/[a-f0-9]{40}/);
    assert.match(script, /manifest\.json.*verify\.mjs.*run\.mjs/);
    assert.match(script, /first-video-cc0-output\.mp4/);
    assert.match(script, /doctor runtime --json/);
    assert.match(script, /node "\$sample\/run\.mjs"/);
    assert.doesNotMatch(script, /yes\s*\|/);
    return script;
  }));
  assert.equal(commands[0], commands[1]);
});

test('installation guides share the runtime media policy and optional provider recipes', async () => {
  const { supportedMediaMajors } = await import('../../../bin/runtime-diagnostics.mjs');
  const commands = await Promise.all(['en', 'ja'].map(async locale => {
    const guide = await read(`../content/docs/${locale}/installation.mdx`);
    const setup = guide.split('## FFmpeg ')[1]?.split('\n## ')[0];
    assert.ok(setup, locale);
    for (const major of supportedMediaMajors) assert.ok(setup.includes(`${major}.x`));
    for (const token of ['arm64', 'x64', 'FFMPEG_BIN', 'FFPROBE_BIN', 'MEDIA_TOOL_VERSION_MISMATCH',
      'FFMPEG_PERMISSION_DENIED', 'FFPROBE_PERMISSION_DENIED', 'FRAMEKIT_AUDIO_ANALYZER', 'FRAMEKIT_SPEECH_ANALYZER',
      'FRAMEKIT_VISUAL_ANALYZER', 'FRAMEKIT_WHISPER_MODEL', 'FRAMEKIT_VISUAL_ANALYZER_MODEL_ID',
      'speech-analyzer-wrapper.mjs', 'whisper-speech-backend.py', 'ffmpeg-audio-backend.py', 'brew install ffmpeg']) {
      assert.ok(setup.includes(token), locale + ': ' + token);
    }
    const snippets = [...setup.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1]);
    assert.ok(snippets.length >= 2);
    return snippets;
  }));
  assert.deepEqual(commands[0], commands[1]);
});

test('the short tutorial links the published setup and describes the approved sample', async () => {
  const article = await read('../content/editorial/en/make-your-first-ai-edited-video.mdx');
  const examples = await read('../content/docs/en/examples.mdx');
  const prompt = examples.split('\n> ')[1].split('\n')[0];
  assert.ok(article.includes('/en/docs/installation/#try-the-sample-with-the-published-server'));
  assert.ok(article.includes(prompt));
  const plan = JSON.parse(await read('../../../examples/first-edit/manifest.json'));
  const transcript = article.split('## Swap two clips')[1];
  assert.match(transcript, /0\.3\.4/);
  assert.match(transcript, /second-half.*first-half/);
  for (const clip of plan.clips) assert.ok(transcript.includes(clip.id));
  assert.match(transcript, /yes.*edit\.mp4.*edit\.fcpxml/s);
  assert.match(transcript, /no Final Cut import/i);
});
