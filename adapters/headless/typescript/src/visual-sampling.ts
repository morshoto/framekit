// The scout is never a source of reviewable intervals. Only the second
// decode can issue an image, after matching its PTS against the packet index.
const width = 64, height = 36;
const area = width * height;
export const scoutScale = `${width}:${height}`;
export const scoutBytes = area * 3 / 2; // planar yuv420p
const candidateLimit = 12_000;

function changes(pixels: Buffer) {
  const offset = scoutBytes;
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

// Read arbitrary pipe chunks into a two-frame window. The next difference
// disambiguates cuts from flashes, including across chunk boundaries.
export async function selectRepresentatives(chunks: AsyncIterable<Buffer>, starts: number[], duration: number, budget: number) {
  const pixels = Buffer.alloc(2 * scoutBytes);
  const quiet = { redistribution: 0, mean: 0, broad: 0, local: 0 };
  let previous = quiet, current = quiet;
  let count = 0, filled = 0;
  const bins = Math.floor(budget / 2);
  const anchors = new Map<number, number>();
  type Candidate = { index: number; strength: number; cut: boolean };
  const candidates = new Map<number, Candidate[]>();
  // Anchors and neighbors can survive ranking eviction. One byte per
  // indexed packet (bounded by the 8 MiB CSV probe) preserves their hints.
  const hints = new Uint8Array(starts.length);
  const localized = 1, boundary = 2;
  const perBin = Math.floor(candidateLimit / bins);
  function record(i: number, next: typeof quiet) {
    const start = starts[i]!;
    const bin = Math.floor(start / duration * bins);
    const center = (bin + 0.5) * duration / bins;
    const anchor = anchors.get(bin);
    if (anchor === undefined || Math.abs(start - center) < Math.abs(starts[anchor]! - center)) anchors.set(bin, i);
    const { mean, broad, local, redistribution } = current;
    if (local <= 2) return;
    const cut = mean >= 30 && broad > 0.45 && redistribution > 0.1 &&
      mean > 2 * previous.mean && mean > 2 * next.mean;
    hints[i] = cut ? boundary : localized;
    const bucket = candidates.get(bin) ?? [];
    const candidate = { index: i, strength: mean + local / 4, cut };
    // Bound long, continuously moving sources without letting an early
    // burst evict later evidence. Prefer cuts, then stronger local changes.
    if (starts.length > candidateLimit) {
      const at = bucket.findIndex(other => cut !== other.cut ? cut : candidate.strength > other.strength);
      bucket.splice(at < 0 ? bucket.length : at, 0, candidate);
      if (bucket.length > perBin) bucket.pop();
    } else bucket.push(candidate);
    candidates.set(bin, bucket);
  }
  for await (const chunk of chunks) {
    let offset = 0;
    while (offset < chunk.length) {
      if (count >= starts.length) throw new Error("excess scout data");
      const copied = chunk.copy(pixels, scoutBytes + filled, offset);
      offset += copied;
      filled += copied;
      if (filled < scoutBytes) break;
      if (count) {
        const next = changes(pixels);
        record(count - 1, next);
        previous = current;
        current = next;
      }
      pixels.copy(pixels, 0, scoutBytes);
      filled = 0;
      count++;
    }
  }
  if (filled || count !== starts.length) throw new Error("incomplete scout");
  record(count - 1, quiet);
  const selected = new Set([0, starts.length - 1]);
  const retained = [...candidates.values()].flat().sort((a, b) => a.index - b.index);
  const cuts = retained.filter(c => c.cut).map(c => c.index);
  const peaks = [...candidates.values()].map(bucket =>
    bucket.reduce((best, c) => c.strength > best.strength ? c : best).index);
  for (const i of anchors.values()) selected.add(i);
  // Preserve both sides for real adjacent-frame motion. Reserve a pass for
  // the strongest change in each time bin before spending spare capacity.
  const ranked = retained.sort((a, b) => b.strength - a.strength).map(c => c.index);
  const pairs = () => Math.floor((budget - selected.size) / 2);
  const boundaries = distribute(cuts, pairs());
  const details = distribute(peaks.filter(i => hints[i] !== boundary), pairs() - boundaries.length);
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
  const indices = [...selected].sort((a, b) => a - b);
  return {
    indices,
    cuts: new Set(indices.filter(i => hints[i] === boundary)),
    changes: new Set(indices.filter(i => hints[i] !== 0)),
  };
}

// A linear sum of hundreds of eq() terms can exceed FFmpeg's expression
// depth limit. Branch on the median so each frame visits O(log budget) nodes.
export function selectExpression(indices: number[]): string {
  if (indices.length === 1) return `eq(n,${indices[0]})`;
  const mid = indices.length >> 1;
  return `if(lt(n,${indices[mid]}),${selectExpression(indices.slice(0, mid))},${selectExpression(indices.slice(mid))})`;
}
