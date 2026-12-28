import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { useArgs } from 'storybook/preview-api';
import { fn } from 'storybook/test';
import { SearchInput } from './index';

const meta = {
  title: 'Search/Input',
  component: SearchInput,
  args: { value: '', onChange: fn() },
  parameters: {
    docs: { description: { component: 'Type a query to review how the documentation search field handles text.' } },
  },
  render: function Render(args) {
    const [, updateArgs] = useArgs();
    return <SearchInput {...args} onChange={(value) => {
      args.onChange(value);
      updateArgs({ value });
    }} />;
  },
} satisfies Meta<typeof SearchInput>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {};
export const Japanese: Story = { args: { value: 'タイムライン' } };
