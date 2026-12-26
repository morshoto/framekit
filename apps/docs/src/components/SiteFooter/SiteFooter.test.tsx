import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import packageInfo from '../../../../../package.json';
import { SiteFooter } from './index';

it.each([
  { locale: 'en', navigation: 'Footer navigation', installation: 'Installation', quickStart: 'Quick Start' },
  { locale: 'ja', navigation: 'フッターナビゲーション', installation: 'インストール', quickStart: 'クイックスタート' },
] as const)('links to documentation in $locale and shows the installed version', ({
  locale, navigation, installation, quickStart,
}) => {
  render(<SiteFooter locale={locale} />);

  const links = within(screen.getByRole('navigation', { name: navigation }));
  expect(links.getByRole('link', { name: installation })).toHaveAttribute('href', `/${locale}/docs/installation`);
  expect(links.getByRole('link', { name: quickStart })).toHaveAttribute('href', `/${locale}/docs/quick-start`);
  expect(links.getByRole('link', { name: 'Releases' })).toHaveAttribute('href', 'https://github.com/morshoto/framekit/releases');
  expect(screen.getByRole('link', { name: `${locale === 'ja' ? 'コアコード' : 'Core code'} · ${packageInfo.license}` }))
    .toHaveAttribute('href', 'https://github.com/morshoto/framekit/blob/main/NOTICE');
  expect(screen.getByText(`Framekit v${packageInfo.version}`, { exact: false })).toBeVisible();
});
