import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { getNavigationGroups } from '../../lib/docs/source';
import { CodeBlock } from '../CodeBlock';
import { DocsLayout } from './index';

const meta = {
  title: 'Pages/Documentation layout',
  component: DocsLayout,
  args: {
    locale: 'en',
    title: 'Preview a timeline change',
    description: 'Inspect the current sequence before applying an edit.',
    groups: getNavigationGroups('en'),
    headings: [{ id: 'overview', title: 'Inspect your project' }],
    activeHref: '/en/docs/projects-and-timeline/',
    children: (
      <>
        <h2 id="overview">Inspect your project</h2>
        <p>Open your Framekit project and load its timeline context before proposing a change.</p>
      </>
    ),
  },
  parameters: {
    docs: {
      story: { inline: false, height: '480px' },
      description: { component: 'Wraps a documentation article with its header, navigation, table of contents, and page links. Use Long Content to review how headings, code, and tables fit on narrow screens.' },
    },
    layout: 'fullscreen',
  },
} satisfies Meta<typeof DocsLayout>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const LongContent: Story = {
  args: {
    title: 'Inspect a Final Cut Pro timeline before previewing an edit in Framekit',
    groups: [{
      title: 'Editing guides',
      items: [{ title: 'Review the connection, project, and available editing operations', href: '/#overview' }],
    }],
    children: (
      <>
        <h2 id="overview">Inspect your project</h2>
        <p>Record the project revision and available operations before previewing an edit.</p>
        <CodeBlock language="text" title="Example prompt" code="Inspect the current project, report the connected editor and available operations, and keep the timeline unchanged." />
        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead><tr><th scope="col">Check</th><th scope="col">Expected result</th></tr></thead>
            <tbody><tr><td>Project revision</td><td>Matches the revision you inspected before previewing the edit</td></tr></tbody>
          </table>
        </div>
      </>
    ),
  },
};
export const EmptyNavigation: Story = { args: { groups: [], headings: [] } };
