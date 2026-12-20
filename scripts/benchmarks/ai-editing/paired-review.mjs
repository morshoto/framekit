// node paired-review.mjs NEW_DIRECTORY CASES.json [...CASES.json]
// node paired-review.mjs --score DIRECTORY BALLOT.json [...BALLOT.json]
import { randomInt, randomUUID } from 'node:crypto';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyAsset } from './corpus.mjs';
import { prepareOutputDirectory } from './music-quality.mjs';

const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const choices = ['A','B','tie','uncertain'];

export function summarizeListening(id, packageId, votes) {
  const reviewers = new Set();
  const counts = { A:0, B:0, tie:0, uncertain:0 };
  for (const vote of votes) {
    if (vote.id !== id || vote.packageId !== packageId || !choices.includes(vote.choice)
      || ![vote.reviewer, vote.rationale, vote.context].every(text => typeof text === 'string' && text.trim())
      || reviewers.has(vote.reviewer.trim())) throw new Error('Invalid, duplicate or stale review');
    reviewers.add(vote.reviewer.trim());
    counts[vote.choice]++;
  }
  const status = !votes.length ? 'UNREVIEWED' : counts.uncertain ? 'REVIEW_REQUIRED'
    : Object.values(counts).filter(Boolean).length > 1 ? 'DISAGREEMENT'
    : counts.tie ? 'TIE' : counts.A ? 'A' : 'B';
  return { status, counts };
}

// Reuse the same logic for the offline review and its regression tests.
// Drafts include every case. Only untouched cases may be omitted on export.
export function reviewSession(packageId,cases) {
  const fields = entry => ['choice',...(entry.ratings ?? [])];
  const options = ['A','B','tie','uncertain'];
  const started = (row,i) => fields(cases[i]).some(key=>row[key]) || row.rationale.trim();
  const complete = (row,i) => fields(cases[i]).every(key=>options.includes(row[key])) && row.rationale.trim();
  function restore(input,draft=false) {
    if (!Array.isArray(input) || !input.length || new Set(input.map(r=>r.id)).size!==input.length
      || (draft && input.length!==cases.length)) throw new Error('Invalid or duplicate review');
    const {reviewer,context}=input[0];
    const rows=cases.map(entry=>({id:entry.id,packageId,reviewer,context,rationale:'',
      ...Object.fromEntries(fields(entry).map(key=>[key,'']))}));
    for (const row of input) {
      const i=cases.findIndex(entry=>entry.id===row.id);
      if (i<0 || row.packageId!==packageId || row.reviewer!==reviewer || row.context!==context
        || ![reviewer,context,row.rationale].every(value=>typeof value==='string' && (draft || value.trim()))
        || fields(cases[i]).some(key=>!options.includes(row[key]) && !(draft && row[key]===''))
        || Object.keys(row).some(key=>!Object.hasOwn(rows[i],key))) throw new Error('Invalid, mixed or stale review');
      rows[i]={...row};
    }
    return rows;
  }
  function exportVotes(rows) {
    const valid=restore(rows,true);
    if (!valid[0].reviewer.trim() || !valid[0].context.trim() || valid.some((row,i)=>started(row,i) && !complete(row,i))) {
      throw new Error('Review incomplete');
    }
    return valid.filter(complete);
  }
  function merge(rows,imported) {
    const incoming=restore(imported);
    return rows.map((row,i)=>{
      const next=incoming[i];
      if (['reviewer','context'].some(key=>row[key] && row[key]!==next[key])
        || (started(next,i) && [...fields(cases[i]),'rationale'].some(key=>row[key] && row[key]!==next[key]))) {
        throw new Error('Review conflict');
      }
      return started(next,i) ? next : {...row,reviewer:next.reviewer,context:next.context};
    });
  }
  return {progress:rows=>rows.filter(complete).length,restore,exportVotes,merge};
}

