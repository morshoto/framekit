import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { SiteHeader } from './index';

const meta = {
  title: 'Navigation/Site header',
  component: SiteHeader,
  args: { onMenu: () => {} },
  parameters: {
    layout: 'fullscreen',
    docs: {
      story: { inline: false, height: '140px' },
      description: {
        component: 'Use at the top of Docs pages for the home link, search, language, and theme. Pass the main content ID to expose the keyboard skip link.',
      },
    },
  },
} satisfies Meta<typeof SiteHeader>;

export default meta;

export const Default: StoryObj<typeof meta> = {};
