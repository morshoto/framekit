import type { Metadata } from 'next';
import type { Locale } from '../i18n/locales';
import { getDocument } from './source';

export interface NotFoundSuggestion {
  title: string;
  href: string;
  description: string;
}

const suggestedSlugs = [
  'introduction',
  'quick-start',
  'installation',
  'mcp-tools',
  'troubleshooting',
] as const;

export const notFoundMetadata: Metadata = {
  title: 'Page not found | Framekit Docs',
  description: 'The requested Framekit documentation page could not be found.',
  robots: { index: false, follow: true },
};

export function notFoundSuggestions(locale: Locale = 'en'): NotFoundSuggestion[] {
  return suggestedSlugs.flatMap(slug => {
    const doc = getDocument(locale, slug);
    if (!doc) return [];
    return [{ title: doc.title, href: `/${locale}/docs/${doc.slug}/`, description: doc.description }];
  });
}