// Embed this same self-contained function in each offline page.
export function bindReviewControls(document, packageId, sessionFactory=reviewSession) {
  const players = document.querySelectorAll('video,audio');
  function pauseOthers(active) {
    for (const player of players) if (player !== active && !player.paused) player.pause();
  }
  for (const player of players) {
    player.addEventListener('play', () => { if (!player.paused) pauseOthers(player); });
    if (!player.hasAttribute?.('data-blind-audio')) continue;
    const wrapper=player.parentElement;
    const play=wrapper.querySelector('[data-play]');
    const seek=wrapper.querySelector('[type=range]');
    play.onclick=async()=>{
      if (!player.paused) { player.pause(); return; }
      pauseOthers(player);
      try { await player.play(); }
      catch { document.querySelector('[role=status]').textContent='Playback unavailable · 再生できません'; }
    };
    wrapper.querySelector('[data-start]').onclick=()=>{ player.pause(); player.currentTime=0; };
    player.addEventListener('play',()=>{play.textContent='Ⅱ 一時停止';});
    player.addEventListener('pause',()=>{play.textContent='▶ 再生';});
    player.addEventListener('timeupdate',()=>{
      if (player.duration) seek.value=String(Math.round(1000*player.currentTime/player.duration));
    });
    seek.oninput=()=>{
      if (Number.isFinite(player.duration)) player.currentTime=Number(seek.value)*player.duration/1000;
    };
  }
  for (const jump of document.querySelectorAll('[data-time]')) {
    jump.onclick = () => {
      pauseOthers();
      for (const media of jump.closest('section').querySelectorAll('video,audio')) {
        media.currentTime = Math.max(0, Number(jump.dataset.time)-1.5);
      }
    };
  }
  const form=document.querySelector('form');
  const sections=[...form.querySelectorAll('section')];
  const cases=sections.map(s=>({id:s.dataset.id,ratings:[...s.querySelectorAll('[data-rating]')].map(el=>el.dataset.rating)}));
  const session=sessionFactory(packageId,cases);
  const status=document.querySelector('[role=status]');
  const progress=document.querySelector('#progress');
  const key='framekit-review:'+packageId;
  const read=()=>sections.map((s,i)=>({packageId,id:cases[i].id,reviewer:form.elements.reviewer.value.trim(),
    context:form.elements.context.value.trim(),choice:s.querySelector('select').value,rationale:s.querySelector('[name=notes]').value,
    ...Object.fromEntries([...s.querySelectorAll('[data-rating]')].map(el=>[el.dataset.rating,el.value]))}));
  function display(rows) {
    for (const name of ['reviewer','context']) form.elements[name].value=rows[0][name];
    sections.forEach((s,i)=>{
      s.querySelector('select').value=rows[i].choice;
      s.querySelector('[name=notes]').value=rows[i].rationale;
      for (const el of s.querySelectorAll('[data-rating]')) el.value=rows[i][el.dataset.rating];
    });
  }
  function update(rows) {
    progress.textContent=session.progress(rows)+' / '+sections.length+' complete · 回答済み';
  }
  let previous;
  function save() {
    const rows=read();
    update(rows);
    try {
      if (localStorage.getItem(key)!==previous) throw new Error('Concurrent edit');
      const draft=JSON.stringify(rows);
      localStorage.setItem(key,draft);
      if (localStorage.getItem(key)!==draft) throw new Error('Storage unavailable');
      previous=draft;
      status.textContent='Draft saved locally · 下書き保存済み';
    } catch {
      status.textContent='Draft could not be saved. Export JSON before closing. · 自動保存できません。JSONを保存してください。';
    }
  }
  if (sections.length) {
    try {
      previous=localStorage.getItem(key);
      if (previous!==null) {
        display(session.restore(JSON.parse(previous),true));
        status.textContent='Draft restored · 下書きを復元しました';
      }
    } catch { previous=undefined; status.textContent='Draft unavailable. Import saved JSON. · 自動復元できません。JSONを読み込んでください。'; }
    update(read());
    form.oninput=form.onchange=event=>{if(event.target.type!=='range') save();};
    document.querySelector('#resume').onchange=async event=>{
      const file=event.target.files[0];
      event.target.value='';
      if (!file) return;
      try {
        const imported=JSON.parse(await file.text());
        display(session.merge(read(),imported));
        save();
      } catch { status.textContent='Invalid or conflicting review. No changes made. · 読み込めません。現在の回答を保持します。'; }
    };
  }
  form.onsubmit=event=>{
    event.preventDefault();
    if (!form.elements.reviewer.value.trim() || !form.elements.context.value.trim()) {
      status.textContent='Please enter a reviewer and listening conditions.'; return;
    }
    let votes;
    try { votes=session.exportVotes(read()); }
    catch { status.textContent='Complete all started ratings and notes. · 入力中の項目は全評価と理由を記入してください。';return; }
    if (!votes.length) { status.textContent='Select a case to review first.'; return; }
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob([JSON.stringify(votes,null,2)],{type:'application/json'}));
    link.download='framekit-review-'+packageId+'.json'; link.click(); setTimeout(()=>URL.revokeObjectURL(link.href),1000);
    status.textContent=votes.length+' / '+sections.length+' exported · 件を出力しました';
  };
}

