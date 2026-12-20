import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { EditWalkthrough } from './EditWalkthrough';
import { locate, shots, sourceAt, verifyBytes } from './timeline';

it('maps every frame to its source and switches shots on the exact export boundaries', () => {
  expect(shots.map(shot => shot.frame)).toEqual([0, 98, 192, 324]);
  expect(shots.map(shot => sourceAt(shot, shot.frame))).toEqual([30.5 + 11/24, 170 + 44/24, 261, 290.85]);
  expect(shots.map(shot => sourceAt(shot, shot.end))).toEqual([30.5 + 109/24, 170 + 232/24, 272, 292.35]);
  for (let frame = 0; frame < 360; frame++) {
    const shot = shots[locate(frame)];
    expect(frame).toBeGreaterThanOrEqual(shot.frame);
    expect(frame).toBeLessThan(shot.end);
  }
});

it('shows source choices without prefetch, even when navigating the transcript and shots', () => {
  const spy = vi.spyOn(globalThis, 'fetch');
  const { container } = render(<EditWalkthrough locale="en" />);
  expect(container.querySelector('video[src]')).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: /03.*Pour/}));
  expect(screen.getByText(/261\.000.*272\.000/)).toBeVisible();
  expect(screen.getByText(/Forest walk/)).toBeInTheDocument();
  expect(spy).not.toHaveBeenCalled();
  spy.mockRestore();
});

it('rejects substitutions before media playback', async () => {
  await expect(verifyBytes(new ArrayBuffer(2), 3, 'x')).rejects.toThrow();
  await expect(verifyBytes(new ArrayBuffer(2), 2, '0'.repeat(64))).rejects.toThrow();
});
