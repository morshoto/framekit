import { documents } from '../lib/docs/source';
import { docsMayBeIndexed, docsSeoSite } from '../lib/docs/seo-routes';
import { sitemapEntries } from '../lib/docs/sitemap';

export const dynamic = 'force-static';
export default function sitemap() {
  return sitemapEntries(documents, docsSeoSite(), docsMayBeIndexed());
}