function reviewPage(packageId, rows) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Framekit · Listening review</title>
<style>
body{font:16px/1.55 system-ui,sans-serif;background:#f3f5f7;color:#152135;max-width:1120px;margin:auto;padding:clamp(.5rem,3vw,2rem)}
h1{letter-spacing:-.04em}details{font-size:.85rem;margin:.5rem 0;color:#45576a}summary{cursor:pointer}
.ratings{display:flex;gap:.5rem;flex-wrap:wrap;margin:1rem 0}.ratings label{flex:auto}.ratings select{display:block;margin:.3rem 0;width:100%}
input,select{box-sizing:border-box;max-width:100%;border:1px solid #aebabf;border-radius:5px;background:white;color:inherit}
aside{border-radius:12px;box-shadow:0 2px 8px #13253912}#progress{margin-right:1rem}section:focus-within{border-color:#197776}
@media(max-width:630px){aside{position:static!important}section{padding:1rem!important}input{margin:0!important}}
section{background:white;padding:1.5rem;margin:1rem 0;border:1px solid #d6dde5;border-radius:12px}
aside{position:sticky;top:0;z-index:2;background:#e4f0f3;padding:.7rem;border-bottom:1px solid #ccd}h2{margin:0}small{display:block;color:#54647a;overflow-wrap:anywhere}.media{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr));gap:1rem}
div.listener{background:#f3f6f9;padding:.7rem;border-radius:10px}.listener strong{display:block;padding-left:.3rem}
.listener input{width:98%;padding:0;accent-color:#134f67}.listener button[data-start]{background:#e1e9ee;color:#235469}
video,audio{width:100%;display:block;max-height:230px}button,input,select{font:inherit;padding:.5rem;margin:.4rem}
button{background:#134f67;color:white;border:0;border-radius:6px;cursor:pointer}input[name=notes]{width:60%;max-width:36rem}
</style><h1>Framekit · Listening review</h1>
<p>Compare Original, A and B at the indicated times. Choose the better edit, a tie, or uncertain. Skip any case. Choices express preferences, never automatic acceptance. Notes and downloads stay on this device.</p>
<aside><strong id="progress"></strong> <span role="status"></span><br>
<label>Resume · 再開 <input type="file" accept=".json" id="resume"></label><button type="submit" form="review">Export JSON · 保存</button></aside>
<p>下書きはこの端末に保存されます。元音声と A・B を聴き、各項目で良い方、同等（tie）、判断困難（uncertain）を選び、理由を書いてください。再開には保存した JSON を使用できます。</p>
<form id="review"><label>Reviewer · 記入者 <input required name="reviewer"></label><label>Listening conditions · 確認環境 <input required name="context" placeholder="e.g. headphones"></label>
${rows.join('\n')}
<button>Save review JSON · 回答を保存</button></form>
<script>(${bindReviewControls.toString()})(document, ${JSON.stringify(packageId)},${reviewSession.toString()});</script></html>`;
}

export async function buildReview(cases, output) {
  if (!cases.length || new Set(cases.map(item => item.id)).size !== cases.length) throw new Error('Missing or duplicate cases');
  await prepareOutputDirectory(output);
  const packageId = randomUUID();
  const rows = [], records = [];
  for (const [index,item] of cases.entries()) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(item.id) || !item.questions.length || !item.timestamps.every(n => Number.isFinite(n) && n >= 0)) throw new Error('Invalid review case');
    const [A,B] = randomInt(2) ? ['candidate','baseline'] : ['baseline','candidate'];
    const players = [], files = {};
    for (const [label,key] of Object.entries({ Original:'source', A, B })) {
      const asset = item[key];
      const suffix = extname(asset.path).toLowerCase();
      if (!['.mp4','.webm','.mov','.wav','.mp3','.m4a','.ogg','.flac'].includes(suffix)) throw new Error('Unsupported review media');
      const file = `${index}-${label}${suffix}`;
      await verifyAsset(asset.path,asset.sha256);
      await copyFile(asset.path, join(output,file));
      await verifyAsset(join(output,file),asset.sha256);
      files[key] = { file, sha256:asset.sha256, version:asset.version };
      const tag = ['.mp4','.webm','.mov'].includes(suffix) ? 'video' : 'audio';
      if (tag==='audio' && item.blindAudio) {
        players.push(`<div class="listener"><strong>${label}</strong>
          <audio data-blind-audio preload="metadata" src="${file}"></audio>
          <button type="button" data-play aria-label="${label} play or pause">▶ 再生</button>
          <button type="button" data-start aria-label="${label} restart">↺ 最初へ</button>
          <input type="range" value="0" min="0" max="1000" aria-label="${label} playback position"></div>`);
      } else players.push(`<div><strong>${label}</strong><${tag} controls preload="metadata" src="${file}"></${tag}></div>`);
    }
    const { id, brief, timestamps, questions, measurements, ratings=[] } = item;
    const labels={intelligibility:'Intelligibility · 聞き取りやすさ',rhythm:'Rhythm · 間の自然さ',balance:'Balance · 音量バランス'};
    if (!Array.isArray(ratings) || new Set(ratings).size!==ratings.length || ratings.some(key=>!Object.hasOwn(labels,key))) {
      throw new Error('Unknown or duplicate rating');
    }
    records.push({ id, brief, timestamps, questions, measurements, ratings, files, A, B, listening:summarizeListening(id,packageId,[]) });
    rows.push(`<section data-id="${escape(id)}"><h2>${index+1}. ${escape(brief)}</h2>
      <details><summary>Source credits · 素材情報</summary><small>${escape(item.credit ?? '')}</small></details>
      <p>1.5 秒前から確認 · Seek before ${timestamps.map(t => '<button type="button" data-time="'+t+'">'+t.toFixed(3)+' s</button>').join(' ')}</p><div class="media">${players.join('')}</div>
      <ul>${questions.map(q => '<li>'+escape(q)+'</li>').join('')}</ul>
      <div class="ratings"><label>Preference · 総合 <select><option value="">Unreviewed</option>${choices.map(x => '<option>'+x+'</option>').join('')}</select></label>
      ${ratings.map(key=>'<label>'+labels[key]+' <select data-rating="'+key+'"><option value="">Unreviewed</option>'+choices.map(x=>'<option>'+x+'</option>').join('')+'</select></label>').join('')}
      </div><label>Reason · 理由 <input name="notes" placeholder="気づいた点をひとこと"></label></section>`);
  }
  await writeFile(join(output,'review-key.json'), JSON.stringify({version:1,packageId,records},null,2));
  await writeFile(join(output,'index.html'), reviewPage(packageId,rows));
}

export async function scoreReviews(directory, votes) {
  const key = JSON.parse(await readFile(join(directory,'review-key.json'),'utf8'));
  if (votes.some(v => !key.records.some(r => r.id === v.id))) throw new Error('Unknown review case');
  if (new Set(key.records.map(record=>record.id)).size!==key.records.length) throw new Error('Invalid review assignment');
  for (const vote of votes) reviewSession(key.packageId,[key.records.find(r=>r.id===vote.id)]).restore([vote]);
  return Promise.all(key.records.map(async (record,index) => {
    if ([record.A,record.B].sort().join(',')!=='baseline,candidate') throw new Error('Invalid review assignment');
    for (const [label,side] of Object.entries({Original:'source',A:record.A,B:record.B})) {
      const asset=record.files[side];
      if (!asset || typeof asset.file!=='string' || asset.file!==index+'-'+label+extname(asset.file)) {
        throw new Error('Invalid media assignment');
      }
      await verifyAsset(join(directory,asset.file),asset.sha256);
    }
    const listening = summarizeListening(record.id,key.packageId,votes.filter(v => v.id === record.id));
    const preference=status=>{
      if (!['A','B'].includes(status)) return null;
      const side=record[status];
      return record.measurements?.comparison?.[side] ?? side;
    };
    const ratings=Object.fromEntries((record.ratings??[]).map(field=>{
      const rating=summarizeListening(record.id,key.packageId,votes.filter(v=>v.id===record.id).map(v=>({...v,choice:v[field]})));
      return [field,{...rating,preference:preference(rating.status)}];
    }));
    const review=[listening,...Object.values(ratings)].some(r=>!['A','B','TIE'].includes(r.status))
      ? 'REVIEW_REQUIRED' : 'RECORDED';
    return { id:record.id, listening, ratings, review, preference:preference(listening.status) };
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const score = args[0] === '--score';
  if (score) args.shift();
  const [directory,...inputs] = args;
  if (!directory || !inputs.length) throw new Error('Expected output directory and one or more JSON arrays');
  const entries = (await Promise.all(inputs.map(async file => JSON.parse(await readFile(file,'utf8'))))).flat();
  if (score) console.log(JSON.stringify(await scoreReviews(resolve(directory),entries),null,2));
  else await buildReview(entries,resolve(directory));
}
