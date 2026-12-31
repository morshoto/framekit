import { locales } from '../src/lib/i18n/config.mjs';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { blocked, validateDeployment } from './validate-pages-deployment.mjs';

const repo = process.env.DOCS_GITHUB_REPOSITORY || 'morshoto/framekit';
const runId = process.env.DOCS_DEPLOY_RUN_ID;
const expected = process.env.DOCS_EXPECTED_SHA;
function gh(...args) {
  try { return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })); }
  catch { blocked('GitHub CLI could not read deployment evidence; check authentication and network'); }
}
if (!/^\d+$/.test(runId || '') || !/^[a-f0-9]{40}$/.test(expected || '')) blocked('set DOCS_DEPLOY_RUN_ID and a full DOCS_EXPECTED_SHA');
function currentSite() {
  const run = gh('run', 'view', runId, '--repo', repo, '--json', 'headSha,conclusion,url,workflowName,headBranch');
  const deployment = gh('api', `repos/${repo}/deployments?environment=github-pages&per_page=1`)[0];
  if (!deployment) blocked('no Pages deployment exists');
  const status = gh('api', `repos/${repo}/deployments/${deployment.id}/statuses?per_page=1`)[0];
  return validateDeployment({ repo, runId, expected, run, deployment, status });
}

const site = currentSite();
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ colorScheme: 'light', reducedMotion: 'reduce' });
  const failures = [];
  const assets = new Set();
  const output = 'artifacts/pages/' + runId;
  await mkdir(output, { recursive: true });
  const capture = name => page.screenshot({ path: `${output}/${name}.png` });
  page.on('pageerror', error => failures.push(error.message));
  page.on('console', message => { if (message.type() === 'error') failures.push(message.text()); });
  page.on('requestfailed', request => {
    if (request.url().startsWith(site.href) && request.failure()?.errorText !== 'net::ERR_ABORTED') failures.push(request.url());
  });
  page.on('response', response => {
    if (!response.url().startsWith(site.href)) return;
    if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`);
    if (!response.ok()) return;
    assets.add(response.request().resourceType());
    if (response.url().includes('/pagefind/')) {
      if (response.url().includes('/index/')) assets.add('search index');
      if (response.url().includes('/fragment/')) assets.add('search fragment');
    }
  });

  const home = await page.goto(site.href, { waitUntil: 'networkidle' });
  console.log(new Date().toISOString(), browser.version(), site.href, home?.status());
  if (!home?.ok()) blocked('landing page unavailable');
  await capture('landing');
  // Headless Chromium may not request the tab icon on its own.
  const icon = await page.locator('link[rel~="icon"]').first().evaluate(link => link.href);
  if (!icon.startsWith(site.href)) blocked('favicon outside the deployed project');
  await page.evaluate(async url => {
    const image = new Image();
    image.src = url;
    await image.decode();
  }, icon);
  const session = await page.context().newCDPSession(page);
  await session.send('Network.setCacheDisabled', { cacheDisabled: true });
  for (const locale of locales) {
    const article = new URL(`${locale}/docs/introduction/`, site).href;
    const installation = new URL(`${locale}/docs/installation/`, site).href;
    async function verifyArticle(url, response) {
      if (!response?.ok() || page.url() !== url || await page.locator('html').getAttribute('lang') !== locale
          || !(await page.getByRole('main').getByRole('heading', { level: 1 }).innerText()).trim()) blocked(`invalid article at ${url}`);
    }
    await verifyArticle(article, await page.goto(article, { waitUntil: 'networkidle' }));
    await verifyArticle(article, await page.reload({ waitUntil: 'networkidle' }));
    await page.getByRole('button', { name: /^Search docs/ }).click();
    await page.getByRole('combobox').fill(locale === 'ja' ? 'インストール' : 'installation');
    const result = page.locator(`[role=option][href*="/${locale}/docs/installation/"]`).first();
    await result.waitFor();
    await capture(locale + '-search');
    await result.click();
    await page.waitForURL(installation);
    await verifyArticle(installation, await page.reload({ waitUntil: 'networkidle' }));
    console.log(locale, article, installation);
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await page.locator('html[data-theme=dark]').waitFor();
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('dialog', { name: 'Documentation navigation' }).waitFor();
  await capture('mobile-dark-navigation');
  for (const type of ['stylesheet', 'script', 'image', 'search index', 'search fragment']) {
    if (!assets.has(type)) failures.push(`no successful ${type} response`);
  }
  if (failures.length) blocked(`site errors: ${failures.join('; ')}`);
  currentSite();
  console.log(`PASS ${expected} https://github.com/${repo}/actions/runs/${runId} ${site.href} ${output}`);
} finally { await browser.close(); }
