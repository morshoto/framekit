import { locales } from '../src/lib/i18n/config.mjs';
import { test, expect } from './fixture.mjs';
import AxeBuilder from '@axe-core/playwright';

test('landing and localized articles load with healthy assets', async ({ page, site }) => {
  const failures = [];
  page.on('pageerror', error => failures.push(error.message));
  page.on('response', response => { if (response.url().startsWith(site + '/') && response.status() >= 400) failures.push(`${response.status()} ${response.url()}`); });
  await page.goto(`${site}/`, { waitUntil: 'networkidle' });
  await expect(page.getByRole('main')).toHaveCount(1);
  await expect(page.getByRole('contentinfo').getByRole('link', { name: 'GitHub', exact: true })).toBeVisible();
  for (const locale of locales) {
    await page.goto(`${site}/${locale}/docs/introduction/`, { waitUntil: 'networkidle' });
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(page.getByRole('main')).toHaveCount(1);
    await page.reload({ waitUntil: 'networkidle' });
  }
  expect(failures).toEqual([]);
});

test('localized navigation and search work', async ({ page, site }) => {
  await page.goto(`${site}/en/docs/introduction/`);
  await page.getByRole('link', { name: '日本語' }).click();
  await expect(page).toHaveURL(/\/ja\/docs\/introduction\/$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await expect(page.getByRole('button', { name: /^Search docs/ })).toBeEnabled();
  await page.keyboard.press('ControlOrMeta+k');
  const dialog = page.getByRole('dialog', { name: 'Search documentation' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('combobox').fill('インストール');
  await expect(dialog.locator('[role=option][href*="/ja/docs/installation/"]').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/\/en\/docs\/introduction\/$/);
  await page.goForward();
  await expect(page).toHaveURL(/\/ja\/docs\/introduction\/$/);
});

test('layouts do not overflow at viewport and breakpoint edges', async ({ page, site }) => {
  for (const width of [320, 375, 393, 767, 768, 769, 1024, 1199, 1200, 1201, 1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${site}/en/docs/getting-started/`, { waitUntil: 'networkidle' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `overflow at ${width}px`).toBe(true);
  }
});

test('navigation drawer and search dialog have no axe violations', async ({ page, site }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto(`${site}/en/docs/introduction/`);
  const trigger = page.getByRole('button', { name: 'Open navigation' });
  await trigger.click();
  const drawer = page.getByRole('dialog', { name: 'Documentation navigation' });
  await expect(drawer).toBeVisible();
  expect((await new AxeBuilder({ page }).include('[role=dialog]').analyze()).violations).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.getByRole('button', { name: /^Search docs/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Search documentation' });
  await expect(dialog).toBeVisible();
  expect((await new AxeBuilder({ page }).include('[role=dialog]').analyze()).violations).toEqual([]);
});

test('static content works with JavaScript disabled and missing routes return 404', async ({ browser, site }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto(`${site}/en/docs/introduction/`);
  await expect(page.getByRole('button', { name: /^Search docs/ })).toBeDisabled();
  await expect(page.getByRole('heading', { name: 'What is Framekit?' })).toBeVisible();
  await page.getByRole('main').getByRole('link', { name: 'Develop Framekit', exact: true }).click();
  await expect(page).toHaveURL(/\/en\/docs\/getting-started\/$/);
  await expect(page.getByRole('heading', { name: 'Fixture setup', level: 1 })).toBeVisible();
  const response = await page.goto(`${site}/en/docs/not-real/`);
  expect(response.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await context.close();
});

test('missing routes keep chrome, the chosen theme, and recovery paths', async ({ page, site, isMobile }) => {
  const failures = [];
  page.on('pageerror', error => failures.push(error.message));
  await page.goto(`${site}/en/docs/introduction/`);
  await page.evaluate(() => localStorage.setItem('framekit-docs-theme', 'dark'));
  const response = await page.goto(`${site}/definitely-not-a-page/`, { waitUntil: 'networkidle' });
  expect(response.status()).toBe(404);
  await expect(page).toHaveTitle('Page not found | Framekit Docs');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const header = page.getByRole('banner');
  await expect(header.getByRole('link', { name: /Framekit/ })).toBeVisible();
  if (!isMobile) await expect(header.getByRole('link', { name: 'GitHub' })).toBeVisible();
  await expect(header.getByRole('button', { name: 'Switch to light theme' })).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await page.getByRole('main').getByRole('button', { name: 'Search the documentation' }).click();
  const dialog = page.getByRole('dialog', { name: 'Search documentation' });
  await dialog.getByRole('combobox').fill('install');
  await expect(dialog.locator('[role=option][href*="/en/docs/installation/"]').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('list', { name: 'Suggested pages' }).getByRole('link', { name: /Quick Start/ }).click();
  await expect(page).toHaveURL(/\/en\/docs\/quick-start\/$/);
  expect(failures).toEqual([]);
});

test('article navigation, anchors, pager, and history', async ({ page, site }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${site}/en/docs/introduction/`);
  await page.getByRole('navigation', { name: 'On this page' }).getByRole('link', { name: 'Choose a path' }).click();
  await expect(page).toHaveURL(/#choose-a-path$/);
  await page.getByRole('navigation', { name: 'Page navigation' }).getByRole('link', { name: /Next:/ }).click();
  await expect(page).toHaveURL(/\/en\/docs\/installation\/$/);
  await expect(page.getByRole('heading', { name: 'Installation', level: 1 })).toBeVisible();
  await page.getByRole('navigation', { name: 'Page navigation' }).getByRole('link', { name: /Previous:/ }).click();
  await expect(page).toHaveURL(/\/en\/docs\/introduction\/$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/en\/docs\/installation\/$/);
});

test('mobile contents jumps below the sticky header', async ({ page, site }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${site}/en/docs/installation/`);

  const contents = page.getByRole('navigation', { name: 'On this page' });
  await expect(contents).toBeHidden();
  await page.getByText('On this page', { exact: true }).filter({ visible: true }).click();
  const link = contents.getByRole('link', { name: 'Install the Codex plugin' });
  await link.click();
  await expect(page).toHaveURL(/#install-the-codex-plugin$/);

  const heading = page.locator('#install-the-codex-plugin');
  const header = page.getByRole('banner');
  await expect.poll(async () => {
    const target = await heading.boundingBox();
    const banner = await header.boundingBox();
    return target.y - (banner.y + banner.height);
  }).toBeGreaterThanOrEqual(0);
});

test('theme persists and reduced motion is respected', async ({ page, site }) => {
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.goto(`${site}/en/docs/introduction/`);
  await expect(page.getByRole('button', { name: 'Switch to light theme' })).toBeVisible();
  await page.getByRole('button', { name: 'Switch to light theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
});

test('blocked search assets leave static navigation usable', async ({ page, site }) => {
  await page.route('**/pagefind/**', route => route.abort());
  await page.goto(`${site}/en/docs/introduction/`);
  await page.getByRole('button', { name: /^Search docs/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Search documentation' });
  await dialog.getByRole('combobox').fill('local-first');
  await expect(dialog.getByRole('link', { name: 'Browse docs' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('main')).toBeVisible();
});

test('capture representative layouts for visual review', async ({ page, site }, info) => {
  test.skip(info.project.name !== 'chromium', 'one deterministic visual reference per profile');
  const capture = async name => info.attach(name, { body: await page.screenshot({ animations: 'disabled', fullPage: true }), contentType: 'image/png' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${site}/`, { waitUntil: 'networkidle' }); await capture('landing');
  await page.goto(`${site}/en/docs/introduction/`, { waitUntil: 'networkidle' }); await capture('article-desktop');
  await page.setViewportSize({ width: 1024, height: 900 }); await capture('article-tablet');
  await page.setViewportSize({ width: 375, height: 800 }); await capture('article-mobile');
  await page.getByRole('button', { name: 'Open navigation' }).click(); await capture('mobile-navigation');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^Search docs/ }).click(); await capture('search-open');
  await page.getByRole('combobox').fill('local-first'); await expect(page.getByRole('option').first()).toBeVisible(); await capture('search-results');
  await page.getByRole('combobox').fill('unlikely-fixture-query-zzzz'); await expect(page.getByText('No results found')).toBeVisible(); await capture('search-empty');
  await page.keyboard.press('Escape'); await page.emulateMedia({ colorScheme: 'dark' }); await capture('dark-mode');
  await page.goto(`${site}/missing-route/`); await capture('not-found');
});

test('mobile drawer closes by button, backdrop, and navigation', async ({ page, site }, info) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto(`${site}/en/docs/introduction/`);
  const open = page.getByRole('button', { name: 'Open navigation' });
  const dialog = page.getByRole('dialog', { name: 'Documentation navigation' });
  const activate = async locator => info.project.name.startsWith('mobile-') ? locator.tap() : locator.click();
  await activate(open); await expect(dialog).toBeVisible();
  expect(await page.evaluate(() => document.body.style.overflow)).toBe('hidden');
  await activate(dialog.getByRole('button', { name: 'Close navigation' })); await expect(dialog).toHaveCount(0);
  await activate(open); await page.mouse.click(370, 400); await expect(dialog).toHaveCount(0);
  await activate(open); await activate(dialog.getByRole('link', { name: 'Fixture setup' }));
  await expect(dialog).toHaveCount(0); await expect(page).toHaveURL(/\/en\/docs\/getting-started\/$/);
  expect(await page.evaluate(() => document.body.style.overflow)).toBe('');
});

test('search results open the correct localized articles', async ({ page, site }) => {
  for (const [locale, query, title, slug] of [
    ['en', 'local-first', 'Introduction', 'introduction'],
    ['ja', 'HEADLESS_UNDO_UNVERIFIED', 'エラーリファレンス', 'error-reference'],
  ]) {
    await page.goto(`${site}/${locale}/`);
    const trigger = page.getByRole('button', { name: /^Search docs/ });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Search documentation' });
    await dialog.getByRole('combobox').fill(query);
    await expect(dialog.getByRole('option').first()).toBeVisible();
    await dialog.getByRole('option').filter({ hasText: title }).first().click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/docs/${slug}/`));
    await page.reload(); await expect(page.locator('html')).toHaveAttribute('lang', locale);
  }
});

test('representative pages have no axe violations', async ({ page, site }) => {
  await page.goto(`${site}/en/docs/introduction/`, { waitUntil: 'networkidle' });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});

test('mobile controls meet minimum touch size and article assets load', async ({ page, site }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto(`${site}/en/docs/introduction/`, { waitUntil: 'networkidle' });
  for (const name of ['Open navigation', /^Search docs/]) {
    const box = await page.getByRole('button', { name }).boundingBox();
    expect(box, `${name} must be visible`).not.toBeNull();
    expect(box.width, `${name} width`).toBeGreaterThanOrEqual(44);
    expect(box.height, `${name} height`).toBeGreaterThanOrEqual(44);
  }
  await expect(page.getByRole('heading', { name: 'What is Framekit?' })).toBeVisible();
  await expect(page.getByRole('main').getByRole('link', { name: 'Edit local media' })).toHaveAttribute('href', /headless-editing/);
});


test('keyboard search traps focus and returns it to the trigger', async ({ page, site }) => {
  await page.goto(`${site}/en/docs/introduction/`);
  const trigger = page.getByRole('button', { name: /^Search docs/ });
  await expect(trigger).toBeEnabled();
  await trigger.focus();
  await page.keyboard.press('ControlOrMeta+k');
  const dialog = page.getByRole('dialog', { name: 'Search documentation' });
  const input = dialog.getByRole('combobox');
  const close = dialog.getByRole('button', { name: 'Close search' });
  await expect(input).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(input).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('landing offers distinct paths and Japanese pages show translated content', async ({ page, site }) => {
  await page.goto(`${site}/`);
  await expect(page.getByRole('link', { name: 'Install Framekit' })).toHaveAttribute('href', /\/en\/docs\/installation\/$/);
  for (const text of ['Work with a Framekit project', 'Check handoff limits', 'Become a contributor']) await expect(page.getByRole('link', { name: new RegExp(text) })).toBeVisible();
  await page.goto(`${site}/en/docs/quick-start/`);
  await expect(page.getByText('Use Framekit to check the connection status', { exact: false })).toBeVisible();
  await page.getByRole('link', { name: '日本語' }).click();
  await expect(page.getByRole('heading', { name: '1. 接続を確認する' })).toBeVisible();
  await page.goto(`${site}/ja/`);
  await expect(page.getByRole('link', { name: 'インストール手順' })).toBeVisible();
});

test('landing paths remain readable on narrow screens', async ({ page, site }) => {
  for (const width of [320, 375, 768, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${site}/`, { waitUntil: 'networkidle' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `landing overflow at ${width}px`).toBe(true);
    await expect(page.getByRole('link', { name: 'Install Framekit' })).toBeVisible();
    await expect(page.getByRole('link', { name: /Work with a Framekit project/ })).toBeVisible();
  }
});

test('localized GitHub star CTA is accessible, keyboard focusable, and works without JavaScript', async ({ page, browser, site }) => {
  await page.goto(`${site}/en/docs/introduction/`, { waitUntil: 'networkidle' });
  const enRegion = page.getByRole('region', { name: 'Support Framekit on GitHub' });
  await expect(enRegion).toBeVisible();
  const enLink = enRegion.getByRole('link', { name: 'Star on GitHub (opens in a new tab)' });
  await expect(enLink).toHaveAttribute('href', 'https://github.com/morshoto/framekit');
  await expect(enLink).toHaveAttribute('target', '_blank');
  await expect(enLink).toHaveAttribute('rel', 'noopener noreferrer');
  await enLink.focus();
  await expect(enLink).toBeFocused();

  await page.goto(`${site}/ja/docs/introduction/`, { waitUntil: 'networkidle' });
  const jaRegion = page.getByRole('region', { name: 'GitHub で Framekit を応援する' });
  await expect(jaRegion).toBeVisible();
  const jaLink = jaRegion.getByRole('link', { name: 'GitHub でスターを付ける（新しいタブで開きます）' });
  await expect(jaLink).toHaveAttribute('href', 'https://github.com/morshoto/framekit');
  expect(
    (await new AxeBuilder({ page }).include('section[aria-label="GitHub で Framekit を応援する"]').analyze()).violations,
  ).toEqual([]);

  const context = await browser.newContext({ javaScriptEnabled: false });
  const staticPage = await context.newPage();
  try {
    await staticPage.goto(`${site}/en/docs/introduction/`);
    await expect(
      staticPage.getByRole('region', { name: 'Support Framekit on GitHub' }).getByRole('link', { name: /Star on GitHub/ }),
    ).toHaveAttribute('href', 'https://github.com/morshoto/framekit');
  } finally {
    await context.close();
  }
});

test('tutorial and blog discovery link to verified content on mobile', async ({ page, site }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto(`${site}/en/docs/introduction/`);
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('dialog', { name: 'Documentation navigation' }).getByRole('link', { name: 'Blog' }).click();
  await expect(page).toHaveURL(/\/en\/blog\/$/);
  await page.getByRole('link', { name: /How to make your first AI-edited video/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('AI-edited video');
  await expect(page.getByRole('link', { name: 'Your First Video' }).first()).toBeVisible();
  await expect(page.getByRole('region', { name: 'Support Framekit on GitHub' }).getByRole('link', { name: /Star on GitHub/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('button', { name: /^Search docs/ }).click();
  await page.getByRole('combobox').fill('AI-edited video');
  await expect(page.locator('[role=option][href*="/en/blog/make-your-first-ai-edited-video/"]').first()).toBeVisible();
});
