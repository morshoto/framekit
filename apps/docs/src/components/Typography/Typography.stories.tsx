import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Heading, Text } from './index';

const meta = { title: 'Content/Typography', component: Heading } satisfies Meta<typeof Heading>;
export default meta;

export const DisplayAndLead: StoryObj<typeof meta> = {
  args: { level: 1, variant: 'display', children: 'Video editing with AI' },
  render: (args) => (
    <div>
      <Heading {...args} />
      <Text variant="lead">Preview a timeline change and verify the export.</Text>
    </div>
  ),
};
