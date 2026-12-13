import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DocsLayout } from '../../../components/DocsLayout';
import { articles, getPublishedArticles } from '../../../lib/editorial';
import { editorialIndexMetadata } from '../../../lib/docs/metadata';
import { getNavigationGroups } from '../../../lib/docs/source';
import { isLocale, locales } from '../../../lib/i18n/locales';

export async function generateMetadata({ params }: { params: Promise<{ lang: string }> }): Promise<Metadata> {
  const { lang } = await params;
  return isLocale(lang) ? editorialIndexMetadata(lang, 'blog') : {};
}

export function generateStaticParams() { return locales.map(lang => ({ lang })); }
export default async function BlogIndex({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params; if (!isLocale(lang)) notFound();
  const entries = getPublishedArticles(articles, lang).filter(article => article.kind === 'article');
  return <DocsLayout locale={lang} title={lang === 'ja' ? '記事' : 'Blog'} groups={getNavigationGroups(lang)} headings={[]} activeHref={`/${lang}/blog/`}>
    {entries.length ? <ul>{entries.map(article => <li key={article.slug}><Link href={`/${lang}/blog/${article.slug}/`}>{article.title}</Link><p>{article.description}</p><p>{article.category} · {article.date} · Framekit {article.version}</p></li>)}</ul> : <p>{lang === 'ja' ? <>記事は<Link href="/en/blog/">英語版のブログ</Link>で公開しています。</> : 'There are no published articles yet.'}</p>}
  </DocsLayout>;
}
