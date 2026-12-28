import { locales } from '../src/lib/i18n/config.mjs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkContentLinks } from '../scripts/check-content-links.mjs';
test('rejects broken routes, anchors and assets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'framekit-content-'));
  try {
    const content = join(dir, 'content'); const pub = join(dir, 'public');
    await mkdir(join(content, 'en'), { recursive: true }); await mkdir(join(content, 'ja'), { recursive: true }); await mkdir(pub);
    await writeFile(join(content, 'en', 'one.mdx'), '## Section\n[ok](#section)\n[bad](#missing)\n[page](/en/docs/nope/)\n![image](/images/nope.svg)\n[ref][missing]\n\n[missing]: /en/docs/absent/');
    assert.equal((await checkContentLinks(content, pub)).length, 4);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('validates literal MDX JSX links and rejects dynamic destinations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'framekit-mdx-links-'));
  try {
    const content = join(dir, 'content'); const pub = join(dir, 'public');
    await mkdir(join(content, 'en'), { recursive:true }); await mkdir(join(content, 'ja'), { recursive:true }); await mkdir(pub);
    await writeFile(join(content, 'en', 'one.mdx'), '## Heading\n\n<a href="/en/docs/missing/">Broken</a>\n\n<img src="/images/missing.svg" alt="sample" />\n\n<a href={target}>Dynamic</a>\n\n<img src="/images/missing.svg" srcSet="/images/other.svg 2x" alt="sample" />');
    const errors = await checkContentLinks(content, pub);
    assert.equal(errors.length, 5);
    assert.ok(errors.some(error => error.includes('srcSet cannot be checked')));
  } finally { await rm(dir, { recursive:true, force:true }); }
});
test('rejects unregistered files and mailto image sources while allowing mail links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'framekit-content-manifest-'));
  try {
    const content = join(dir, 'content'); const pub = join(dir, 'public');
    await mkdir(join(content, 'en'), { recursive: true }); await mkdir(join(content, 'ja'), { recursive: true }); await mkdir(pub);
    await writeFile(join(content, 'en', 'one.mdx'), '[mail](mailto:team@example.com)\n\n![mail](mailto:team@example.com)');
    const errors = await checkContentLinks(content, pub, ['other']);
    assert.ok(errors.some(error => error.includes('unregistered')));
    assert.ok(errors.some(error => error.includes('unsupported URL mailto:')));
    assert.equal(errors.length, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('checks registered localized pages in both directions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'framekit-registry-'));
  try {
    const content = join(dir, 'content'); const pub = join(dir, 'public');
    await mkdir(join(content, 'en'), { recursive: true }); await mkdir(join(content, 'ja'), { recursive: true }); await mkdir(pub);
    await writeFile(join(content, 'ja', 'one.mdx'), '## Wrong locale');
    const errors = await checkContentLinks(content, pub, [{ locale: 'en', slug: 'one' }]);
    assert.ok(errors.some(error => error.includes('unregistered content file')));
    assert.ok(errors.some(error => error.includes('missing content file')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('checks editorial content and rejects broken links and missing registrations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'framekit-editorial-'));
  try {
    const content = join(dir, 'content'); const editorial = join(dir, 'editorial'); const pub = join(dir, 'public');
    for (const root of [content, editorial]) for (const locale of locales) await mkdir(join(root, locale), { recursive: true });
    await mkdir(pub);
    await writeFile(join(content, 'en', 'guide.mdx'), '## Guide');
    await writeFile(join(editorial, 'en', 'post.mdx'), '[good](/en/docs/guide/#guide) [bad](/en/docs/missing/)');
    const errors = await checkContentLinks(content, pub, [{ locale: 'en', slug: 'guide' }], editorial, [{ locale: 'en', slug: 'post' }, { locale: 'en', slug: 'missing' }]);
    assert.ok(errors.some(error => error.includes('/en/docs/missing/')));
    assert.ok(errors.some(error => error.includes('missing content file')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
