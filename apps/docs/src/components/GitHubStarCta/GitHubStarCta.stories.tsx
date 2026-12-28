import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { GitHubStarCta } from './index';

import { articleExample } from '../../../.storybook/ArticleExample';

const meta = {
  decorators: [articleExample],
  title: 'Controls/GitHub star',
  component: GitHubStarCta,
  parameters: { layout: 'fullscreen', docs: { description: { component: 'Link readers to the Framekit repository. Use the compact placements in the site header and footer, and the quieter article link beneath the page navigation.' } } },
  args: {
    locale: 'en',
    placement: 'article',
  },
} satisfies Meta<typeof GitHubStarCta>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ArticleEnglish: Story = {};

export const ArticleJapanese: Story = {
  args: {
    locale: 'ja',
    placement: 'article',
  },
};

export const HeaderCompact: Story = {
  args: {
    locale: 'en',
    placement: 'header',
  },
};

export const HeaderJapanese: Story = {
  args: {
    locale: 'ja',
    placement: 'header',
  },
};

export const FooterCompact: Story = {
  args: {
    locale: 'en',
    placement: 'footer',
  },
};

export const FooterJapanese: Story = {
  args: {
    locale: 'ja',
    placement: 'footer',
  },
};
