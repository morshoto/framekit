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
  validateArticles(entries);
  return entries.filter(entry => entry.locale === locale && entry.status === 'ready');
}

export const articles: Article[] = [
  { locale: 'en', slug: 'make-your-first-ai-edited-video', title: 'How to make your first AI-edited video with Framekit', description: 'Review an AI-assisted editing plan and verify a headless video using Framekit.', kind: 'article', category: 'Getting started', date: '2026-12-12', version: '0.3.0', status: 'ready' },
];
export function editorialNavigation(locale: Locale) {
  return [
    { title: locale === 'ja' ? 'チュートリアル' : 'Tutorials', href: `/${locale}/tutorials/` },
    { title: locale === 'ja' ? '記事' : 'Blog', href: `/${locale}/blog/` },
  ];
}

export function articleRoute(entry: Article): string { return `/${entry.locale}/${entry.kind === 'tutorial' ? 'tutorials' : 'blog'}/${entry.slug}/`; }
export function validateArticles(entries: Article[]): void {
  const routes = new Set<string>();
  for (const entry of entries) {
    validateArticle(entry);
    const route = `${entry.locale}/${entry.slug}`;
    if (routes.has(route)) throw new Error(`Duplicate editorial route: ${route}`);
    routes.add(route);
  }
}
export function editorialRoutes(entries: Article[]): string[] {
  validateArticles(entries);
  return entries.filter(entry => entry.status === 'ready').map(articleRoute);
}
