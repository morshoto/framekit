import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { useArgs } from 'storybook/preview-api';
import { expect, fn, userEvent, waitFor } from 'storybook/test';
import { getNavigationGroups } from '../../lib/docs/source';
import { DocsSidebar } from '../DocsSidebar';
import { Button } from '../Button';
import { MobileNavDrawer } from './index';

const meta = {
  title: 'Navigation/Mobile navigation',
  component: MobileNavDrawer,
  args: {
    open: true,
    onClose: fn(),
    children: <DocsSidebar groups={getNavigationGroups('en')} activeHref="/en/docs/installation/" />,
  },
  parameters: {
    docs: {
      story: { inline: false, height: '480px' },
      description: { component: 'Use on narrow viewports to reveal the documentation sidebar. From the trigger, open the drawer, tab through its links, and use Escape to return focus to the trigger.' },
    },
  },
  render: function Render(args) {
    const [, updateArgs] = useArgs();
    return (
      <>
        <Button onClick={() => updateArgs({ open: true })}>Open navigation</Button>
        <MobileNavDrawer {...args} onClose={() => {
          args.onClose();
          updateArgs({ open: false });
        }} />
      </>
    );
  },
} satisfies Meta<typeof MobileNavDrawer>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = {};
export const Closed: Story = {
  args: { open: false },
  play: async ({ canvas }) => {
    const trigger = canvas.getByRole('button', { name: 'Open navigation' });
    await userEvent.click(trigger);
    const dialog = await canvas.findByRole('dialog', { name: 'Documentation navigation' });
    await waitFor(() => expect(dialog).toHaveFocus());
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  },
};
