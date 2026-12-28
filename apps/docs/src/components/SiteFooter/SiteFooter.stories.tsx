import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { SiteFooter } from './index';

const meta = {
  title: 'Navigation/Site footer',
  component: SiteFooter,
  args: { locale: 'en' },
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'Use at the bottom of Docs pages for installation, Quick Start, releases, and project links. The language controls the navigation labels.',
      },
    },
  },
} satisfies Meta<typeof SiteFooter>;

export default meta;
type Story = StoryObj<typeof meta>;

export const English: Story = {};
export const Japanese: Story = { args: { locale: 'ja' } };
