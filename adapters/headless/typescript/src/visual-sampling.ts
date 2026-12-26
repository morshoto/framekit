// The scout is never a source of reviewable intervals. Only the second
// decode can issue an image, after matching its PTS against the packet index.
const width = 64, height = 36;
const area = width * height;
export const scoutScale = `${width}:${height}`;
export const scoutBytes = area * 3 / 2; // planar yuv420p
export const scoutLimit = 12_000; // less than 40 MiB before execFile copies

function changes(pixels: Buffer, index: number) {
  const offset = index * scoutBytes;
  const histogram = new Int16Array(16);
  const tiles = new Uint16Array(48);
  let sum = 0, broad = 0;
  for (let i = 0; i < area; i++) {
    const current = pixels[offset + i]!;
    const previous = pixels[offset + i - scoutBytes]!;
    const delta = Math.abs(current - previous);
    histogram[current >> 4]!++;
    histogram[previous >> 4]!--;
    sum += delta;
    if (delta > 25) broad++;
    // 8 by 6 tiles, each 8 by 6 pixels. A small moving detail can be
    // significant even when it hardly affects the global mean.
    tiles[Math.floor(i / (width * 6)) * 8 + ((i % width) >> 3)]! += delta;
  }
  const redistribution = histogram.reduce((sum, n) => sum + Math.abs(n), 0) / (2 * area);
  return { redistribution, mean: sum / area, broad: broad / area, local: Math.max(...tiles) / 48 };
}

// Spread scarce pairs over the full timeline even on continuously moving
// sources. A chronological prefix would spend all refinement near the start.
function distribute(indices: number[], count: number) {
  if (indices.length <= count) return indices;
  return Array.from({ length: count }, (_, i) => indices[Math.floor((i + 0.5) * indices.length / count)]!);
}

export function selectRepresentatives(pixels: Buffer, starts: number[], duration: number, budget: number) {
  if (pixels.length !== starts.length * scoutBytes) throw new Error("incomplete scout");
  const scores = starts.map((_, i) => i ? changes(pixels, i) : { redistribution: 0, mean: 0, broad: 0, local: 0 });
  const cuts = new Set<number>();
  const selected = new Set([0, starts.length - 1]);
  const bins = Math.floor(budget / 2);
  const anchors = new Map<number, number>();
  const peaks = new Map<number, number>();
  const strength = (i: number) => scores[i]!.mean + scores[i]!.local / 4;
  for (const [i, start] of starts.entries()) {
    const bin = Math.floor(start / duration * bins);
    const center = (bin + 0.5) * duration / bins;
    const anchor = anchors.get(bin);
    if (anchor === undefined || Math.abs(start - center) < Math.abs(starts[anchor]! - center)) anchors.set(bin, i);
    const { mean, broad, local, redistribution } = scores[i]!;
    // An isolated, broad change is more indicative of a cut than a
    // sustained pan, a flash followed by its reversal, or repeated shake.
    if (mean >= 30 && broad > 0.45 && redistribution > 0.1 && mean > 2 * scores[i - 1]!.mean &&
        mean > 2 * (scores[i + 1]?.mean ?? 0)) cuts.add(i);
    const peak = peaks.get(bin);
    if (local > 2 && (peak === undefined || strength(i) > strength(peak))) peaks.set(bin, i);
  }
  for (const i of anchors.values()) selected.add(i);
  // Preserve both sides for real adjacent-frame motion. Reserve a pass for
  // the strongest change in each time bin before spending spare capacity.
  const ranked = starts.map((_, i) => i).filter(i => scores[i]!.local > 2).sort((a, b) => strength(b) - strength(a));
  const pairs = () => Math.floor((budget - selected.size) / 2);
  const boundaries = distribute([...cuts], pairs());
  const details = distribute([...peaks.values()].filter(i => !cuts.has(i)), pairs() - boundaries.length);
  for (const i of [...boundaries, ...details, ...ranked]) {
    if (selected.size + Number(!selected.has(i - 1)) + Number(!selected.has(i)) > budget) continue;
    selected.add(i - 1);
    selected.add(i);
    if (selected.size === budget) break;
  }
  // Spend unused capacity on contiguous quiet context, never on spanning
  // unseen gaps. Grouping can then identify genuine runs of still images.
  for (const i of distribute([...anchors.values()], pairs())) {
    if (i > 0 && i + 1 < starts.length) {
      selected.add(i - 1);
      selected.add(i + 1);
    }
  }
  return { indices: [...selected].sort((a, b) => a - b), cuts, changes: new Set(ranked) };
}

// A linear sum of hundreds of eq() terms can exceed FFmpeg's expression
// depth limit. Branch on the median so each frame visits O(log budget) nodes.
export function selectExpression(indices: number[]): string {
  if (indices.length === 1) return `eq(n,${indices[0]})`;
  const mid = indices.length >> 1;
  return `if(lt(n,${indices[mid]}),${selectExpression(indices.slice(0, mid))},${selectExpression(indices.slice(mid))})`;
}
