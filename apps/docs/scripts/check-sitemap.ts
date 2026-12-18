import { readFileSync } from 'node:fs';
import { documents } from '../src/lib/docs/source';
import { checkSitemap } from '../src/lib/docs/sitemap-check';
import { docsMayBeIndexed, docsSeoSite } from '../src/lib/docs/seo-routes';

const site = docsSeoSite();
const indexable = docsMayBeIndexed();
checkSitemap(readFileSync('out/sitemap.xml', 'utf8'), documents, site, indexable);
const robots = readFileSync('out/robots.txt', 'utf8');
const advertisedSitemap = robots.split(/\r?\n/).filter(line => line.startsWith('Sitemap:'));
if (advertisedSitemap.join('\n') !== (indexable ? `Sitemap: ${site}/sitemap.xml` : '')) {
  throw new Error('Robots sitemap directive does not match the build settings');
}
console.log('Sitemap and robots.txt match the documentation registry.');
