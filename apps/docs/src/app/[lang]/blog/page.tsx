import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DocsLayout } from '../../../components/DocsLayout';
import { articles, getPublishedArticles } from '../../../lib/editorial';
import { getNavigationGroups } from '../../../lib/docs/source';
import { isLocale, locales } from '../../../lib/i18n/locales';

export function generateStaticParams() { return locales.map(lang => ({ lang })); }
export default async function BlogIndex({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params; if (!isLocale(lang)) notFound();
  const entries = getPublishedArticles(articles, lang).filter(article => article.kind === 'article');
  return <DocsLayout locale={lang} title={lang === 'ja' ? '記事' : 'Blog'} groups={getNavigationGroups(lang)} headings={[]} activeHref={`/${lang}/blog/`}>
    {entries.length ? <ul>{entries.map(article => <li key={article.slug}><Link href={`/${lang}/blog/${article.slug}/`}>{article.title}</Link><p>{article.description}</p><p>{article.category} · {article.date} · Framekit {article.version}</p></li>)}</ul> : <p>Articles are currently available in <Link href="/en/blog/">English</Link>.</p>}
  </DocsLayout>;
}
