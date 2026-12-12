import type { Locale } from './i18n/locales';

export interface Article {
  locale: Locale;
  slug: string;
  title: string;
  description: string;
  kind: 'article' | 'tutorial';
  category: string;
  date: string;
  version: string;
  status: 'draft' | 'ready';
  videoId?: string;
}

export function validateArticle(article: Article): void {
  const date = new Date(`${article.date}T00:00:00Z`);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(article.slug) || !['en', 'ja'].includes(article.locale) || !['article', 'tutorial'].includes(article.kind) || !['draft', 'ready'].includes(article.status) || !article.title.trim() || !article.description.trim() || !article.category.trim() || !article.version.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(article.date) || Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== article.date || (article.videoId !== undefined && !/^[\w-]{11}$/.test(article.videoId))) throw new Error(`Invalid editorial metadata: ${article.slug}`);
}

export function getPublishedArticles(entries: Article[], locale: Locale): Article[] {
  entries.forEach(validateArticle);
  return entries.filter(entry => entry.locale === locale && entry.status === 'ready');
}
