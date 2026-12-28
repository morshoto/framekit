import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { SidebarGroup } from './index';

const meta = {
  title: 'Navigation/Sidebar group',
  component: SidebarGroup,
  args: { group: { title: 'Getting Started', items: [{ title: 'A very long example navigation item', href: '/#overview' }] }, activeHref: '/#overview' },
  parameters: {
    docs: {
      description: {
        component: 'Use inside the sidebar for one labeled group of related articles. The active link is marked as the current page.',
      },
    },
  },
} satisfies Meta<typeof SidebarGroup>;

export default meta;

export const Active: StoryObj<typeof meta> = {};
