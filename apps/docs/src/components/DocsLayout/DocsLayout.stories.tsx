import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { searchDevelopmentDocs } from '../../lib/search/development-search';
import { getNavigationGroups } from '../../lib/docs/source';
import { CodeBlock } from '../CodeBlock';
import { DocsLayout } from './index';

const meta = {
  title: 'Pages/Documentation layout',
  component: DocsLayout,
  args: {
    locale: 'en',
    search: async (query, locale) => searchDevelopmentDocs(query, locale),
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
export const Installation: Story = {
  args: {
    title: 'Installation',
    slug: 'installation',
    section: 'Getting Started',
    activeHref: '/en/docs/installation/',
    description: 'Connect Framekit to Codex and start editing video in a local project.',
    headings: [
      { id: 'requirements', title: 'Requirements' },
      { id: 'install', title: 'Install the Codex plugin' },
    ],
    previous: { title: 'Introduction', href: '/en/docs/introduction/' },
    next: { title: 'Quick Start', href: '/en/docs/quick-start/' },
    children: <>
      <h2 id="requirements">Requirements</h2>
      <p>Install Node.js 20 or newer. Codex starts the published Framekit package with <code>npx</code>.</p>
      <h2 id="install">Install the Codex plugin</h2>
      <p>Add the Framekit marketplace from your terminal.</p>
      <CodeBlock language="sh" code="codex plugin marketplace add morshoto/framekit" />
      <p>Open <code>/plugins</code> in Codex, install <strong>Framekit</strong>, and start a new session.</p>
    </>,
  },
};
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
