import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { NotFoundPage } from './index';

const groups = [{ title: 'Getting Started', items: [{ title: 'Introduction', href: '/en/docs/introduction/' }] }];
const suggestions = [
  { title: 'Introduction', href: '/en/docs/introduction/', description: 'Learn what Framekit does.' },
  { title: 'Quick Start', href: '/en/docs/quick-start/', description: 'Connect an MCP client.' },
];

afterEach(() => { delete document.documentElement.dataset.theme; });

it('keeps the full site header with search, language, theme, and GitHub', () => {
  document.documentElement.dataset.theme = 'dark';
  render(<NotFoundPage groups={groups} suggestions={suggestions} />);
  const header = screen.getByRole('banner');
  expect(within(header).getByRole('link', { name: /Framekit/ })).toHaveAttribute('href', '/');
  expect(within(header).getByRole('button', { name: /^Search docs/ })).toBeEnabled();
  expect(within(header).getByRole('link', { name: '日本語' })).toBeInTheDocument();
  expect(within(header).getByRole('button', { name: 'Switch to light theme' })).toBeInTheDocument();
  expect(within(header).getByRole('link', { name: /Star on GitHub/ })).toHaveAttribute('href', 'https://github.com/morshoto/framekit');
});

it('explains the problem and offers search, suggested pages, and a way home', async () => {
  const user = userEvent.setup();
  render(<NotFoundPage groups={groups} suggestions={suggestions} />);
  const main = screen.getByRole('main');
  expect(within(main).getByRole('heading', { level: 1, name: 'Page not found' })).toBeInTheDocument();
  const list = within(main).getByRole('list', { name: 'Suggested pages' });
  expect(within(list).getByRole('link', { name: /Introduction/ })).toHaveAttribute('href', '/en/docs/introduction');
  expect(within(list).getByRole('link', { name: /Quick Start/ })).toHaveAttribute('href', '/en/docs/quick-start');
  expect(within(main).getByRole('link', { name: 'Go to the documentation home' })).toHaveAttribute('href', '/en');
  await user.click(within(main).getByRole('button', { name: 'Search the documentation' }));
  expect(screen.getByRole('dialog', { name: 'Search documentation' })).toBeInTheDocument();
});

it('keeps sidebar navigation available and excludes the page from the search index', () => {
  render(<NotFoundPage groups={groups} suggestions={suggestions} />);
  expect(screen.getByRole('complementary', { name: 'Documentation sidebar' })).toBeInTheDocument();
  const article = screen.getByRole('heading', { level: 1, name: 'Page not found' }).closest('article');
  expect(article).toHaveAttribute('data-pagefind-ignore');
  expect(article).not.toHaveAttribute('data-pagefind-body');
});
