import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { TableOfContents } from './index';
import { mockHeadings } from '../../lib/navigation';

const meta = {
  title: 'Navigation/Table of contents',
  component: TableOfContents,
  args: { headings: mockHeadings },
  parameters: {
    docs: {
      description: {
        component: 'List the headings within the current article. Use IDs that match the rendered section anchors so links and current-section tracking work.',
      },
    },
  },
} satisfies Meta<typeof TableOfContents>;

export default meta;

export const Default: StoryObj<typeof meta> = {};
