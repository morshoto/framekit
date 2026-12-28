import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { Heading, Text, type HeadingProps } from './index';

import { articleExample } from '../../../.storybook/ArticleExample';

const meta = {
  decorators: [articleExample],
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
      options: ['default', 'title', 'display'],
      description: 'Use title for article headings and display for the landing page.',
    },
    children: { control: 'text' },
    className: { table: { disable: true } },
  },
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'Use headings to structure a page, intro for an article introduction, lead for the landing page, and body for paragraphs. Set the heading level independently of its visual style.',
      },
    },
  },
} satisfies Meta<typeof Heading>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DisplayAndLead: Story = {
  name: 'Article title and introduction',
  args: { level: 1, variant: 'title', children: 'Installation' },
  render: (args) => (
    <div style={{ display: 'grid', gap: '0.75rem', maxWidth: '48rem' }}>
      <Heading {...args} style={{ margin: 0 }} />
      <Text variant="intro" style={{ margin: 0 }}>Connect Framekit to Codex and start editing video in a local project.</Text>
      <Text style={{ margin: 0 }}>Open the plugin directory in Codex, install Framekit, and start a new session.</Text>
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
