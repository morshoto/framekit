// Offline evaluator only. Reference intervals are supplied after the trial and
// never imported by a planner or analyzer. Times are half-open seconds at 24 fps.
const length = ([start,end]) => end-start;
const overlap = ([a,b],[c,d]) => Math.max(0,Math.min(b,d)-Math.max(a,c));
const ratio = (a,b) => b > 0 ? a/b : null;

function range(source, {start,end}) {
  if (!source || !Number.isSafeInteger(source.frames) || !Number.isFinite(start)
    || !Number.isFinite(end) || !(0 <= start && start < end && end <= source.frames/24 + 1e-8)) {
    throw new Error('Unknown source or invalid range');
  }
  return [start,end];
}

function iou(a,b) {
  const common = overlap(a,b);
  return common/(length(a)+length(b)-common);
}

export function measureSelection(source, shot) {
  const selected = range(source,shot);
  if (selected.some(t => Math.abs(t*24-Math.round(t*24)) > 1e-6)) throw new Error('Off-grid selection');
  const {action,allow} = source;
  return {
    iou:iou(selected,action),
    lost:length(action)-overlap(selected,action),
    unwanted:length(selected)-overlap(selected,allow),
    coverage:overlap(selected,action)/length(action),
    boundaryError:selected.map((t,i) => Math.abs(t-action[i])),
  };
}

function unique(items,key) {
  const indexed = new Map(items.map(item => [key(item),item]));
  if (indexed.size !== items.length) throw new Error('Duplicate source or query');
  return indexed;
}

// The denominator is the frozen query list, including unanswered positives.
// Negative queries have no recall denominator and are reported separately.
export function scoreRetrieval(refs,queries,responses) {
  const normalize = s => s.trim().toLowerCase();
  const inputs = unique(refs,r => r.file);
  const expected = unique(queries,normalize);
  const answers = unique(responses,r => normalize(r.query));
  for (const key of answers.keys()) if (!expected.has(key)) throw new Error('Unexpected query');
  const events = [...expected.keys()].map(query => {
    const cores = ref => ref.events.filter(e => normalize(e.query) === query).map(e => e.core);
    const present = refs.some(ref => cores(ref).length);
    const results = answers.get(query)?.results ?? [];
    const seen = new Set();
    const ranked = results.slice(0,3).map((shot,i) => {
      const source = inputs.get(shot.file);
      const interval = range(source,shot);
      const best = Math.max(0,...cores(source).map(core => iou(interval,core)));
      const key = JSON.stringify([source.sha256,...interval]);
      const duplicate = seen.has(key);
      seen.add(key);
      return {rank:i+1,iou:best,duplicate,match:best >= 0.30};
    });
    const firstHit = ranked.find(item => item.match)?.rank ?? null;
    return {query,present,firstHit,ranked,bestIoU:Math.max(0,...ranked.map(item => item.iou)),
      status:present ? firstHit ? 'hit' : 'miss' : !answers.has(query) ? 'unanswered' : ranked.length ? 'false-positive' : 'abstained',
      duplicates:ranked.filter(item => item.duplicate).length,
      falseMatches:ranked.filter(item => !item.match).length};
  });
  const positives = events.filter(item => item.present);
  return {events,recall:Object.fromEntries([1,3].map(k => [k,ratio(positives.filter(e => e.firstHit && e.firstHit <= k).length,positives.length)]))};
}

function union(ranges) {
  const groups = [];
  for (const [start,end] of [...ranges].sort((a,b) => a[0]-b[0])) {
    const prior = groups.at(-1);
    if (prior && prior[1] >= start) prior[1] = Math.max(end,prior[1]);
    else groups.push([start,end]);
  }
  return groups;
}
const seconds = spans => spans.reduce((sum,item) => sum+length(item),0);
const intersection = (a,b) => a.reduce((sum,x) => sum+b.reduce((n,y) => n+overlap(x,y),0),0);

