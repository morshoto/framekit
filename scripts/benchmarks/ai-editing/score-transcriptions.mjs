// Score explicit local cases; input provenance is reported, not authenticated.
import { readFile, writeFile } from 'node:fs/promises';
import { assessTranscription } from './transcription-metrics.mjs';

const [output,...paths]=process.argv.slice(2);
if(!output || paths.length===0) throw new Error('Usage: node score-transcriptions.mjs NEW_OUTPUT_JSON CASE_JSON...');
const cases=[];
for(const path of paths){
  const input=JSON.parse(await readFile(path,'utf8'));
  if(!input || !Array.isArray(input.reference) || !Array.isArray(input.hypothesis)) throw new Error('Case requires reference and hypothesis arrays');
  const adapt=values=>values.map(({word,text,start,end})=>({text:text ?? word,start,end}));
  const result=assessTranscription(adapt(input.reference),adapt(input.hypothesis),{referenceTiming:input.referenceTiming ?? 'automatic-alignment'});
  cases.push({case:input.case ?? null,offset:input.offset ?? null,model:input.model ?? null,configuration:input.configuration ?? null,metrics:result});
}
await writeFile(output,JSON.stringify({version:1,provenance:'case metadata is caller-declared',cases},null,2)+'\n',{flag:'wx'});
