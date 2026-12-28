import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { ThemeToggle } from './index';

const meta = {
  title: 'Controls/Theme toggle',
  component: ThemeToggle,
  parameters: {
    docs: {
      story: { inline: false, height: '96px' },
      description: {
        component: 'Switch the Docs surface between light and dark. The button announces the theme it will switch to and saves the selection.',
      },
    },
  },
} satisfies Meta<typeof ThemeToggle>;

export default meta;

export const Default: StoryObj<typeof meta> = {};
