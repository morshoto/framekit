import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { XMLParser } from 'fast-xml-parser';
import { documents } from '../src/lib/docs/source.ts';
import { articles, articleRoute } from '../src/lib/editorial.ts';

const base = process.env.DOCS_BASE_PATH || '';
const origin = process.env.DOCS_SITE_ORIGIN || 'https://morshoto.github.io';
const beta = process.env.DOCS_NOINDEX === '1';
const site = new URL(base || '/', origin).href.replace(/\/$/, '');
const url = route => site + route;
const meta = (page, attribute, key) => page.querySelector(`meta[${attribute}="${key}"]`)?.content;
const canonical = page => page.querySelector('link[rel="canonical"]')?.getAttribute('href');
const alternates = page => Object.fromEntries(
  [...page.querySelectorAll('link[rel="alternate"][hreflang]')].map(link => [link.hreflang, link.getAttribute('href')]),
);
const noindex = page => meta(page, 'name', 'robots')?.split(/,\s*/).includes('noindex') ?? false;

async function loadPage(route, file = `${route}index.html`) {
  const dom = new JSDOM(await readFile(`out${file}`, 'utf8'));
  const page = dom.window.document;
  const data = {
    canonical: canonical(page),
    alternates: alternates(page),
    noindex: noindex(page),
    language: page.documentElement.lang,
    title: page.title,
    description: meta(page, 'name', 'description'),
    og: Object.fromEntries(['title', 'description', 'url', 'type', 'image'].map(key => [key, meta(page, 'property', `og:${key}`)])),
    articles: [...page.querySelectorAll('script[type="application/ld+json"]')].map(script => JSON.parse(script.textContent)),
    links: [...page.querySelectorAll('main a[href]')].map(link => link.getAttribute('href')),
    video: page.querySelector('main iframe')?.getAttribute('src'),
  };
  dom.window.close();
  return data;
}

test('matches the sitemap to canonical, crawlable HTML and reciprocal locale metadata', async () => {
  const xml = await readFile('out/sitemap.xml', 'utf8');
  const { urlset } = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    isArray: name => name === 'url' || name === 'xhtml:link',
  }).parse(xml);
  const entries = urlset.url ?? [];
  const published = articles.filter(article => article.status === 'ready');
  const overview = ['/en/', '/ja/'];
  const indices = overview.flatMap(route => {
    const locale = route.split('/')[1];
    return [
      ...((documents.some(doc => doc.locale === locale && doc.slug === 'your-first-video' && doc.status === 'ready') ||
        published.some(article => article.locale === locale && article.kind === 'tutorial')) ? [`${route}tutorials/`] : []),
      ...(published.some(article => article.locale === locale && article.kind === 'article') ? [`${route}blog/`] : []),
    ];
  });
  const docs = documents.filter(doc => doc.status === 'ready').map(doc => `/${doc.locale}/docs/${doc.slug}/`);
  const routes = [...overview, ...indices, ...published.map(articleRoute), ...docs];
  assert.deepEqual(entries.map(entry => entry.loc).sort(), beta ? [] : routes.map(url).sort());

  const pages = new Map();
  for (const route of routes) {
    const page = await loadPage(route);
    pages.set(url(route), page);
    assert.equal(page.canonical, url(route), route);
    assert.equal(page.noindex, beta, route);
    assert.equal(page.language, route.split('/')[1], route);
    assert.ok(page.title.trim(), route);
    assert.ok(page.description?.trim(), route);
    assert.equal(page.og.url, url(route), route);
    assert.ok(page.og.title && page.og.description && page.og.type && page.og.image, route);
    assert.equal(new URL(page.og.image).origin, new URL(origin).origin, route);
    assert.equal((await readFile(`out${new URL(page.og.image).pathname.slice(base.length)}`)).subarray(1, 4).toString(), 'PNG', route);
    const contentPath = route.slice(route.indexOf('/', 1));
    const equivalents = routes.filter(candidate => candidate.slice(candidate.indexOf('/', 1)) === contentPath);
    const expectedAlternates = Object.fromEntries(equivalents.map(candidate => [candidate.split('/')[1], url(candidate)]));
    assert.deepEqual(page.alternates, beta ? {} : expectedAlternates, route);
  }
  for (const entry of entries) {
    const page = pages.get(entry.loc);
    const languages = Object.fromEntries((entry['xhtml:link'] ?? []).map(link => [link.hreflang, link.href]));
    assert.deepEqual(page.alternates, languages, entry.loc);
    if (Object.keys(languages).length) assert.equal(languages[page.language], entry.loc);
    for (const [lang, alternate] of Object.entries(languages)) {
      const translation = pages.get(alternate);
      assert.equal(translation?.language, lang, alternate);
      assert.deepEqual(translation.alternates, languages, alternate);
    }
  }

  const listings = overview.flatMap(route => [`${route}blog/`, `${route}tutorials/`]);
  for (const route of listings.filter(route => !routes.includes(route))) {
    const page = await loadPage(route);
    assert.equal(page.canonical, url(route), route);
    assert.equal(page.noindex, true, route);
    assert.deepEqual(page.alternates, {}, route);
  }
  for (const [route, target] of [['/', '/en/'], ['/en/docs/', '/en/docs/introduction/']]) {
    const page = await loadPage(route);
    assert.equal(page.noindex, true, route);
    assert.equal(page.canonical, url(target), route);
    assert.deepEqual(page.alternates, {}, route);
  }
  for (const doc of documents.filter(doc => doc.status === 'draft')) {
    const route = `/${doc.locale}/docs/${doc.slug}/`;
    const page = await loadPage(route);
    assert.equal(page.noindex, true, route);
    assert.deepEqual(page.alternates, {}, route);
  }
  for (const article of articles.filter(article => article.status === 'draft')) {
    await assert.rejects(readFile(`out${articleRoute(article)}index.html`), { code: 'ENOENT' });
  }
  assert.equal((await loadPage('/404.html', '/404.html')).noindex, true);
});

test('exports crawl instructions for the build host and leaves page-level noindex discoverable', async () => {
  const robots = await readFile('out/robots.txt', 'utf8');
  assert.match(robots, /^User-Agent: \*$/mi);
  assert.match(robots, /^Allow: \/$/mi);
  assert.doesNotMatch(robots, /^Disallow:/mi);
  assert.deepEqual(robots.split('\n').filter(line => line.startsWith('Sitemap:')), beta ? [] : [`Sitemap: ${url('/sitemap.xml')}`]);
});

test('published editorial pages link to maintained content and describe real articles in JSON-LD', async () => {
  const article = articles.find(entry => entry.slug === 'make-your-first-ai-edited-video');
  const route = articleRoute(article);
  const page = await loadPage(route);
  assert.equal(page.canonical, url(route));
  assert.equal(page.og.type, 'article');
  assert.ok(page.links.includes(`${base}/en/docs/your-first-video/`));
  assert.ok((await loadPage('/en/blog/')).links.includes(base + route));
  assert.ok((await loadPage('/en/tutorials/')).links.includes(`${base}/en/docs/your-first-video/`));
  assert.equal(page.video, undefined);
  assert.deepEqual(page.articles, [{
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: article.title,
    description: article.description,
    datePublished: article.date,
    inLanguage: article.locale,
    mainEntityOfPage: url(route),
  }]);
});
