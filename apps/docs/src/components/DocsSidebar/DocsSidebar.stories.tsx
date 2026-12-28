import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { DocsSidebar } from './index';
import { mockNavigation } from '../../lib/navigation';

const meta = {
  title: 'Navigation/Sidebar',
  component: DocsSidebar,
  args: { groups: mockNavigation, activeHref: '/#overview' },
  parameters: {
    docs: {
      description: {
        component: 'Use in the documentation shell or mobile drawer to show the grouped article index. Pass the current route to highlight the active article.',
      },
    },
  },
} satisfies Meta<typeof DocsSidebar>;

export default meta;

export const Default: StoryObj<typeof meta> = {};
export const Empty: StoryObj<typeof meta> = { args: { groups: [] } };
