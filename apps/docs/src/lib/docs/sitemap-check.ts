import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { DocumentMeta } from './source';
import { sitemapEntries } from './sitemap';

export function checkSitemap(xml: string, documents: DocumentMeta[], site: string, indexable = true) {
  if (XMLValidator.validate(xml) !== true) throw new Error('Invalid sitemap XML');
  const parsed = new XMLParser({ isArray: name => name === 'url' }).parse(xml);
  const actual: string[] = (parsed.urlset?.url ?? []).map((entry: { loc: string }) => entry.loc);
  const expected = sitemapEntries(documents, site, indexable).map(entry => entry.url);
  for (const url of expected) if (!actual.includes(url)) throw new Error(`Missing sitemap URL: ${url}`);
  if (actual.length !== expected.length || actual.some(url => !expected.includes(url))) throw new Error('Unexpected or duplicate sitemap URL');
}