function totals(rows) {
  const sum = key => rows.reduce((total,row) => total+row[key],0);
  const detected = sum('detected'), labeled = sum('labeled'), common = sum('common');
  return {detected,labeled,common,precision:ratio(common,detected),recall:ratio(common,labeled)};
}

export function scoreQuality(refs,observations) {
  const labels = unique(refs,r => r.file);
  const inputs = unique(observations,r => r.source);
  for (const source of inputs.keys()) if (!labels.has(source)) throw new Error('Unexpected source');
  const unavailable = refs.filter(ref => !Array.isArray(inputs.get(ref.file)?.quality)).map(ref => ref.file);
  const available = refs.filter(ref => !unavailable.includes(ref.file));
  function measure(ref,kind) {
    const truth = union(kind ? ref.quality[kind] ?? [] : Object.values(ref.quality).flat());
    const actual = union(inputs.get(ref.file).quality.filter(q => !kind || q.kind === kind).map(q => range(ref,q)));
    const detected = seconds(actual);
    return {file:ref.file,detected,labeled:seconds(truth),common:intersection(truth,actual),
      centroid:ratio(actual.reduce((n,[a,b]) => n+(b*b-a*a)/2,0),detected),
      protectedOverlap:ref.action ? intersection([ref.action],actual) : null};
  }
  const files = available.map(ref => measure(ref));
  const names = new Set(available.flatMap(ref => [...Object.keys(ref.quality),...inputs.get(ref.file).quality.map(q => q.kind)]));
  const kinds = Object.fromEntries([...names].map(kind => {
    const rows = available.map(ref => measure(ref,kind));
    return [kind,{...totals(rows),files:rows}];
  }));
  return {unavailable,files,pooled:totals(files),kinds};
}

// Untransformed shots only: 24 fps, identically sampled RGB frames, 48 kHz
// mono PCM. Independent decoding is the evaluator's responsibility.
export function compareDecodedShot({first,frames,frameBytes},source,rendered,original,output) {
  if (![first,frames,frameBytes].every(Number.isSafeInteger) || first < 0 || frames < 1 || frameBytes < 1
    || source.length % frameBytes || source.length < (first+frames)*frameBytes || rendered.length !== frames*frameBytes
    || original.length < (first+frames)*2000 || output.length !== frames*2000) throw new Error('Incomplete decoded shot');
  let worstMae = 0, ambiguousFrames = 0, offsetEvidence = 0, early = 0, late = 0;
  for (let i=0; i<frames; i++) {
    const error = frame => {
      if (frame < 0 || frame >= source.length/frameBytes) return Infinity;
      let total = 0;
      for (let j=0; j<frameBytes; j++) total += Math.abs(source[frame*frameBytes+j]-rendered[i*frameBytes+j]);
      return total/frameBytes;
    };
    const actual = error(first+i);
    worstMae = Math.max(worstMae,actual);
    const previous = error(first+i-1), next = error(first+i+1);
    if (Math.min(previous,next) <= actual+0.1) ambiguousFrames++;
    early = previous+0.1 < actual ? early+1 : 0;
    late = next+0.1 < actual ? late+1 : 0;
    offsetEvidence = Math.max(offsetEvidence,early,late);
  }
  let xx = 0, yy = 0, xy = 0;
  for (let i=0; i<output.length; i++) {
    const x = original[first*2000+i], y = output[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Invalid decoded PCM');
    if (i < 480 || i >= output.length-480) continue;
    xx += x*x; yy += y*y; xy += x*y;
  }
  const correlation = ratio(xy,Math.sqrt(xx*yy));
  const rmsRatio = xx ? Math.sqrt(yy/xx) : null;
  const matched = offsetEvidence < Math.min(3,frames) && worstMae <= 8 && (xx ? correlation >= 0.90 && rmsRatio >= 0.5 && rmsRatio <= 2 : yy/(output.length-960) <= 1e-8);
  return {worstMae,ambiguousFrames,offsetEvidence,correlation,rmsRatio,matched};
}
