import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { notFoundSuggestions } from '../../lib/docs/not-found';
import { getNavigationGroups } from '../../lib/docs/source';
import { NotFoundPage } from './NotFoundPage';

const meta = {
  title: 'Pages/Page not found',
  component: NotFoundPage,
  args: { locale: 'en', groups: getNavigationGroups('en'), suggestions: notFoundSuggestions('en') },
  parameters: {
    layout: 'fullscreen',
    docs: {
      story: { inline: false, height: '520px' },
      description: {
        component: 'Use for missing documentation routes. Readers can search, return to Docs home, or open a suggested guide.',
      },
    },
  },
} satisfies Meta<typeof NotFoundPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const English: Story = {};
