import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Text } from './index';

const meta = {
  title: 'Content/Typography/Text',
  component: Text,
  args: { variant: 'body', children: 'Review the proposed edit before applying it.' },
  argTypes: {
    variant: { control: 'inline-radio', options: ['body', 'lead'] },
    children: { control: 'text' },
    className: { table: { disable: true } },
  },
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component: 'Use body text for regular paragraphs and lead text for the introduction to a page.',
      },
    },
  },
} satisfies Meta<typeof Text>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Body: Story = {};

export const Lead: Story = {
  args: { variant: 'lead', children: 'Preview a timeline change and verify the export.' },
};
