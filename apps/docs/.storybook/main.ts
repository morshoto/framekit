import type { StorybookConfig } from '@storybook/nextjs-vite';

const config: StorybookConfig = {
  stories: ['./Review.mdx', '../src/components/**/*.stories.tsx'],
  addons: ['@storybook/addon-themes', '@storybook/addon-docs'],
  features: { sidebarOnboardingChecklist: false },
  framework: '@storybook/nextjs-vite',
};

export default config;
