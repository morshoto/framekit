import { afterEach, expect, it } from 'vitest';
import { THEME_STORAGE_KEY, themeScript } from './theme-script';

afterEach(() => { localStorage.clear(); delete document.documentElement.dataset.theme; });

it('applies the stored dark or light theme before paint', () => {
  for (const theme of ['dark', 'light']) {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
    new Function(themeScript)();
    expect(document.documentElement.dataset.theme).toBe(theme);
  }
});

it('ignores missing or unknown stored values so the system preference applies', () => {
  new Function(themeScript)();
  expect(document.documentElement.dataset.theme).toBeUndefined();
  localStorage.setItem(THEME_STORAGE_KEY, 'sepia');
  new Function(themeScript)();
  expect(document.documentElement.dataset.theme).toBeUndefined();
});
