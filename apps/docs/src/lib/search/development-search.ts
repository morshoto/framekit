import { articleRoute, articles, getPublishedArticles } from '../editorial';
import { documents } from '../docs/source';
import type { Locale } from '../i18n/locales';
import type { SearchResult } from './normalize-results';

/** The development server has no Pagefind index. Search the published page metadata instead. */
export function searchDevelopmentDocs(query: string, locale: Locale): SearchResult[] {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const docs = documents.filter(doc => doc.locale === locale && doc.status === 'ready' && terms.every(term => `${doc.title} ${doc.description}`.toLocaleLowerCase().includes(term)))
    .map(doc => ({ title: doc.title, href: `/${locale}/docs/${doc.slug}/`, excerpt: doc.description }));
  const posts = getPublishedArticles(articles, locale).filter(article => terms.every(term => `${article.title} ${article.description}`.toLocaleLowerCase().includes(term)))
    .map(article => ({ title: article.title, href: articleRoute(article), excerpt: article.description }));
  return [...docs, ...posts];
}
