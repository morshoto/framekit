import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { documents } from '../src/lib/docs/source.ts';

const outcomes = [
  ['headless-editing', 'First rough cut', '初めてのラフカット', 'revisions-and-safety', ['first-video-cc0-output.mp4', 'second-half', 'first-half', 'edit.mp4']],
  ['revisions-and-safety', 'Approved revision', '承認後の修正', 'final-cut-pro', ['first-half', '18', 'revision.mp4', 'previewToken']],
  ['final-cut-pro', 'Final Cut Pro handoff', 'Final Cut Pro への受け渡し', 'headless-editing', ['revision.fcpxml', 'revision.mp4', 'sample.mp4', 'v0.3.4']],
];

for (const locale of ['en', 'ja']) {
  for (const [slug, en, ja, next, evidence] of outcomes) {
    test(`${locale}/${slug} routes editors from a prompt to inspectable output`, async () => {
      const pages = documents.filter(doc => doc.locale === locale && doc.slug === slug && doc.status === 'ready');
      assert.equal(pages.length, 1);
      const name = locale === 'en' ? en : ja;
      assert.ok(pages[0].description.includes(name), name);
      const source = await readFile(`content/docs/${locale}/${slug}.mdx`, 'utf8');
      const section = source.split(/^## /m).find(part => part.startsWith(name));
      assert.ok(section, name);
      assert.match(section, /^> .+/m);
      for (const value of [...evidence, `/${locale}/docs/${next}/`, `/${locale}/docs/mcp-tools/`]) {
        assert.ok(section.includes(value), value);
      }
    });
  }
}
