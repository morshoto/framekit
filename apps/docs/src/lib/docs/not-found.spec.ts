import { expect, it } from 'vitest';
import { notFoundMetadata, notFoundSuggestions } from './not-found';
import { getNavigation } from './source';

it('gives the 404 page a real title and keeps it out of search engines', () => {
  expect(notFoundMetadata.title).toBe('Page not found | Framekit Docs');
  expect(notFoundMetadata.description).toBeTruthy();
  expect(notFoundMetadata.robots).toEqual({ index: false, follow: true });
});

it('suggests the docs index and popular pages that exist in the registry', () => {
  const suggestions = notFoundSuggestions('en');
  const known = new Set(getNavigation('en').map(item => item.href));
  expect(suggestions[0]).toMatchObject({ href: '/en/docs/introduction/' });
  expect(suggestions.length).toBeGreaterThanOrEqual(4);
  for (const item of suggestions) {
    expect(known.has(item.href), item.href).toBe(true);
    expect(item.title.trim()).not.toBe('');
  }
  expect(suggestions.map(item => item.href)).toEqual(expect.arrayContaining(['/en/docs/quick-start/', '/en/docs/troubleshooting/']));
});
