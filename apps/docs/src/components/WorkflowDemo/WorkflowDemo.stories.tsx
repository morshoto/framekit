import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { WorkflowDemo } from './WorkflowDemo';

const meta = {
  title: 'Content/Workflow illustration',
  component: WorkflowDemo,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component: 'The English landing page illustrates checking the editor connection and available operations before an edit. Use the landing story to review its scroll-driven motion in context.',
      },
    },
  },
} satisfies Meta<typeof WorkflowDemo>;

export default meta;
export const Default: StoryObj<typeof meta> = {};
