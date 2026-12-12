import { describe, expect, it } from 'vitest';
import { searchDevelopmentDocs } from './development-search';
describe('development search', () => {
  it('finds a ready English page by title and description', () => {
    expect(searchDevelopmentDocs('installation', 'en').map(result => result.href)).toContain('/en/docs/installation/');
    expect(searchDevelopmentDocs('native capability', 'en').map(result => result.href)).toContain('/en/docs/final-cut-pro/');
  });
  it('restricts results to ready pages in the requested locale', () => {
    expect(searchDevelopmentDocs('インストール', 'ja').map(result => result.href)).toContain('/ja/docs/installation/');
    expect(searchDevelopmentDocs('local-first', 'ja')).toEqual([]);
  });
});
it('finds published editorial articles in the development search', () => {
  expect(searchDevelopmentDocs('AI-edited video', 'en').map(result => result.href)).toContain('/en/blog/make-your-first-ai-edited-video/');
  expect(searchDevelopmentDocs('AI-edited video', 'ja').map(result => result.href)).not.toContain('/en/blog/make-your-first-ai-edited-video/');
});
