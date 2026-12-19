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

test('both installation paths pin the headless server and keep native downloads out of v0.3.2', async () => {
  for (const locale of locales) {
    const install = await read(`../content/docs/${locale}/installation.mdx`);
    assert.match(install, /npx -y @morshoto\/framekit@0\.3\.2 mcp --headless/);
    const native = await read(`../content/docs/${locale}/final-cut-pro.mdx`);
    for (const page of [install, native]) {
      assert.match(page, locale === 'en'
        ? /v0\.3\.2 does not ship (?:a |the )?Workflow Extension/
        : /v0\.3\.2 では Workflow Extension を配布していません/);
      assert.doesNotMatch(page, /releases\/(?:latest|download\/v0\.3\.2)/);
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
