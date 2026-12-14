import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { DocsLayout } from './index';
it('opens and closes the navigation drawer', async () => { document.documentElement.dataset.theme = 'light'; const user = userEvent.setup(); render(<DocsLayout title="Overview" groups={[]} headings={[]}>Content</DocsLayout>); const trigger = screen.getByRole('button',{name:'Open navigation'}); await user.click(trigger); expect(screen.getByRole('dialog',{name:'Documentation navigation'})).toBeInTheDocument(); await user.keyboard('{Escape}'); expect(screen.queryByRole('dialog')).not.toBeInTheDocument(); expect(trigger).toHaveFocus(); delete document.documentElement.dataset.theme; });
it('opens search with the shortcut without stealing editable-field input', async () => { document.documentElement.dataset.theme = 'light'; const user = userEvent.setup(); render(<DocsLayout title="Overview" groups={[]} headings={[]}><input aria-label="Example field" /></DocsLayout>); const field = screen.getByRole('textbox',{name:'Example field'}); await user.click(field); await user.keyboard('{Control>}k{/Control}'); expect(screen.queryByRole('dialog',{name:'Search documentation'})).not.toBeInTheDocument(); field.blur(); await user.keyboard('{Control>}k{/Control}'); expect(screen.getByRole('dialog',{name:'Search documentation'})).toBeInTheDocument(); await user.keyboard('{Escape}'); expect(screen.queryByRole('dialog',{name:'Search documentation'})).not.toBeInTheDocument(); delete document.documentElement.dataset.theme; });
it('identifies the section and marks draft content as a placeholder', () => {
  render(<DocsLayout title="Installation" section="Getting Started" status="draft" groups={[]} headings={[]}>Future content</DocsLayout>);
  expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent('Getting Started');
  expect(screen.getByText(/placeholder/i)).toBeInTheDocument();
  expect(screen.getByText('Future content').closest('article')).toHaveAttribute('data-pagefind-ignore');
});
it('offers the English page for an unfinished Japanese translation without an empty contents menu', () => {
  render(<DocsLayout locale="ja" slug="quick-start" title="クイックスタート" status="draft" groups={[]} headings={[]}>準備中</DocsLayout>);
  expect(screen.getByRole('link', { name: /英語版/ })).toHaveAttribute('href', '/en/docs/quick-start');
  expect(screen.queryByRole('navigation', { name: /On this page|このページ/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'GitHub で Framekit を応援する' })).not.toBeInTheDocument();
});

it('renders the localized article-completion star CTA on ready docs pages with a shared footer', () => {
  const { rerender } = render(
    <DocsLayout locale="en" title="Quick Start" status="ready" groups={[]} headings={[]}>
      Guide content
    </DocsLayout>,
  );
  const englishRegion = screen.getByRole('region', { name: 'Support Framekit on GitHub' });
  expect(englishRegion).toHaveTextContent(
    'Was this guide helpful? Support Framekit by giving it a star on GitHub.',
  );
  expect(screen.getByRole('contentinfo')).toHaveTextContent('Releases');
  expect(screen.getByRole('contentinfo')).toHaveTextContent('Sponsors');

  rerender(
    <DocsLayout locale="ja" title="クイックスタート" status="ready" groups={[]} headings={[]}>
      ガイド本文
    </DocsLayout>,
  );
  const japaneseRegion = screen.getByRole('region', { name: 'GitHub で Framekit を応援する' });
  expect(japaneseRegion).toHaveTextContent(
    'このガイドは役に立ちましたか？GitHub でスターを付けて Framekit を応援できます。',
  );

  rerender(
    <DocsLayout landing locale="en" title="Landing" status="ready" groups={[]} headings={[]}>
      Landing content
    </DocsLayout>,
  );
  expect(screen.queryByRole('region', { name: 'Support Framekit on GitHub' })).not.toBeInTheDocument();
});
