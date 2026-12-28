import { docsMayBeIndexed, docsSeoSite } from '../lib/docs/seo-routes';
import { robotsContent } from '../lib/docs/sitemap';

export const dynamic = 'force-static';
export default function robots() {
  return robotsContent(docsSeoSite(), docsMayBeIndexed());
}
