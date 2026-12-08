import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { GITHUB_REPOSITORY_URL, GitHubStarCta } from './index';

afterEach(() => {
  vi.restoreAllMocks();
});

it('renders the default English article CTA linking to the official repository', () => {
  render(<GitHubStarCta />);

  expect(GITHUB_REPOSITORY_URL).toBe('https://github.com/morshoto/framekit');

  const region = screen.getByRole('region', { name: 'Support Framekit on GitHub' });
  expect(region).toHaveAttribute('data-pagefind-ignore');
  expect(region).toHaveTextContent(
    'Was this guide helpful? Support Framekit by giving it a star on GitHub.',
  );

  const link = screen.getByRole('link', {
    name: 'Star Framekit on GitHub (opens in a new tab)',
  });
  expect(link).toHaveAttribute('href', 'https://github.com/morshoto/framekit');
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  expect(link).toHaveTextContent(/Star on GitHub/);
});

it('renders voluntary Japanese copy for article, header, and footer placements', () => {
  const { rerender } = render(<GitHubStarCta locale="ja" placement="article" />);

  const region = screen.getByRole('region', { name: 'GitHub で Framekit を応援する' });
  expect(region).toHaveTextContent(
    'このガイドは役に立ちましたか？GitHub でスターを付けて Framekit を応援できます。',
  );
  const articleLink = screen.getByRole('link', {
    name: 'GitHub で Framekit にスターを付ける（新しいタブで開きます）',
  });
  expect(articleLink).toHaveAttribute('href', GITHUB_REPOSITORY_URL);
  expect(articleLink).toHaveTextContent(/GitHub でスターを付ける/);

  rerender(<GitHubStarCta locale="ja" placement="header" />);
  expect(screen.queryByRole('region')).not.toBeInTheDocument();
  expect(screen.queryByText(/このガイドは役に立ちましたか/)).not.toBeInTheDocument();
  const headerLink = screen.getByRole('link', {
    name: 'GitHub で Framekit にスターを付ける（新しいタブで開きます）',
  });
  expect(headerLink).toHaveTextContent(/GitHub でスター/);
  expect(headerLink).toHaveAttribute('href', GITHUB_REPOSITORY_URL);

  rerender(<GitHubStarCta locale="ja" placement="footer" />);
  expect(screen.queryByRole('contentinfo')).not.toBeInTheDocument();
  const footerLink = screen.getByRole('link', {
    name: 'GitHub で Framekit にスターを付ける（新しいタブで開きます）',
  });
  expect(footerLink).toHaveAttribute('href', GITHUB_REPOSITORY_URL);
});

it('renders compact header and footer placements without creating a duplicate footer', () => {
  const { rerender } = render(<GitHubStarCta placement="header" />);

  expect(screen.queryByRole('region')).not.toBeInTheDocument();
  expect(screen.queryByText(/Was this guide helpful/)).not.toBeInTheDocument();
  const headerLink = screen.getByRole('link', {
    name: 'Star Framekit on GitHub (opens in a new tab)',
  });
  expect(headerLink).toHaveTextContent(/Star on GitHub/);
  expect(headerLink).toHaveAttribute('href', GITHUB_REPOSITORY_URL);
  expect(headerLink).toHaveAttribute('target', '_blank');
  expect(headerLink).toHaveAttribute('rel', 'noopener noreferrer');

  rerender(<GitHubStarCta placement="footer" />);
  expect(screen.queryByRole('contentinfo')).not.toBeInTheDocument();
  const footerLink = screen.getByRole('link', {
    name: 'Star Framekit on GitHub (opens in a new tab)',
  });
  expect(footerLink).toHaveAttribute('href', GITHUB_REPOSITORY_URL);
  expect(footerLink).toHaveAttribute('target', '_blank');
  expect(footerLink).toHaveAttribute('rel', 'noopener noreferrer');
});

it('supports keyboard focus and hides decorative icons from assistive technology', async () => {
  const user = userEvent.setup();
  const { container } = render(<GitHubStarCta placement="article" />);

  const link = screen.getByRole('link', {
    name: 'Star Framekit on GitHub (opens in a new tab)',
  });
  await user.tab();
  expect(link).toHaveFocus();

  const decorative = container.querySelectorAll('[aria-hidden="true"]');
  expect(decorative.length).toBeGreaterThanOrEqual(2);
});

it('requires no authentication, network calls, or storage and emits only bounded metadata to optional handler', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const localSetItem = vi.spyOn(Storage.prototype, 'setItem');
  const onInteract = vi.fn();
  const user = userEvent.setup();

  render(
    <GitHubStarCta
      placement="article"
      locale="en"
      onInteract={onInteract}
    />,
  );

  const link = screen.getByRole('link', {
    name: 'Star Framekit on GitHub (opens in a new tab)',
  });
  await user.click(link);

  expect(fetchSpy).not.toHaveBeenCalled();
  expect(localSetItem).not.toHaveBeenCalled();
  expect(onInteract).toHaveBeenCalledTimes(1);
  expect(onInteract).toHaveBeenCalledWith({ placement: 'article', locale: 'en' });
});
