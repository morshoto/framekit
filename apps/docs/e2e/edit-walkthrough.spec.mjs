import { test, expect } from './fixture.mjs';

test('inspect the edit without sending requests to Wikimedia', async ({ page, site }) => {
  const requests = [];
  await page.route('https://upload.wikimedia.org/**', route => {
    requests.push(route.request().url());
    return route.abort();
  });
  await page.goto(site + '/en/docs/examples/');
  const pour = page.getByRole('button', {name:/03.*Pour/});
  await pour.focus();
  await page.keyboard.press('Enter');
  await expect(pour).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('slider', {name:'Playback position'})).toHaveValue('8');
  await expect(page.getByText(/261\.000–272\.000/)).toBeVisible();
  await expect(page.locator('mark').filter({hasText:'our fathers'})).toHaveText('our fathers brought forth upon this continent a new nation,');
  expect(requests).toEqual([]);
  await page.getByRole('button', {name:/Play from this shot/}).click();
  await expect(page.getByText(/Playback unavailable/)).toBeVisible();
  expect(requests).toHaveLength(1);
  await page.goto(site + '/ja/docs/examples/');
  await expect(page.getByRole('button', {name:/▶ 本編を再生/})).toBeVisible();
  await expect(page.getByRole('button', {name:/選んだフレーズ/})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
