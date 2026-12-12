import { describe, expect, it } from 'vitest';
import { getPublishedArticles, validateArticle } from './editorial';

const ready = { locale: 'en' as const, slug: 'first-video', title: 'First video', description: 'A guide', kind: 'article' as const, category: 'Getting started', date: '2026-12-01', version: '0.3.0', status: 'ready' as const };

describe('editorial publication', () => {
  it('excludes drafts and other locales from discovery', () => {
    expect(getPublishedArticles([ready, { ...ready, slug: 'draft', status: 'draft' }, { ...ready, locale: 'ja', slug: 'translated' }], 'en')).toEqual([ready]);
  });
  it('requires complete, valid publication metadata', () => {
    expect(() => validateArticle(ready)).not.toThrow();
    for (const invalid of [{ ...ready, date: '2026-02-30' }, { ...ready, version: '' }, { ...ready, category: '' }, { ...ready, slug: '../draft' }]) {
      expect(() => validateArticle(invalid)).toThrow();
    }
  });
});

it('exposes a verified article and tutorial link in English discovery', async () => {
  const { articles, editorialNavigation } = await import('./editorial');
  const published = getPublishedArticles(articles, 'en');
  expect(published).toEqual(expect.arrayContaining([expect.objectContaining({ slug: 'make-your-first-ai-edited-video', status: 'ready', version: '0.3.0' })]));
  expect(editorialNavigation('en')).toEqual(expect.arrayContaining([
    expect.objectContaining({ href: '/en/tutorials/' }),
    expect.objectContaining({ href: '/en/blog/' }),
  ]));
});
