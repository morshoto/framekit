import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { EmptySearchState } from './index';

const meta = {
  title: 'Search/Empty state',
  component: EmptySearchState,
  args: { message:'No results found.' },
  parameters: {
    docs: {
      description: {
        component: 'Show after a search finishes with zero matches. Keep the message short so readers can return to the query and try another term.',
      },
    },
  },
} satisfies Meta<typeof EmptySearchState>;

export default meta;

export const Empty: StoryObj<typeof meta> = {};
