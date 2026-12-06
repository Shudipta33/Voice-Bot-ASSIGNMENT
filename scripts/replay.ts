// Streams WAV files into a RUNNING server as one multi-turn call, in real time, like a microphone would,
// then prints and saves the latency report (median + p90 per stage).
//
//   npm start                      # terminal 1
//   npm run replay                 # terminal 2   (uses data/test-audio/*.wav)
//   npm run replay -- --dir some/folder --url http://localhost:3000 --trail 1200
//
// WAVs must be PCM16 mono 16 kHz. Generate them with `npm run gen:audio` or record your own.
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { ROOT, loadConfig } from '../src/config';
import { frames, parseWav16kMono, silence } from '../src/util/pcm';
import { sleep } from '../src/util/async';
import { buildReport } from './lib/report';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

const cfg = loadConfig();
const url = arg('url', `http://localhost:${cfg.port}`).replace(/\/$/, '');
const dir = path.resolve(ROOT, arg('dir', 'data/test-audio'));
const trailMs = Number(arg('trail', String(cfg.vad.silenceMs + 700)));
const turnTimeoutMs = Number(arg('timeout', '30000'));

const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.wav')).sort() : [];
if (files.length === 0) {
  console.error(`No .wav files in ${dir}. Run "npm run gen:audio" first (needs a real TTS provider), or put 16 kHz mono WAVs there.`);
  process.exit(1);
}

const res = await fetch(`${url}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
if (!res.ok) {
  console.error(`POST /sessions failed: HTTP ${res.status}. Is the server running at ${url}?`);
  process.exit(1);
}
const { session_id } = (await res.json()) as { session_id: string };
console.log(`session ${session_id}, ${files.length} turns`);

const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/ws/voice?session_id=${session_id}`);
let finishedTurns = 0;
let prevState = '';
let ended = false;
ws.on('message', (data, isBinary) => {
  if (isBinary) return;
  const msg = JSON.parse(data.toString());
  if (msg.type === 'state') {
    if (msg.state === 'listening' && (prevState === 'thinking' || prevState === 'speaking')) finishedTurns++;
    prevState = msg.state;
  } else if (msg.type === 'transcript_final') {
    console.log(`  you  : ${msg.text}`);
  } else if (msg.type === 'agent_text') {
    process.stdout.write(`  agent: ${msg.text}\n`);
  } else if (msg.type === 'error') {
    console.log(`  ! error ${msg.code}: ${msg.message}`);
  } else if (msg.type === 'call_ended') {
    ended = true;
  }
});
await new Promise<void>((resolve, reject) => {
  ws.once('open', () => resolve());
  ws.once('error', reject);
});

/** Send PCM in 20 ms frames, paced against a fixed start time so timing errors do not accumulate. */
async function stream(pcm: Buffer): Promise<void> {
  const t0 = Date.now();
  let n = 0;
  for (const f of frames(pcm)) {
    ws.send(f);
    n++;
    const wait = t0 + n * 20 - Date.now();
    if (wait > 0) await sleep(wait);
  }
}

for (let i = 0; i < files.length; i++) {
  console.log(`\n[${i + 1}/${files.length}] ${files[i]}`);
  const pcm = parseWav16kMono(fs.readFileSync(path.join(dir, files[i])));
  await stream(Buffer.concat([pcm, silence(trailMs)]));

  // Keep the "mic" alive with silence while the agent answers, until it is listening again.
  const deadline = Date.now() + turnTimeoutMs;
  while (finishedTurns < i + 1 && Date.now() < deadline) await stream(silence(100));
  if (finishedTurns < i + 1) console.log('  ! timed out waiting for the reply to finish');
  await stream(silence(300));
}

ws.send(JSON.stringify({ type: 'end_call' }));
for (let i = 0; i < 50 && !ended; i++) await sleep(100);
ws.close();

const rec = (await (await fetch(`${url}/sessions/${session_id}`)).json()) as any;
const report = buildReport([rec], `Latency report (session ${session_id})`);
console.log(`\n${report}`);
const outDir = path.join(ROOT, 'reports');
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `latency-${session_id}.md`);
fs.writeFileSync(out, report + '\n');
console.log(`\nSaved ${out}`);
