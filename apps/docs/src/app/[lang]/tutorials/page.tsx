import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DocsLayout } from '../../../components/DocsLayout';
import { articles, getPublishedArticles, articleRoute } from '../../../lib/editorial';
import { getNavigationGroups } from '../../../lib/docs/source';
import { isLocale, locales } from '../../../lib/i18n/locales';

export function generateStaticParams() { return locales.map(lang => ({ lang })); }
export default async function Tutorials({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params; if (!isLocale(lang)) notFound();
  return <DocsLayout locale={lang} title={lang === 'ja' ? 'チュートリアル' : 'Tutorials'} groups={getNavigationGroups(lang)} headings={[]} activeHref={`/${lang}/tutorials/`}>
    <p>{lang === 'ja' ? '検証済みの手順は英語で公開しています。' : 'Follow a verified workflow from setup to an independently checked result.'}</p>
    <ul>{getPublishedArticles(articles, lang).filter(article => article.kind === 'tutorial').map(article => <li key={article.slug}><Link href={articleRoute(article)}>{article.title}</Link> — {article.description}</li>)}<li><Link href="/en/docs/your-first-video/">Your First Video</Link> — a disposable headless editing example and an interview walkthrough.</li></ul>
  </DocsLayout>;
}
