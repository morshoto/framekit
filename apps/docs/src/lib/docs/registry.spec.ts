import { describe, expect, it } from 'vitest';
import { documents, getNavigationGroups, validateRegistry } from './source';

describe('documentation registry', () => {
  it('renders the planned sections in order with valid localized metadata', () => {
    expect(getNavigationGroups('en').map(group => group.title)).toEqual(['Getting Started', 'Guides', 'Concepts', 'Reference', 'Contributing', 'Explore']);
    expect(documents.find(doc => doc.locale === 'en' && doc.slug === 'installation')).toMatchObject({ section: 'getting-started', status: 'ready', title: 'Installation' });
    expect(documents.every(doc => Boolean(doc.title && doc.description))).toBe(true);
  });
  it('rejects duplicate routes and invalid metadata', () => {
    const sample = documents[0];
    expect(() => validateRegistry([sample, sample])).toThrow(/duplicate/i);
    expect(() => validateRegistry([{ ...sample, slug: '../invalid' }])).toThrow(/slug/i);
    expect(() => validateRegistry([{ ...sample, order: -1 }])).toThrow(/order/i);
  });
});
it('marks draft metadata as noindex and omits draft hreflang', async () => {
  const { documentMetadata } = await import('./metadata');
  const draft = documents.find(doc => doc.locale === 'ja' && doc.slug === 'installation')!;
  const metadata = documentMetadata({ ...draft, status: 'draft' }, 'https://example.com', '/framekit');
  expect(metadata.robots).toEqual({ index: false, follow: true });
  expect(metadata.alternates).toEqual({ canonical: 'https://example.com/framekit/ja/docs/installation/' });
});
it('rejects conflicting conceptual keys across locales', () => {
  const en = documents.find(doc => doc.locale === 'en' && doc.slug === 'installation')!;
  const ja = documents.find(doc => doc.locale === 'ja' && doc.slug === 'installation')!;
  expect(() => validateRegistry([en, { ...ja, section: 'guides' }])).toThrow(/inconsistent/i);
  expect(() => validateRegistry([en, { ...ja, order: 8 }])).toThrow(/inconsistent/i);
});
it('rejects empty locale metadata rather than silently dropping it', async () => {
  const { validatePages } = await import('./source');
  expect(() => validatePages([{ slug: 'example', section: 'guides', order: 0, translations: { en: { title: '', description: 'Sample', status: 'draft' } } }])).toThrow(/title/i);
  expect(() => validatePages([{ slug: 'example', section: 'guides', order: 0, translations: {} }])).toThrow(/locale/i);
});
it('rejects duplicate section positions even for disjoint locales', async () => {
  const { validatePages } = await import('./source');
  const en = { slug: 'first', section: 'guides' as const, order: 0, translations: { en: { title: 'First', description: 'First', status: 'draft' as const } } };
  const ja = { ...en, slug: 'second', translations: { ja: { title: 'Second', description: 'Second', status: 'draft' as const } } };
  expect(() => validatePages([en, ja])).toThrow(/duplicate order/i);
  expect(() => validatePages([en, { ...ja, order: 1 }])).not.toThrow();
});

it('avoids alternate URLs for a missing translation', async () => {
  const { documentMetadata } = await import('./metadata');
  const en = documents.find(doc => doc.locale === 'en' && doc.slug === 'your-first-video')!;
  const metadata = documentMetadata(en, 'https://example.com', '/framekit');
  expect(metadata.alternates).toEqual({
    canonical: 'https://example.com/framekit/en/docs/your-first-video/',
    languages: { en: 'https://example.com/framekit/en/docs/your-first-video/' },
  });
});

it('omits only the draft locale from navigation and language destinations', async () => {
  const { localeTarget } = await import('./source');
  const entries = documents.map(doc => doc.slug === 'installation' && doc.locale === 'ja' ? { ...doc, status: 'draft' as const } : doc);
  expect(getNavigationGroups('ja', entries).flatMap(group => group.items).some(item => item.href.endsWith('/installation/'))).toBe(false);
  expect(getNavigationGroups('en', entries).flatMap(group => group.items).some(item => item.href.endsWith('/installation/'))).toBe(true);
  expect(localeTarget('ja', 'installation', entries)).toEqual({ href: '/ja/', fallback: true });
});

it('pins each manual translation and rejects drift beyond a single acknowledged source revision', async () => {
  const { checkTranslation } = await import('../../../scripts/translation-revisions.mjs');
  const translation = documents.find(doc => doc.locale === 'ja' && doc.slug === 'introduction')!;
  expect(translation.translatedFrom).toMatch(/^[a-f0-9]{64}$/);
  const next = 'c'.repeat(64);
  expect(() => checkTranslation(translation, next)).toThrow(/stale/i);
  const reviewed = { ...translation, acknowledgedSource: next };
  expect(() => checkTranslation(reviewed, next)).not.toThrow();
  expect(() => checkTranslation(reviewed, 'd'.repeat(64))).toThrow(/stale/i);
});

it('checks the English revisions and content of every published translation', async () => {
  const { validateTranslations } = await import('../../../scripts/translation-revisions.mjs');
  const { resolve } = await import('node:path');
  await validateTranslations(resolve(process.cwd(), 'content/docs'), documents);
});

it('fails content checks for ready stubs and superseded source bytes', async () => {
  const { validateTranslations } = await import('../../../scripts/translation-revisions.mjs');
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'framekit-locales-'));
  try {
    for (const language of (await import('../i18n/locales')).locales) await mkdir(join(root, language));
    const entries = documents.filter(doc => doc.locale === 'ja' && doc.slug === 'introduction');
    await writeFile(join(root, 'en/introduction.mdx'), 'Updated source');
    await writeFile(join(root, 'ja/introduction.mdx'), '# 仮見出し\n準備中');
    await expect(validateTranslations(root, entries)).rejects.toThrow(/stub/i);
    await writeFile(join(root, 'ja/introduction.mdx'), '# はじめに\n最初の編集\n書き出しを確認');
    await expect(validateTranslations(root, entries)).rejects.toThrow(/stale/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
