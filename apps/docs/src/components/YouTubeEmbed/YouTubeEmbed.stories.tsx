import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { YouTubeEmbed } from './YouTubeEmbed';

const meta = {
  title: 'Content/YouTube embed',
  component: YouTubeEmbed,
  args: {
    id: 'aqz-KE-bpKQ',
    title: 'Big Buck Bunny by the Blender Foundation',
  },
  argTypes: {
    id: { control: false, description: 'The 11-character ID from the YouTube URL.' },
    title: { control: false, description: 'A descriptive, nonempty title for the embedded player.' },
  },
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component: 'Use for a reviewed YouTube video inside a tutorial. The player keeps a 16:9 aspect ratio and loads lazily from YouTube’s privacy-enhanced domain.',
      },
    },
  },
} satisfies Meta<typeof YouTubeEmbed>;

export default meta;
export const Default: StoryObj<typeof meta> = {};
