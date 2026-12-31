// Supply one brief per clean session. Keep annotations and comparisons evaluator-only.
export const treatmentBriefs = {
  luxury: { seconds: [30, 45], prompt: "For design-conscious coffee lovers, build anticipation through tactile detail, unhurried brewing and a lingering payoff." },
  social: { seconds: [15, 20], prompt: "For scrolling coffee fans, lead with the payoff, then use quick, energetic highlights to sell the ritual." },
  tutorial: { seconds: [45, 60], prompt: "For a first-time brewer, show preparation, assembly, brewing and serving in order. Hold each step long enough to follow." },
} as const;

type Treatment = keyof typeof treatmentBriefs;
type Span = { start: number; end: number };
type Annotations = {
  sourceDigest: string;
  frames: number;
  roles: (Span & { role: string })[];
  forbidden: Span[];
  actions?: Partial<Record<Treatment, Span[]>>;
  required: Record<Treatment, string[]>;
};
type Cut = { sourceDigest: string; shots: Span[] };
type Coverage = {
  frames: number;
  unmappedFrames: number;
  actions: { complete: number; required: number } | null;
};
type Measurement = { frames: number; runs: number; signature: [string, number, number][] };

function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}

/**
 * Score independently verified, contiguous 1x picture mappings at 24 fps.
 * End frames are exclusive. Titles and planner-supplied labels carry no weight.
 * This cannot verify an export, establish annotation provenance or grade taste.
 */
export function compareTreatments(key: Annotations, cuts: Record<Treatment, Cut>) {
  const pacing: Partial<Record<Treatment, { shots: number; medianFrames: number }>> = {};
  const names = Object.keys(treatmentBriefs) as Treatment[];
  const valid = ({ start, end }: Span) => Number.isSafeInteger(start) && Number.isSafeInteger(end)
    && start >= 0 && start < end && end <= key.frames;
  const roles = [...key.roles].sort((a, b) => a.start - b.start);
  if (!/^[a-f0-9]{64}$/.test(key.sourceDigest) || !Number.isSafeInteger(key.frames) || key.frames <= 0
    || names.some(name => key.actions?.[name]?.some(action => !valid(action)))
    || !key.forbidden.every(valid) || !roles.length
    || roles.some((span, i) => !valid(span) || !span.role.trim() || (i > 0 && roles[i - 1]!.end > span.start))
    || names.some(name => !key.required[name]?.length || key.required[name].some(role => !roles.some(span => span.role === role)))) {
    throw new Error("Invalid or ambiguous annotation ledger");
  }

  const failures = new Set<string>();
  const unsupported: string[] = [];
  const matches: [Treatment, Treatment][] = [];
  const actionGaps: Partial<Record<Treatment, { absent: number; interrupted: number }>> = {};
  const coverage: Partial<Record<Treatment, Coverage>> = {};
  const measurements: Partial<Record<Treatment, Measurement>> = {};
  for (const name of names) {
    const cut = cuts[name];
    if (cut?.sourceDigest !== key.sourceDigest) { failures.add(name + ":source"); continue; }
    if (!cut.shots.length || !cut.shots.every(valid)) { failures.add(name + ":range"); continue; }
    // Measure the supplied shot boundaries before collapsing repeated roles.
    const lengths = cut.shots.map(shot => shot.end - shot.start).sort((a, b) => a - b);
    const middle = Math.floor(lengths.length / 2);
    const medianFrames = lengths.length % 2 ? lengths[middle]! : (lengths[middle - 1]! + lengths[middle]!) / 2;
    pacing[name] = { shots: lengths.length, medianFrames };
    const actions = key.actions?.[name];
    let actionCoverage: Coverage["actions"] = null;
    if (!actions?.length) unsupported.push(name + ":action-intervals");
    else {
      // Merge only when both source and output are continuous. A single
      // missing frame or a jump back in time interrupts a mandatory action.
      const spans: Span[] = [];
      for (const shot of cut.shots) {
        const last = spans.at(-1);
        if (last && last.end === shot.start) last.end = shot.end;
        else spans.push({ ...shot });
      }
      const complete = actions.filter(action =>
        spans.some(span => span.start <= action.start && action.end <= span.end)).length;
      // Count actions, not repeated output frames. Even full frame coverage
      // in the wrong order cannot establish an uninterrupted action.
      const absent = actions.filter(action =>
        !spans.some(span => span.start < action.end && action.start < span.end)).length;
      actionGaps[name] = { absent, interrupted: actions.length - complete - absent };
      actionCoverage = { complete, required: actions.length };
      if (complete !== actions.length) failures.add(name + ":incomplete-action");
    }
    const runs: { role: string; frames: number }[] = [];
    let frames = 0;
    for (const { start, end } of cut.shots) {
      frames += end - start;
      if (key.forbidden.some(span => span.start < end && start < span.end)) failures.add(name + ":forbidden");
      for (const span of roles) {
        const dwell = Math.min(end, span.end) - Math.max(start, span.start);
        if (dwell <= 0) continue;
        const last = runs.at(-1);
        if (last?.role === span.role) last.frames += dwell;
        else runs.push({ role: span.role, frames: dwell });
      }
    }
    const [min, max] = treatmentBriefs[name].seconds;
    if (frames < min * 24 || frames > max * 24) failures.add(name + ":duration");
    // Count each output occurrence, including repeated uses of an unmapped source range.
    const unmappedFrames = frames - runs.reduce((sum, run) => sum + run.frames, 0);
    coverage[name] = { frames, unmappedFrames, actions: actionCoverage };
    if (unmappedFrames !== 0) {
      failures.add(name + ":unmapped");
      continue;
    }
    const required = key.required[name];
    let next = 0;
    for (const run of runs) if (run.role === required[next]) next++;
    if (next < required.length) {
      failures.add(name + (required.every(role => runs.some(run => run.role === role)) ? ":order" : ":missing"));
    }
    const signature = runs.map(({ role, frames: dwell }): [string, number, number] => {
      const divisor = gcd(dwell, frames);
      return [role, dwell / divisor, frames / divisor];
    });
    for (const other of names) {
      if (JSON.stringify(measurements[other]?.signature) === JSON.stringify(signature)) matches.push([other, name]);
    }
    measurements[name] = { frames, runs: runs.length, signature };
  }
  return { pacing, measurements, coverage, actionGaps, matches, unsupported, failures: [...failures], creativeAcceptance: "unassessed" as const };
}
