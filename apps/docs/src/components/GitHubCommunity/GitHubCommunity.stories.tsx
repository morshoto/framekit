import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import styles from '../EnglishOverview/EnglishOverview.module.scss';
import { GitHubCommunity } from './GitHubCommunity';

const meta = {
  title: 'Content/GitHub community',
  component: GitHubCommunity,
  decorators: [(Story) => <div className={styles.overview}><Story /></div>],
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
