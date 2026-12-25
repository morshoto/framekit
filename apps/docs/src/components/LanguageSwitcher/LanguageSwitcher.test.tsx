import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { LanguageSwitcher } from './index';
it('preserves a translated slug and labels fallback', () => { const { rerender } = render(<LanguageSwitcher locale="en" slug="introduction" />); expect(screen.getByRole('link',{name:'日本語'})).toHaveAttribute('href','/ja/docs/introduction'); rerender(<LanguageSwitcher locale="en" slug="missing" />); expect(screen.getByRole('link',{name:/fallback/})).toHaveAttribute('href','/ja?fallback=1'); });

it('shows a decorative globe in each alternate language link', () => {
  render(<LanguageSwitcher locale="ja" slug="introduction" />);
  const english = screen.getByRole('link', { name: 'English' });
  expect(english).toHaveAttribute('hreflang', 'en');
  for (const link of screen.getAllByRole('link')) {
    expect(link.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  }
});
