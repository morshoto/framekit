import type { MetadataRoute } from 'next';
import { articles, articleRoute } from '../editorial';
import { locales } from '../i18n/locales';
import type { DocumentMeta } from './source';
import {
  absoluteLocaleRoutes, articleRoutes, documentRoute, documentRoutes,
  editorialIndexRoutes, editorialSections, overviewRoutes,
} from './seo-routes';

export function sitemapEntries(documents: DocumentMeta[], site: string, indexable = true): MetadataRoute.Sitemap {
  if (!indexable) return [];
  const entry = (route: string, languages: Parameters<typeof absoluteLocaleRoutes>[1]) => ({
    url: site + route,
    alternates: { languages: absoluteLocaleRoutes(site, languages) },
  });
  const overviews = overviewRoutes();
  const indices = editorialSections.map(section => editorialIndexRoutes(documents, articles, section));
  return [
    ...Object.values(overviews).map(route => entry(route, overviews)),
    ...locales.flatMap(locale => indices.flatMap(routes => {
      const route = routes[locale];
      return route ? [entry(route, routes)] : [];
    })),
    ...articles.filter(article => article.status === 'ready').map(article => entry(articleRoute(article), articleRoutes(article, articles))),
    ...documents.filter(doc => doc.status === 'ready').map(doc => entry(documentRoute(doc), documentRoutes(doc, documents))),
  ];
}

export function robotsContent(site: string, indexable = true): MetadataRoute.Robots {
  return { rules: { userAgent: '*', allow: '/' }, ...(indexable && { sitemap: `${site}/sitemap.xml` }) };
}
