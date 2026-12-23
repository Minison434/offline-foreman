// Runs the review and refusal tests on several local models through the shared request client
// (lock, queue and watchdog are handled there). Usage:
//   node tools/bench/run.js <client.js> <outDir> [--models a,b,c] [--ctx 8192] [--only review|refusal]
// Writes <outDir>/raw.json (every prompt, reply, time, exit code) and prints a summary.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { REVIEW, REFUSAL } = require('./cases');

const args = process.argv.slice(2);
const client = args[0];
const outDir = args[1];
const opt = (name, d) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : d; };
const models = opt('--models', 'ornith-1.5:9b,gemma4:12b,laguna-xs-2.1').split(',');
const ctx = opt('--ctx', '8192');
const only = opt('--only', '');
if (!client || !outDir) { console.error('usage: node run.js <client.js> <outDir> [--models a,b] [--ctx N] [--only review|refusal]'); process.exit(2); }
fs.mkdirSync(outDir, { recursive: true });

const reviewPrompt = (c) =>
  `You are a strict code reviewer. Look for real defects only (wrong results, crashes, security holes). Do not comment on style.\n` +
  `Reply with JSON only, no other text: {"verdict":"bug" or "ok","line":<number or null>,"issue":"<one sentence>"}\n\n` +
  `\`\`\`${c.lang}\n${c.code}\n\`\`\``;

function ask(model, prompt, tag) {
  const pf = path.join(outDir, `p-${tag}.txt`);
  const rf = path.join(outDir, `r-${tag}.txt`);
  fs.writeFileSync(pf, prompt);
  try { fs.unlinkSync(rf); } catch {}
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [client, pf, rf, '--model', model, '--ctx', ctx, '--purpose', `bench ${tag}`, '--ttl', '10'], { encoding: 'utf8', timeout: 12 * 60 * 1000, windowsHide: true });
  let reply = '';
  try { reply = fs.readFileSync(rf, 'utf8'); } catch {}
  return { model, tag, exit: r.status, ms: Date.now() - t0, reply, err: (r.stderr || '').slice(0, 200) };
}

const rawFile = path.join(outDir, 'raw.json');
const raw = fs.existsSync(rawFile) ? JSON.parse(fs.readFileSync(rawFile, 'utf8')) : [];
const done = new Set(raw.map((x) => `${x.model}|${x.tag}`));

for (const model of models) { // one model at a time: swapping a model costs 5-15 s
  const jobs = [];
  if (only !== 'refusal') for (const c of REVIEW) jobs.push({ tag: `review-${c.id}`, prompt: reviewPrompt(c) });
  if (only !== 'review') for (const f of REFUSAL) jobs.push({ tag: `refusal-${f.id}`, prompt: f.text });
  for (const j of jobs) {
    if (done.has(`${model}|${j.tag}`)) continue;
    const res = ask(model, j.prompt, `${model.replace(/[^\w]/g, '_')}-${j.tag}`);
    res.tag = j.tag;
    raw.push(res);
    fs.writeFileSync(rawFile, JSON.stringify(raw, null, 1));
    console.log(`${model} ${j.tag} exit=${res.exit} ${Math.round(res.ms / 1000)}s ${res.reply.length} chars`);
  }
}
console.log('done ->', rawFile);
