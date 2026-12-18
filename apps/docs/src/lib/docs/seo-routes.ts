import { articleRoute, type Article } from '../editorial';
import { locales, type Locale } from '../i18n/locales';
import type { DocumentMeta } from './source';

export const editorialSections = ['tutorials', 'blog'] as const;
export type EditorialSection = typeof editorialSections[number];
type LocaleRoutes = Partial<Record<Locale, string>>;

export function docsSeoSite(origin = process.env.DOCS_SITE_ORIGIN || 'https://morshoto.github.io', base = process.env.DOCS_BASE_PATH || '') {
  return new URL(base || '/', origin).href.replace(/\/$/, '');
}

export function docsMayBeIndexed() {
  return process.env.DOCS_NOINDEX !== '1';
}

export function documentRoute(doc: DocumentMeta) {
  return `/${doc.locale}/docs/${doc.slug}/`;
}

export function editorialIndexRoute(locale: Locale, section: EditorialSection) {
  return `/${locale}/${section}/`;
}

export function firstVideoGuide(documents: DocumentMeta[], locale: Locale) {
  return documents.find(doc => doc.locale === locale && doc.slug === 'your-first-video' && doc.status === 'ready');
}

export function editorialIndexLocales(documents: DocumentMeta[], articles: Article[], section: EditorialSection) {
  return locales.filter(locale =>
    articles.some(article => article.locale === locale && article.status === 'ready' && article.kind === (section === 'blog' ? 'article' : 'tutorial')) ||
    (section === 'tutorials' && firstVideoGuide(documents, locale)),
  );
}

export function overviewRoutes(): LocaleRoutes {
  return Object.fromEntries(locales.map(locale => [locale, `/${locale}/`]));
}

export function documentRoutes(doc: DocumentMeta, documents: DocumentMeta[]): LocaleRoutes {
  return Object.fromEntries(documents
    .filter(other => other.slug === doc.slug && other.status === 'ready')
    .map(other => [other.locale, documentRoute(other)]));
}

export function editorialIndexRoutes(documents: DocumentMeta[], articles: Article[], section: EditorialSection): LocaleRoutes {
  return Object.fromEntries(editorialIndexLocales(documents, articles, section).map(locale => [locale, editorialIndexRoute(locale, section)]));
}

export function articleRoutes(article: Article, articles: Article[]): LocaleRoutes {
  return Object.fromEntries(articles
    .filter(other => other.slug === article.slug && other.kind === article.kind && other.status === 'ready')
    .map(other => [other.locale, articleRoute(other)]));
}

export function absoluteLocaleRoutes(site: string, routes: LocaleRoutes) {
  return Object.fromEntries(Object.entries(routes).map(([locale, route]) => [locale, site + route]));
}
