const FILLERS = new Set(['um', 'uh', 'erm', 'er', 'hmm']);
const MAX_WORDS = 2000;

function normalize(text) {
  return text.normalize('NFKC').toLowerCase().replaceAll('’', "'").match(/[a-z]+(?:'[a-z]+)?|[0-9]+/g) ?? [];
}
function words(input, reference) {
  if (!Array.isArray(input)) throw new Error('Invalid word array');
  const result = [];
  for (const entry of input) {
    if (!entry || typeof entry.text !== 'string' || !Number.isFinite(entry.start) || !Number.isFinite(entry.end)
      || entry.start < 0 || entry.end < entry.start || (reference && entry.end === entry.start)) throw new Error(reference ? 'Invalid reference timing' : 'Invalid prediction timing');
    for (const text of normalize(entry.text)) result.push({text,start:entry.start,end:entry.end});
  }
  if (result.length > MAX_WORDS) throw new Error('Word array exceeds evaluation limit');
  return result;
}
function median(values) {
  if (!values.length) return null;
  values.sort((a,b) => a-b); const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle-1]+values[middle])/2;
}
function align(reference, predicted) {
  const n=reference.length, m=predicted.length;
  const matrix=Array.from({length:n+1},()=>new Uint32Array(m+1));
  for(let i=0;i<=n;i++) matrix[i][0]=i;
  for(let j=0;j<=m;j++) matrix[0][j]=j;
  for(let i=1;i<=n;i++) for(let j=1;j<=m;j++) matrix[i][j]=Math.min(matrix[i-1][j]+1,matrix[i][j-1]+1,matrix[i-1][j-1]+Number(reference[i-1].text!==predicted[j-1].text));
  let i=n,j=m;const errors={substitutions:0,deletions:0,insertions:0}, matched=[];
  while(i||j) {
    const unequal=i&&j ? Number(reference[i-1].text!==predicted[j-1].text) : 0;
    if(i&&j&&matrix[i][j]===matrix[i-1][j-1]+unequal) {
      if(unequal) errors.substitutions++; else matched.push([reference[i-1],predicted[j-1]]);
      i--;j--;
    } else if(i&&matrix[i][j]===matrix[i-1][j]+1) { errors.deletions++;i--; }
    else { errors.insertions++;j--; }
  }
  return {errors,matched};
}

/** Screening only: auto-alignment, concurrent speakers and transcription may be wrong. */
export function assessTranscription(reference, predicted, options = {}) {
  const timing=options.referenceTiming ?? 'automatic-alignment';
  const tolerance=options.toleranceSeconds ?? 0.25;
  if (!['automatic-alignment','human-verified'].includes(timing)) throw new Error('Invalid reference timing provenance');
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1) throw new Error('Invalid timing tolerance');
  const r=words(reference,true), p=words(predicted,false), rf=r.filter(x=>FILLERS.has(x.text)), pf=p.filter(x=>FILLERS.has(x.text));
  // Find a maximum one-to-one matching; a greedy nearest match can consume a
  // reference that is the only possible match for a later prediction.
  const choices = pf.map(item => item.start === item.end ? [] : rf.map((entry,index)=>({entry,index}))
    .filter(({entry})=>entry.text===item.text && item.start<=entry.end+tolerance && item.end>=entry.start-tolerance)
    .sort((a,b)=>Math.abs(a.entry.start-item.start)-Math.abs(b.entry.start-item.start)||a.index-b.index)
    .map(({index})=>index));
  const assignments = new Map();
  function assign(prediction, seen) {
    for (const index of choices[prediction]) {
      if (seen.has(index)) continue;
      seen.add(index);
      if (!assignments.has(index) || assign(assignments.get(index), seen)) {
        assignments.set(index, prediction); return true;
      }
    }
    return false;
  }
  let matched = 0;
  for (let i=0;i<pf.length;i++) if (assign(i,new Set())) matched++;
  const ordinaryRef=r.filter(x=>!FILLERS.has(x.text)), ordinaryPred=p.filter(x=>!FILLERS.has(x.text));
  const {errors,matched: aligned}=align(ordinaryRef,ordinaryPred);
  const timed=aligned.filter(([,item])=>item.start<item.end);
  let longest=0, run=0, previous;
  for(const item of p){run=item.text===previous?run+1:1;longest=Math.max(longest,run);previous=item.text;}
  const total=errors.substitutions+errors.deletions+errors.insertions;
  return {
    filler:{reference:rf.length,predicted:pf.length,matched,unmatchedPredictions:pf.length-matched,recall:rf.length?matched/rf.length:null,precisionProxy:pf.length?matched/pf.length:null,invalidPredictedTimestamps:pf.filter(x=>x.start===x.end).length},
    ordinary:{reference:ordinaryRef.length,predicted:ordinaryPred.length,errors,wer:ordinaryRef.length?total/ordinaryRef.length:null},
    timing:{reference:timing,matchedWords:timed.length,medianStartErrorSeconds:median(timed.map(([a,b])=>Math.abs(a.start-b.start))),medianEndErrorSeconds:median(timed.map(([a,b])=>Math.abs(a.end-b.end)))},
    hallucinations:{ordinaryInsertions:errors.insertions,longestIdenticalTokenRun:longest,nonAsciiLetterCount:predicted.reduce((sum,item)=>sum+[...item.text].filter(char=>char.codePointAt(0)>127 && /\p{L}/u.test(char)).length,0),verification:'unavailable'},
    warning:'Exploratory transcription screening; unmatched words and automatic alignment do not establish acoustic truth, hallucinations or safe edit boundaries.',
  };
}
