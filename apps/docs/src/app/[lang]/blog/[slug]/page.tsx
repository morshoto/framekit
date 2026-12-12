import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { YouTubeEmbed } from '../../../../components/YouTubeEmbed/YouTubeEmbed';
import { DocsLayout } from '../../../../components/DocsLayout';
import { articles, getPublishedArticles } from '../../../../lib/editorial';
import { getNavigationGroups } from '../../../../lib/docs/source';
import { isLocale } from '../../../../lib/i18n/locales';

type Params = Promise<{ lang: string; slug: string }>;
export function generateStaticParams() { return articles.filter(article => article.status === 'ready').map(article => ({ lang: article.locale, slug: article.slug })); }
function findArticle(lang: string, slug: string) { return isLocale(lang) ? getPublishedArticles(articles, lang).find(article => article.slug === slug) : undefined; }
export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { lang, slug } = await params; const article = findArticle(lang, slug); if (!article) return {};
  const route = `${process.env.DOCS_BASE_PATH || ''}/${lang}/blog/${slug}/`;
  return { title: `${article.title} | Framekit Docs`, description: article.description, alternates: { canonical: route }, openGraph: { type: 'article', title: article.title, description: article.description, publishedTime: article.date } };
}
export default async function ArticlePage({ params }: { params: Params }) {
  const { lang, slug } = await params; const article = findArticle(lang, slug); if (!article || !isLocale(lang)) notFound();
  const { default: Content } = await import(`../../../../../content/editorial/${lang}/${slug}.mdx`);
  return <DocsLayout locale={lang} title={article.title} description={article.description} groups={getNavigationGroups(lang)} headings={[]} activeHref={`/${lang}/blog/`}>
    <p>{article.category} · <time dateTime={article.date}>{article.date}</time> · Framekit {article.version}</p>
    {article.videoId && <YouTubeEmbed id={article.videoId} title={`${article.title} video`} />}
    <Content />
    <p><Link href={`/${lang}/blog/`}>All articles</Link></p>
  </DocsLayout>;
}
