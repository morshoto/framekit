import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { SearchTrigger } from './index';

const meta = {
  title: 'Search/Trigger',
  component: SearchTrigger,
  args: { disabled: true },
  parameters: {
    docs: {
      description: {
        component: 'Open the search dialog from the site header. Disable the trigger when the header is used without search.',
      },
    },
  },
} satisfies Meta<typeof SearchTrigger>;

export default meta;

export const Placeholder: StoryObj<typeof meta> = {};
