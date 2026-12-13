import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Breadcrumbs } from './index';

const meta = {
  title: 'Navigation/Breadcrumbs',
  component: Breadcrumbs,
  args: { current: 'Overview' },
  parameters: {
    docs: {
      description: {
        component: 'Use above an article to show its Docs home, optional section, and current page. The current page is plain text so readers can tell where they are.',
      },
    },
  },
} satisfies Meta<typeof Breadcrumbs>;

export default meta;

export const Default: StoryObj<typeof meta> = {};
