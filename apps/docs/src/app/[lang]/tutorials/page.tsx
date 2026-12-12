import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DocsLayout } from '../../../components/DocsLayout';
import { articles, getPublishedArticles, articleRoute } from '../../../lib/editorial';
import { editorialIndexMetadata } from '../../../lib/docs/metadata';
import { documentRoute, firstVideoGuide } from '../../../lib/docs/seo-routes';
import { documents, getNavigationGroups } from '../../../lib/docs/source';
import { isLocale, locales } from '../../../lib/i18n/locales';

export async function generateMetadata({ params }: { params: Promise<{ lang: string }> }): Promise<Metadata> {
  const { lang } = await params;
  return isLocale(lang) ? editorialIndexMetadata(lang, 'tutorials') : {};
}

export function generateStaticParams() { return locales.map(lang => ({ lang })); }
export default async function Tutorials({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params; if (!isLocale(lang)) notFound();
  const guide = firstVideoGuide(documents, lang);
  const entries = getPublishedArticles(articles, lang).filter(article => article.kind === 'tutorial');
  return <DocsLayout locale={lang} title={lang === 'ja' ? 'チュートリアル' : 'Tutorials'} groups={getNavigationGroups(lang)} headings={[]} activeHref={`/${lang}/tutorials/`}>
    <p>{lang === 'ja' ? 'セットアップから結果の検証まで、Framekit の手順を紹介します。' : 'Follow a verified workflow from setup to an independently checked result.'}</p>
    {guide || entries.length ? (
      <ul>
        {entries.map(article => <li key={article.slug}><Link href={articleRoute(article)}>{article.title}</Link> — {article.description}</li>)}
        {guide && <li><Link href={documentRoute(guide)}>{guide.title}</Link> — {guide.description}</li>}
      </ul>
    ) : <p>検証済みの手順は<Link href="/en/tutorials/">英語版のチュートリアル</Link>をご覧ください。</p>}
  </DocsLayout>;
}
