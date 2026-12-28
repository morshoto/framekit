import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { SearchResultList } from './index';

const meta = {
  title: 'Search/Result list',
  component: SearchResultList,
  args: { results:[{title:'Introduction',href:'/en/docs/introduction/',excerpt:'A sample.'}], selected:0, query:'sample', onSelect:()=>{} },
  parameters: {
    docs: {
      description: {
        component: 'Present matching articles in query order. Keep the selected index in sync with keyboard navigation in the search dialog.',
      },
    },
  },
} satisfies Meta<typeof SearchResultList>;

export default meta;

export const Default: StoryObj<typeof meta> = {};
