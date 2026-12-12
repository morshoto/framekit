import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { DocsPager } from './index';

const meta = {
  title: 'Navigation/Page links',
  component: DocsPager,
  args: { next: { title: 'First steps', href: '/#first-steps' } },
  parameters: {
    docs: {
      description: {
        component: 'Place at the end of an article to lead readers through an ordered guide. Supply the previous page, next page, or both from the same section.',
      },
    },
  },
} satisfies Meta<typeof DocsPager>;

export default meta;

export const Default: StoryObj<typeof meta> = {};
