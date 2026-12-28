import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { EnglishOverview } from "./EnglishOverview";
const meta = {
  title: "Pages/Landing",
  component: EnglishOverview,
  parameters: {
    docs: {
      story: { inline: false, height: '560px' },
      description: { component: 'The English landing page introduces Framekit and links to the sample edit and installation. Review the headline, the two entry points, and the workflow illustration together.' },
    },
    layout: 'fullscreen',
  },
} satisfies Meta<typeof EnglishOverview>;
export default meta;
export const Default: StoryObj<typeof meta> = {};
