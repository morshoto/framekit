import { test, expect } from './fixture.mjs';

for (const theme of ['light', 'dark']) {
  test(`snippet keyboard copy, denial and scrolling in ${theme} mode`, async ({ page, site, browserName }, info) => {
    await page.addInitScript(mode => {
      localStorage.setItem('framekit-docs-theme', mode);
      const writes = [];
      Object.defineProperty(navigator, 'clipboard', { value: {
        async writeText(text) {
          writes.push(text);
          if (writes.length === 1) throw new DOMException('Denied', 'NotAllowedError');
        },
        async readText() { return writes.at(-1); },
      } });
    }, theme);

    await page.goto(`${site}/en/docs/getting-started/`, { waitUntil: 'networkidle' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const regions = page.getByRole('region', { name: 'Code snippet' });
    const command = regions.filter({ hasText: 'smoke:fixture-mcp' });
    const block = command.locator('..');
    await expect(block.getByText('Terminal', { exact: true })).toBeVisible();
    const copy = block.getByRole('button', { name: 'Copy code' });
    await command.focus();
    // WebKit uses Option-Tab to include buttons in keyboard navigation on macOS.
    await page.keyboard.press(browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Shift+Tab' : 'Shift+Tab');
    await expect(copy).toBeFocused();
    await expect(copy).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Enter');
    await expect(block.getByRole('status')).toHaveText('Copy unavailable');
    await expect(block.getByRole('status')).toBeVisible();
    await block.screenshot({ path: info.outputPath('denied.png') });
    await info.attach('denied', { path: info.outputPath('denied.png'), contentType: 'image/png' });
    await page.keyboard.press('Space');
    await expect(block.getByRole('status')).toHaveText('Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await command.locator('code').textContent());

    const config = regions.filter({ hasText: 'FRAMEKIT_STATE_DIR' });
    await config.focus();
    if (page.viewportSize().width < 500) {
      expect(await config.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
      // iOS WebKit does not map arrow keys to horizontal scrolling.
      if (browserName === 'webkit' && info.project.use.isMobile) {
        await config.evaluate(el => el.scrollBy(48, 0));
      } else {
        await page.keyboard.press('ArrowRight');
      }
      await expect.poll(() => config.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await config.locator('..').screenshot({ path: info.outputPath('config.png') });
    await info.attach('config', { path: info.outputPath('config.png'), contentType: 'image/png' });
  });
}
