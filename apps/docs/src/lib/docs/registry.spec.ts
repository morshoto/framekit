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
  expect(() => validatePages([{ slug: 'example', section: 'guides', order: 0, status: 'draft', titles: { en: '' } }])).toThrow(/title/i);
  expect(() => validatePages([{ slug: 'example', section: 'guides', order: 0, status: 'draft', titles: {} }])).toThrow(/locale/i);
});
it('rejects duplicate section positions even for disjoint locales', async () => {
  const { validatePages } = await import('./source');
  const en = { slug: 'first', section: 'guides' as const, order: 0, status: 'draft' as const, titles: { en: 'First' } };
  const ja = { ...en, slug: 'second', titles: { ja: 'Second' } };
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
