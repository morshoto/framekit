import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { useArgs } from 'storybook/preview-api';
import { expect, fn, userEvent } from 'storybook/test';
import { SearchTrigger } from '../SearchTrigger';
import { SearchDialog } from './index';

const results = [
  { title: 'Projects and timeline', href: '/en/docs/projects-and-timeline/', excerpt: 'Inspect a timeline and its media.' },
  { title: 'Editing capabilities', href: '/en/docs/editing-capabilities/', excerpt: 'Preview the timeline changes available for your editor.' },
];

const meta = {
  title: 'Search/Dialog',
  component: SearchDialog,
  args: {
    open: true,
    locale: 'en',
    onClose: fn(),
    search: async (query) => results.filter(({ title, excerpt }) =>
      `${title} ${excerpt}`.toLowerCase().includes(query.toLowerCase())),
  },
  parameters: {
    docs: {
      story: { inline: false, height: '420px' },
      description: { component: 'Use to search across documentation articles. Review idle, results, loading, empty, and offline examples. The arrow keys change the selected result, and Escape closes the dialog.' },
    },
    layout: 'padded',
  },
  render: function Render(args) {
    const [, updateArgs] = useArgs();
    return (
      <>
        <SearchTrigger onClick={() => updateArgs({ open: true })} />
        {args.open && <SearchDialog {...args} onClose={() => {
          args.onClose();
          updateArgs({ open: false });
        }} />}
      </>
    );
  },
} satisfies Meta<typeof SearchDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Idle: Story = {};
export const Results: Story = {
  args: { initialQuery: 'timeline' },
  play: async ({ canvas }) => {
    const input = canvas.getByRole('combobox', { name: 'Search documentation' });
    const second = await canvas.findByRole('option', { name: /Editing capabilities/ });
    await expect(input).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect(second).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{ArrowUp}');
    await expect(second).toHaveAttribute('aria-selected', 'false');
  },
};
export const Empty: Story = { args: { initialQuery: 'missing' } };
export const Loading: Story = {
  args: { initialQuery: 'timeline', search: () => new Promise(() => {}) },
};
export const Offline: Story = {
  args: { initialQuery: 'timeline', search: async () => { throw new Error('offline'); } },
};
export const Many: Story = {
  name: 'Many results',
  args: {
    initialQuery: 'timeline',
    search: async () => Array.from({ length: 20 }, (_, index) => ({
      title: `Timeline example ${index + 1} with a long result title`,
      href: `/en/docs/examples/#${index + 1}`,
      excerpt: 'Preview an edit, inspect the result, and verify the project before exporting.',
    })),
  },
};
export const Japanese: Story = {
  args: {
    locale: 'ja',
    initialQuery: 'タイムライン',
    search: async () => [{
      title: 'はじめに', href: '/ja/docs/introduction/', excerpt: 'タイムラインの編集を始めましょう。',
    }],
  },
};
