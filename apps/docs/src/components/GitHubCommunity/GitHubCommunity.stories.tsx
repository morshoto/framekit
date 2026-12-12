import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { GitHubCommunity } from './GitHubCommunity';

const meta = {
  title: 'Content/GitHub community',
  component: GitHubCommunity,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component: 'The landing page uses this section to show project sponsors and contributors. The section keeps direct links to GitHub available if the live data cannot load.',
      },
    },
  },
} satisfies Meta<typeof GitHubCommunity>;

export default meta;
export const Default: StoryObj<typeof meta> = {};
