import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { redirectMetadata } from '../../../lib/docs/metadata';

export function generateStaticParams() { return [{ lang: 'en' }]; }
export const metadata: Metadata = redirectMetadata('/en/docs/introduction/');
export default async function DocsIndex({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params;
  if (lang !== 'en') notFound();
  const destination = `${process.env.DOCS_BASE_PATH || ''}/en/docs/introduction/`;
  return <><meta httpEquiv="refresh" content={`0;url=${destination}`} /><p>Redirecting to <a href={destination}>Introduction</a>.</p></>;
}
