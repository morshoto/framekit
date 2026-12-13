import AxeBuilder from '@axe-core/playwright';
import { test, expect } from './fixture.mjs';

const pages = [
  ['landing', '/'],
  ['Japanese overview', '/ja/'],
  ['English onboarding', '/en/docs/quick-start/'],
  ['Japanese onboarding', '/ja/docs/quick-start/'],
  ['tutorial', '/en/docs/your-first-video/'],
  ['error recovery', '/missing-accessibility-fixture/', 404],
];

for (const theme of ['light', 'dark']) {
  for (const [label, path, status = 200] of pages) {
    test(`${label} has no serious accessibility violations in ${theme}`, async ({ page, site }) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      await page.addInitScript(theme => localStorage.setItem('framekit-docs-theme', theme), theme);
      await page.route('**/*', route => new URL(route.request().url()).origin === new URL(site).origin
        ? route.continue() : route.abort());
      expect((await page.goto(site + path)).status()).toBe(status);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const { violations } = await new AxeBuilder({ page }).analyze();
      expect(violations.filter(({ impact }) => impact === 'critical' || impact === 'serious')).toEqual([]);
    });
  }
}

test('reduced motion shortens animations and transitions on content and pseudo-elements', async ({ page, site }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(`${site}/`);
  const heading = page.getByRole('heading', { level: 1 });
  const start = page.getByRole('link', { name: 'Try a sample edit' }).first();
  expect(await heading.evaluate(element => parseFloat(getComputedStyle(element).animationDuration))).toBeGreaterThan(0.1);
  expect(await start.evaluate(element => parseFloat(getComputedStyle(element).transitionDuration))).toBeGreaterThan(0.1);
  // Give a content pseudo-element authored motion even when the component opts out of it.
  await page.addStyleTag({ content: '#hero-title::after { content: ""; transition-duration: 0.2s; animation-duration: 0.2s; }' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const [element, pseudo] of [[heading, null], [heading, '::after'], [start, null]]) {
    const durations = await element.evaluate((node, part) => {
      const style = getComputedStyle(node, part);
      return [style.animationDuration, style.transitionDuration].flatMap(value => value.split(',').map(parseFloat));
    }, pseudo);
    expect(Math.max(...durations)).toBeLessThan(0.001);
  }
});

async function tabTo(page, locator) {
  for (let index = 0; index < 40; index += 1) {
    await page.keyboard.press('Tab');
    if (await locator.evaluate(element => element === document.activeElement)) return;
  }
  await expect(locator).toBeFocused();
}

test('keyboard users can skip the Docs navigation with a visible focus indicator', async ({ page, site }) => {
  await page.goto(`${site}/en/docs/quick-start/`);
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to main content' });
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();
  expect(await skip.evaluate(element => {
    const { opacity, clipPath, outlineStyle } = getComputedStyle(element);
    return { opacity, clipPath, outlineStyle };
  })).toEqual({ opacity: '1', clipPath: 'none', outlineStyle: 'solid' });
  await page.keyboard.press('Enter');
  const main = page.getByRole('main');
  const header = page.getByRole('banner');
  await expect(main).toBeFocused();
  await expect.poll(async () => (await main.boundingBox()).y - (await header.boundingBox()).height).toBeGreaterThanOrEqual(0);
});

test('keyboard users can activate the landing CTA', async ({ page, site }) => {
  await page.goto(`${site}/`);
  const start = page.getByRole('link', { name: 'Try a sample edit' }).first();
  await tabTo(page, start);
  expect(await start.evaluate(element => getComputedStyle(element).outlineStyle)).toBe('solid');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/en\/docs\/introduction\/#make-your-first-edit$/);
});

test('keyboard users can open and dismiss mobile Docs navigation and search', async ({ page, site }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.goto(`${site}/ja/docs/quick-start/`);
  const navigation = page.getByRole('button', { name: 'Open navigation' });
  await tabTo(page, navigation);
  await page.keyboard.press('Enter');
  const drawer = page.getByRole('dialog', { name: 'Documentation navigation' });
  await expect(drawer).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(drawer.getByRole('button', { name: 'Close navigation' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(navigation).toBeFocused();

  const search = page.getByRole('button', { name: /^Search docs/ });
  await tabTo(page, search);
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Search documentation' });
  await expect(dialog.getByRole('combobox')).toBeFocused();
  await page.keyboard.type('Framekit');
  await expect(dialog.getByRole('option').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(search).toBeFocused();

  await page.keyboard.press('Enter');
  const options = dialog.getByRole('option');
  await expect(options.nth(1)).toBeVisible();
  await page.keyboard.press('ArrowDown');
  const selected = dialog.getByRole('option', { selected: true });
  await expect(selected).toHaveAttribute('id', 'search-result-1');
  const searchDestination = new URL(await selected.getAttribute('href'), page.url());
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(searchDestination.toString());

  await tabTo(page, navigation);
  await page.keyboard.press('Enter');
  const install = drawer.getByRole('link', { name: 'インストール', exact: true });
  await tabTo(page, install);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/ja\/docs\/installation\/$/);
});
