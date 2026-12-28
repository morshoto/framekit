import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Heading, Text } from './index';

describe('Typography', () => {
  it('preserves the heading level, anchor, classes, and inline content', () => {
    render(
      <Heading level={3} id="preview" variant="display" className="intro">
        Preview <a href="#preview" aria-label="Link to preview">#</a>
      </Heading>,
    );
    const heading = screen.getByRole('heading', { level: 3 });
    expect(heading).toHaveAttribute('id', 'preview');
    expect(heading).toHaveClass('intro');
    expect(heading.classList).toHaveLength(2);
    expect(within(heading).getByRole('link', { name: 'Link to preview' })).toHaveAttribute('href', '#preview');
  });

  it('renders unstyled headings and paragraphs with their HTML attributes', () => {
    render(<><Heading level={1}>Installation</Heading><Text id="copy">Add the plugin.</Text></>);
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveAttribute('class');
    expect(screen.getByText('Add the plugin.')).toHaveAttribute('id', 'copy');
    expect(screen.getByText('Add the plugin.').tagName).toBe('P');
  });

  it('combines lead typography with caller-supplied layout classes', () => {
    render(<Text variant="lead" className="description">Review the timeline.</Text>);
    const paragraph = screen.getByText('Review the timeline.');
    expect(paragraph).toHaveClass('description');
    expect(paragraph.classList).toHaveLength(2);
  });
});
