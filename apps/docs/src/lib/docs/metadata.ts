import type { Metadata } from 'next';
import { articleRoute, articles, type Article } from '../editorial';
import type { Locale } from '../i18n/locales';
import { documents, type DocumentMeta } from './source';
import {
  absoluteLocaleRoutes, articleRoutes, docsMayBeIndexed, docsSeoSite, documentRoute,
  documentRoutes, editorialIndexRoute, editorialIndexRoutes, overviewRoutes, type EditorialSection,
} from './seo-routes';

const noindex = { index: false, follow: true };

interface PageMetadata {
  label: string;
  description: string;
  site: string;
  route: string;
  languages: Parameters<typeof absoluteLocaleRoutes>[1];
  imagePath: string;
  imageAlt: string;
  ready: boolean;
  datePublished?: string;
}

function pageMetadata({ label, description, site, route, languages, imagePath, imageAlt, ready, datePublished }: PageMetadata): Metadata {
  const title = `${label} | Framekit Docs`;
  const url = site + route;
  const image = site + imagePath;
  const indexable = ready && docsMayBeIndexed();
  return {
    title,
    description,
    alternates: { canonical: url, ...(indexable && { languages: absoluteLocaleRoutes(site, languages) }) },
    ...(!indexable && { robots: noindex }),
    openGraph: {
      title,
      description,
      url,
      images: [{ url: image, width: 1200, height: 630, alt: imageAlt }],
      ...(datePublished ? { type: 'article', publishedTime: datePublished } : { type: 'website' }),
    },
    twitter: { card: 'summary_large_image', title, description, images: [image] },
  };
}

export function documentMetadata(doc: DocumentMeta, origin?: string, base?: string): Metadata {
  return pageMetadata({
    label: doc.title,
    description: doc.description,
    site: docsSeoSite(origin, base),
    route: documentRoute(doc),
    languages: documentRoutes(doc, documents),
    imagePath: `/social/${doc.locale}/docs/${doc.slug}.png`,
    imageAlt: doc.title,
    ready: doc.status === 'ready',
  });
}

function overviewCard(locale: Locale) {
  return {
    imagePath: `/social/${locale}/overview.png`,
    imageAlt: locale === 'ja' ? 'ドキュメント' : 'Documentation',
  };
}

export function overviewMetadata(locale: Locale, origin?: string, base?: string): Metadata {
  const card = overviewCard(locale);
  return pageMetadata({
    label: card.imageAlt,
    description: locale === 'ja' ? 'Framekit の導入、動画編集、開発のための日本語ガイドです。' : 'Build and inspect video editing workflows with Framekit.',
    site: docsSeoSite(origin, base),
    route: `/${locale}/`,
    languages: overviewRoutes(),
    ready: true,
    ...card,
  });
}

const indexCopy = {
  en: {
    blog: { label: 'Blog', description: 'Read practical articles about planning and verifying AI-assisted video edits with Framekit.' },
    tutorials: { label: 'Tutorials', description: 'Follow a verified Framekit workflow from setup to an independently checked result.' },
  },
  ja: {
    blog: { label: '記事', description: 'Framekit を使った AI 動画編集の計画と検証に関する記事です。' },
    tutorials: { label: 'チュートリアル', description: 'Framekit のセットアップから動画編集の結果を検証するまでの手順を紹介します。' },
  },
};

export function editorialIndexMetadata(locale: Locale, section: EditorialSection): Metadata {
  const languages = editorialIndexRoutes(documents, articles, section);
  return pageMetadata({
    ...indexCopy[locale][section],
    site: docsSeoSite(),
    route: editorialIndexRoute(locale, section),
    languages,
    ready: Boolean(languages[locale]),
    ...overviewCard(locale),
  });
}

export function articleMetadata(article: Article): Metadata {
  return pageMetadata({
    label: article.title,
    description: article.description,
    site: docsSeoSite(),
    route: articleRoute(article),
    languages: articleRoutes(article, articles),
    ready: article.status === 'ready',
    datePublished: article.date,
    ...overviewCard(article.locale),
  });
}

export function articleJsonLd(article: Article) {
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: article.title,
    description: article.description,
    datePublished: article.date,
    inLanguage: article.locale,
    mainEntityOfPage: docsSeoSite() + articleRoute(article),
  }).replace(/</g, '\\u003c');
}

export function redirectMetadata(route: string): Metadata {
  return { robots: noindex, alternates: { canonical: docsSeoSite() + route } };
}
