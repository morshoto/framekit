import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { LanguageSwitcher } from './index';

const meta = {
  title: 'Navigation/Language switcher',
  component: LanguageSwitcher,
  args: { locale: 'en', slug: 'introduction' },
  parameters: {
    docs: {
      description: {
        component: 'Link to the same article in the other supported language when a translation exists. Otherwise the link opens the target language’s Docs overview.',
      },
    },
  },
} satisfies Meta<typeof LanguageSwitcher>;

export default meta;

export const Matching: StoryObj<typeof meta> = {};
export const Fallback: StoryObj<typeof meta> = { args: { slug: 'missing' } };
