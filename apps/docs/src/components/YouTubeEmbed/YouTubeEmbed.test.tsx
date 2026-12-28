import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { YouTubeEmbed } from './YouTubeEmbed';

it('renders a titled, privacy-enhanced responsive YouTube embed', () => {
  render(<YouTubeEmbed id="abcdefghijk" title="Editing walkthrough" />);
  const frame = screen.getByTitle('Editing walkthrough');
  expect(frame).toHaveAttribute('src', 'https://www.youtube-nocookie.com/embed/abcdefghijk');
  expect(frame).toHaveAttribute('loading', 'lazy');
});
it('rejects unsafe video identifiers', () => {
  expect(() => render(<YouTubeEmbed id="bad/path" title="Video" />)).toThrow();
});
