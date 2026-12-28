import { ArgTypes, Controls, Description, Primary, Stories, Title, useOf } from '@storybook/addon-docs/blocks';
import type { Preview } from '@storybook/nextjs-vite';
import { withThemeByDataAttribute } from '@storybook/addon-themes';
import '../src/styles/globals.scss';

const viewportOptions = Object.fromEntries([
  ['Small phone', 320, 568],
  ['Phone', 375, 812],
  ['Tablet', 768, 1024],
  ['Laptop', 1024, 768],
  ['Desktop', 1440, 900],
].map(([device, width, height]) => [
  `width${width}`,
  { name: `${device} · ${width}px`, styles: { width: `${width}px`, height: `${height}px` } },
]));

function ComponentOverview() {
  const { story } = useOf('story', ['story']);

  return (
    <>
      <Title />
      <Description />
      <Primary />
      {story.parameters.docs?.story?.inline === false ? <ArgTypes /> : <Controls />}
      <Stories includePrimary={false} />
    </>
  );
}

const preview: Preview = {
  tags: ['autodocs'],
  decorators: [
    withThemeByDataAttribute({
      themes: { light: 'light', dark: 'dark' },
      defaultTheme: 'light',
      attributeName: 'data-theme',
    }),
  ],
  parameters: {
    layout: 'centered',
    docs: { page: ComponentOverview },
    options: {
      storySort: {
        order: [
          'Start Here',
          'Pages', ['Landing', 'Documentation layout', 'Page not found'],
          'Content', ['Typography'],
          'Navigation', ['Site header', 'Mobile navigation'],
          'Search', ['Dialog', ['Idle', 'Results', 'Empty', 'Loading', 'Offline', 'Many results', 'Japanese']],
          'Controls', ['Button', 'Icon button'],
        ],
      },
    },
    viewport: { options: viewportOptions },
  },
};

export default preview;
