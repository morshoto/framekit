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

// Embed this same self-contained function in each offline page.
export function bindReviewControls(document, packageId) {
  const players = document.querySelectorAll('video,audio');
  function pauseOthers(active) {
    for (const player of players) if (player !== active && !player.paused) player.pause();
  }
  for (const player of players) {
    player.addEventListener('play', () => { if (!player.paused) pauseOthers(player); });
  }
  for (const jump of document.querySelectorAll('[data-time]')) {
    jump.onclick = () => {
      pauseOthers();
      for (const media of jump.closest('section').querySelectorAll('video,audio')) {
        media.currentTime = Math.max(0, Number(jump.dataset.time)-1.5);
      }
    };
  }
  document.querySelector('form').onsubmit = event => {
    event.preventDefault();
    const form = event.target;
    const status = document.querySelector('[role=status]');
    const reviewer = form.elements.reviewer.value.trim();
    const context = form.elements.context.value.trim();
    if (!reviewer || !context) { status.textContent='Please enter a reviewer and listening conditions.'; return; }
    const votes = [];
    for (const section of form.querySelectorAll('section')) {
      const choice = section.querySelector('select').value;
      if (!choice) continue;
      const rationale = section.querySelector('input').value.trim();
      if (!rationale) { status.textContent='Please add a reason for each reviewed case.'; return; }
      votes.push({ packageId, id:section.dataset.id, reviewer, context, choice, rationale });
    }
    if (!votes.length) { status.textContent='Select a case to review first.'; return; }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(votes,null,2)],{type:'application/json'}));
    link.download='framekit-review.json'; link.click(); setTimeout(()=>URL.revokeObjectURL(link.href),1000);
    status.textContent='Review exported locally.';
  };
}

function reviewPage(packageId, rows) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Framekit · Listening review</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;background:#f3f5f7;color:#152135;max-width:1100px;margin:auto;padding:2rem}
section{background:white;padding:1.5rem;margin:1rem 0;border:1px solid #d6dde5;border-radius:12px}
h2{margin:0}small{display:block;color:#54647a;overflow-wrap:anywhere}.media{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr));gap:1rem}
video,audio{width:100%;display:block;max-height:230px}button,input,select{font:inherit;padding:.5rem;margin:.4rem}
button{background:#134f67;color:white;border:0;border-radius:6px;cursor:pointer}input[name=notes]{width:60%;max-width:36rem}
</style><h1>Framekit · Listening review</h1>
<p>Compare Original, A and B at the indicated times. Choose the better edit, a tie, or uncertain. Skip any case. Choices express preferences, never automatic acceptance. Notes and downloads stay on this device.</p>
<form><label>Reviewer <input required name="reviewer"></label><label>Listening conditions <input required name="context" placeholder="e.g. headphones"></label>
${rows.join('\n')}
<button>Save review JSON</button><span role="status"></span></form>
<script>(${bindReviewControls.toString()})(document, ${JSON.stringify(packageId)});</script></html>`;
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
      players.push(`<div><strong>${label}</strong><${tag} controls preload="metadata" src="${file}"></${tag}></div>`);
    }
    const { id, brief, timestamps, questions, measurements } = item;
    records.push({ id, brief, timestamps, questions, measurements, files, A, B, listening:summarizeListening(id,packageId,[]) });
    rows.push(`<section data-id="${escape(id)}"><h2>${index+1}. ${escape(brief)}</h2>
      <small>${escape(item.credit ?? '')}</small>
      <p>Seek all to 1.5 seconds before ${timestamps.map(t => '<button type="button" data-time="'+t+'">'+t.toFixed(3)+' s</button>').join(' ')}</p><div class="media">${players.join('')}</div>
      <ul>${questions.map(q => '<li>'+escape(q)+'</li>').join('')}</ul>
      <label>Preference <select><option value="">Unreviewed</option>${choices.map(x => '<option>'+x+'</option>').join('')}</select></label>
      <label>Reason <input name="notes" placeholder="Describe what you heard or saw"></label></section>`);
  }
  await writeFile(join(output,'review-key.json'), JSON.stringify({version:1,packageId,records},null,2));
  await writeFile(join(output,'index.html'), reviewPage(packageId,rows));
}

export async function scoreReviews(directory, votes) {
  const key = JSON.parse(await readFile(join(directory,'review-key.json'),'utf8'));
  if (votes.some(v => !key.records.some(r => r.id === v.id))) throw new Error('Unknown review case');
  return Promise.all(key.records.map(async record => {
    for (const asset of Object.values(record.files)) await verifyAsset(join(directory,asset.file),asset.sha256);
    const listening = summarizeListening(record.id,key.packageId,votes.filter(v => v.id === record.id));
    return { id:record.id, listening, preference:['A','B'].includes(listening.status) ? record[listening.status] : null };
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
