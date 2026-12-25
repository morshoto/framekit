import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Breadcrumbs } from './index';

import { articleExample } from '../../../.storybook/ArticleExample';

const meta = {
  decorators: [articleExample],
  title: 'Navigation/Breadcrumbs',
  component: Breadcrumbs,
  args: { current: 'Installation', section: 'Getting Started', homeHref: '/en/' },
  parameters: { layout: 'fullscreen',
    docs: {
      description: {
        component: 'Use above an article to show its Docs home, optional section, and current page. The current page is plain text so readers can tell where they are.',
      },
    },
  },
} satisfies Meta<typeof Breadcrumbs>;

export default meta;

export const Default: StoryObj<typeof meta> = {};
