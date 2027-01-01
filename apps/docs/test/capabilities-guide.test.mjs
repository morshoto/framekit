import { locales } from '../src/lib/i18n/config.mjs';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const read = path => readFile(new URL(path, import.meta.url), 'utf8');
test('capabilities guide distinguishes workflows and is discoverable', async () => {
  const guide = await read('../content/docs/en/editing-capabilities.mdx');
  for (const phrase of ['Headless', 'FCPXML', 'Final Cut', 'revision', 'uncertain']) assert.match(guide, new RegExp(phrase, 'i'));
  for (const slug of ['introduction', 'quick-start', 'headless-editing', 'final-cut-pro', 'mcp-tools']) assert.match(await read(`../content/docs/en/${slug}.mdx`), /\/en\/docs\/editing-capabilities\//);
  assert.match(await read('../src/lib/docs/source.ts'), /slug: 'editing-capabilities'/);
});

test('headless guidance states actionable media, effect, and output constraints', async () => {
  const guide = await read('../content/docs/en/editing-capabilities.mdx');
  for (const phrase of ['regular file', 'ffprobe', 'pre-roll', 'glyph', 'mp4', 'mov']) {
    assert.match(guide, new RegExp(phrase, 'i'));
  }
});

test('states the native extension deployment target separately from its build SDK', async () => {
  const guide = await read('../content/docs/en/editing-capabilities.mdx');
  assert.match(guide, /macOS 15\.0/);
  assert.match(guide, /macOS 15\.5 SDK/);
});

test('catalog installation commands agree across both locales and the checkout', async () => {
  const paths = ['../../../README.md', '../../../README.ja.md', '../../../docs/getting-started.md',
    ...locales.map(locale => `../content/docs/${locale}/installation.mdx`)];
  for (const path of paths) {
    const commands = (await read(path)).match(/^npx -y @morshoto\/framekit@.*$/gm);
    assert.deepEqual(commands, ['npx -y @morshoto/framekit@0.3.5 mcp --headless'], path);
  }
});

test('installation and historical handoff pages exclude native downloads', async () => {
  for (const locale of locales) {
    for (const [slug, version] of [['installation', '0.3.5'], ['final-cut-pro', '0.3.2']]) {
      const page = await read(`../content/docs/${locale}/${slug}.mdx`);
      assert.ok(page.includes(locale === 'en'
        ? `v${version} does not ship a Workflow Extension`
        : `v${version} では Workflow Extension を配布していません`));
      assert.doesNotMatch(page, /releases\/(?:latest|download\/v0\.3\.[245])/);
    }
  }
});

test('headless guides distinguish approved MCP edits from document APIs and direct edits', async () => {
  for (const locale of locales) {
    const guide = await read(`../content/docs/${locale}/headless-editing.mdx`);
    for (const name of ['headless.edit.approved-preview', 'headless.edit.approved-execute',
      'headless.edit.execute', '@morshoto/framekit/fcpxml', 'FileInterchangeRevisionStore']) {
      assert.ok(guide.includes(name), `${locale}: missing ${name}`);
    }
  }
});
