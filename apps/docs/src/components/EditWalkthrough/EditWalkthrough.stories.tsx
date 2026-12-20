import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { EditWalkthrough } from './EditWalkthrough';

const meta = { title: 'Content/Edit walkthrough', component: EditWalkthrough,
  args: { locale: 'en' }, parameters: { layout: 'padded' } } satisfies Meta<typeof EditWalkthrough>;
export default meta;
export const English: StoryObj<typeof meta> = {};
export const Japanese: StoryObj<typeof meta> = { args: { locale: 'ja' } };
