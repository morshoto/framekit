import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { SearchResultItem } from './index';

const meta = {
  title: 'Search/Result',
  component: SearchResultItem,
  args: { result: {title:'Blue lantern',href:'/en/docs/introduction/',excerpt:'A blue lantern example.'}, index:0, selected:true, query:'blue', onSelect:()=>{} },
  parameters: {
    docs: {
      description: {
        component: 'Show a single matching article in the search list, with its title, route, and excerpt. Match highlighting helps readers see why it appeared.',
      },
    },
  },
} satisfies Meta<typeof SearchResultItem>;

export default meta;

export const Selected: StoryObj<typeof meta> = {};
