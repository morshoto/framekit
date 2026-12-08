import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { SiteHeader } from './index';

it('opens navigation using the labeled control', async () => {
  document.documentElement.dataset.theme = 'light';
  const onMenu = vi.fn();
  render(<SiteHeader onMenu={onMenu} />);
  await userEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
  expect(onMenu).toHaveBeenCalledOnce();
  delete document.documentElement.dataset.theme;
});

it('renders a localized compact GitHub star CTA in the header', () => {
  const { rerender } = render(<SiteHeader onMenu={() => {}} locale="en" />);
  const englishLink = screen.getByRole('link', {
    name: 'Star Framekit on GitHub (opens in a new tab)',
  });
  expect(englishLink).toHaveAttribute('href', 'https://github.com/morshoto/framekit');
  expect(englishLink).toHaveTextContent(/Star on GitHub/);

  rerender(<SiteHeader onMenu={() => {}} locale="ja" />);
  const japaneseLink = screen.getByRole('link', {
    name: 'GitHub で Framekit にスターを付ける（新しいタブで開きます）',
  });
  expect(japaneseLink).toHaveAttribute('href', 'https://github.com/morshoto/framekit');
  expect(japaneseLink).toHaveTextContent(/GitHub でスター/);
});
