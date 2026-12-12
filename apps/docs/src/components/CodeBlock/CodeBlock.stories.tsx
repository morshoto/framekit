import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { CodeBlock } from './CodeBlock';

const meta = {
  title: 'Content/Code block',
  component: CodeBlock,
  args: { code: 'pnpm --filter @framekit/docs storybook', language: 'sh' },
  parameters: {
    docs: { description: { component: 'Show a command or source snippet with its language or filename. Readers can copy the snippet or focus it to scroll horizontally.' } },
  },
} satisfies Meta<typeof CodeBlock>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = { name: 'Terminal command' };
export const WithFilename: Story = {
  args: {
    title: 'preview.ts',
    language: 'ts',
    code: 'const preview = {\n  parameters: { layout: "fullscreen" },\n};\n\nexport default preview;',
  },
};
