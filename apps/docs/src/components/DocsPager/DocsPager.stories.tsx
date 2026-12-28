import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { DocsPager } from './index';

import { articleExample } from '../../../.storybook/ArticleExample';

const meta = {
  decorators: [articleExample],
  title: 'Navigation/Page links',
  component: DocsPager,
  args: { previous: { title: 'Introduction', href: '/en/docs/introduction/' }, next: { title: 'Quick Start', href: '/en/docs/quick-start/' } },
  parameters: { layout: 'fullscreen',
    docs: {
      description: {
        component: 'Place at the end of an article to lead readers through an ordered guide. Supply the previous page, next page, or both from the same section.',
      },
    },
  },
} satisfies Meta<typeof DocsPager>;

export default meta;

export const Default: StoryObj<typeof meta> = {};

export const FirstPage: StoryObj<typeof meta> = { args: { previous: undefined } };
export const LastPage: StoryObj<typeof meta> = { args: { next: undefined } };
