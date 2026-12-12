import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { YouTubeEmbed } from '../../../../components/YouTubeEmbed/YouTubeEmbed';
import { DocsLayout } from '../../../../components/DocsLayout';
import { articles, getPublishedArticles } from '../../../../lib/editorial';
import { articleJsonLd, articleMetadata } from '../../../../lib/docs/metadata';
import { getNavigationGroups } from '../../../../lib/docs/source';
import { isLocale } from '../../../../lib/i18n/locales';

type Params = Promise<{ lang: string; section: string; slug: string }>;
export function generateStaticParams() { return articles.filter(article => article.status === 'ready').map(article => ({ lang: article.locale, section: article.kind === 'tutorial' ? 'tutorials' : 'blog', slug: article.slug })); }
function findArticle(lang: string, section: string, slug: string) { return isLocale(lang) ? getPublishedArticles(articles, lang).find(article => article.slug === slug && section === (article.kind === 'tutorial' ? 'tutorials' : 'blog')) : undefined; }
export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { lang, section, slug } = await params; const article = findArticle(lang, section, slug); if (!article) return {};
  return articleMetadata(article);
}
export default async function ArticlePage({ params }: { params: Params }) {
  const { lang, section, slug } = await params; const article = findArticle(lang, section, slug); if (!article || !isLocale(lang)) notFound();
  const { default: Content } = await import(`../../../../../content/editorial/${lang}/${slug}.mdx`);
  return <DocsLayout locale={lang} title={article.title} description={article.description} groups={getNavigationGroups(lang)} headings={[]} activeHref={`/${lang}/${section}/`}>
    <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: articleJsonLd(article) }} />
    <p>{article.category} · <time dateTime={article.date}>{article.date}</time> · Framekit {article.version}</p>
    {article.videoId && <YouTubeEmbed id={article.videoId} title={`${article.title} video`} />}
    <Content />
    <p><Link href={`/${lang}/${section}/`}>{section === 'blog' ? 'All articles' : 'All tutorials'}</Link></p>
  </DocsLayout>;
}
