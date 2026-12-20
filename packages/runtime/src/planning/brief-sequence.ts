export interface SequenceTake {
  id: string;
  digest: string;
  start: number;
  end: number;
  protectedStart: number;
  protectedEnd: number;
  score: number;
}

export interface SequenceEvent<T extends SequenceTake> {
  name: string;
  required: boolean;
  candidates: T[];
}

/** Bounded joint search over an agent's narrative order, using integer frame budgets. */
export function chooseBriefSequence<T extends SequenceTake>(events: SequenceEvent<T>[], min: number, max: number) {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || min > max
    || !events.length || events.length > 12 || new Set(events.map(event => event.name)).size !== events.length)
    throw new Error("INVALID_SEQUENCE: require distinct events and a valid duration budget");
  const missing = events.filter(event => event.required && !event.candidates.length).map(event => event.name);
  const request = (reason: string) => ({ status: "needs-input" as const, missing, reason });
  if (missing.length) return request("Provide footage or stronger evidence for the missing events.");
  type State = { score: number; min: number; max: number; chosen: { event: string; take: T }[]; key: string };
  let beam: State[] = [{ score: 0, min: 0, max: 0, chosen: [], key: "" }];
  const order = (a: State, b: State) => b.score - a.score || a.key.localeCompare(b.key);
  let bounded = false;
  for (const event of events) {
    if (event.candidates.length > 32) throw new Error("INVALID_SEQUENCE: too many alternatives");
    const next = event.required ? [] : [...beam];
    for (const take of event.candidates) {
      if (!take.digest || !take.id || !Number.isFinite(take.score)
        || ![take.start, take.end, take.protectedStart, take.protectedEnd].every(Number.isSafeInteger)
        || take.start < 0 || take.start > take.protectedStart || take.protectedStart >= take.protectedEnd || take.protectedEnd > take.end)
        throw new Error("INVALID_SEQUENCE: invalid protected action");
      for (const state of beam) {
        const shortest = state.min + take.protectedEnd - take.protectedStart;
        if (shortest > max || state.chosen.some(item => item.take.digest === take.digest)) continue;
        next.push({ score: state.score + take.score, min: shortest, max: state.max + take.end - take.start,
          chosen: [...state.chosen, { event: event.name, take }], key: state.key + JSON.stringify([event.name, take.id]) });
      }
    }
    bounded ||= next.length > 1024;
    beam = next.sort(order).slice(0, 1024);
  }
  const best = beam.find(state => state.max >= min && state.chosen.length);
  if (!best) return request("No distinct takes fit the budget in the bounded search. Supply alternatives or revise duration.");
  let excess = Math.max(0, best.max - max);
  const shots = best.chosen.map(({ event, take }, index) => {
    const removable = take.end - take.start - (take.protectedEnd - take.protectedStart);
    const later = best.chosen.slice(index + 1).reduce((sum, { take: t }) =>
      sum + t.end - t.start - (t.protectedEnd - t.protectedStart), 0);
    const trim = Math.max(excess - later, Math.min(removable, Math.ceil(excess / (best.chosen.length - index))));
    const lead = Math.max(trim - (take.end - take.protectedEnd), Math.min(take.protectedStart - take.start, Math.floor(trim / 2)));
    excess -= trim;
    return { event, take, start: take.start + lead, end: take.end - (trim - lead) };
  });
  return { status: "proposed" as const, missing, shots, bounded };
}
