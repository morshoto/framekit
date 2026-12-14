import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { FallbackNotice } from './index';

const meta = {
  title: 'Content/Translation notice',
  component: FallbackNotice,
  args: { message: 'The requested translation is unavailable; showing the overview.', fallback: true },
  parameters: {
    docs: {
      description: {
        component: 'Show when a reader switches languages and the matching translation is unavailable. Explain which page they landed on.',
      },
    },
  },
} satisfies Meta<typeof FallbackNotice>;

export default meta;

export const Default: StoryObj<typeof meta> = {};
