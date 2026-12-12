import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Heading, Text, type HeadingProps } from './index';

const meta = {
  title: 'Content/Typography',
  component: Heading,
  args: { level: 2, variant: 'default', children: 'Preview an edit' },
  argTypes: {
    level: {
      control: 'select',
      options: [1, 2, 3, 4, 5, 6],
      description: 'HTML heading level. Choose it to match the page hierarchy.',
    },
    variant: {
      control: 'inline-radio',
      options: ['default', 'display'],
      description: 'Use display for a prominent page title.',
    },
    children: { control: 'text' },
    className: { table: { disable: true } },
  },
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component: 'Use headings to structure a page, lead text for the introduction, and body text for the details. Set the heading level independently of its visual style.',
      },
    },
  },
} satisfies Meta<typeof Heading>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DisplayAndLead: Story = {
  name: 'Display and lead',
  args: { level: 1, variant: 'display', children: 'Video editing with AI' },
  render: (args) => (
    <div style={{ display: 'grid', gap: '0.75rem', maxWidth: '48rem' }}>
      <Heading {...args} style={{ margin: 0 }} />
      <Text variant="lead" style={{ margin: 0 }}>Preview a timeline change and verify the export.</Text>
      <Text style={{ margin: 0 }}>Open the preview and review the proposed edit before applying it.</Text>
    </div>
  ),
};

export const DefaultHeading: Story = {};

const headingLevels: HeadingProps['level'][] = [1, 2, 3, 4, 5, 6];

export const HeadingLevels: Story = {
  parameters: { controls: { disable: true } },
  render: () => (
    <div>
      {headingLevels.map((level) => (
        <Heading key={level} level={level}>Heading {level}</Heading>
      ))}
    </div>
  ),
};
