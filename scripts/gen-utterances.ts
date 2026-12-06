// Synthesises the 20 test lines to WAV files using the configured TTS provider, so the latency run
// is repeatable without you talking 20 times. Output: data/test-audio/NN.wav (16 kHz mono PCM16).
//
//   npm run gen:audio
//
// Needs TTS_PROVIDER=deepgram|elevenlabs (+ key). With TTS_PROVIDER=mock it writes tones, which only
// makes sense together with the mock STT.
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, assertProviderKeys, loadConfig } from '../src/config';
import { createProviders } from '../src/providers/registry';
import { silence, wavFromPcm16 } from '../src/util/pcm';

const cfg = loadConfig();
// Only the TTS key matters here; make the other stages mock so assertProviderKeys does not complain about them.
assertProviderKeys({ ...cfg, stt: 'mock', llm: 'mock' });
const { tts } = createProviders(cfg);

const turns: Array<{ text: string; tool: boolean }> = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/test_turns.json'), 'utf8')).turns;
const outDir = path.join(ROOT, 'data/test-audio');
fs.mkdirSync(outDir, { recursive: true });

if (cfg.tts === 'mock') console.warn('TTS_PROVIDER=mock: the WAVs will be tones, not speech.');

let i = 0;
for (const t of turns) {
  i++;
  const chunks: Buffer[] = [silence(300)];
  for await (const c of tts.synthesize(t.text, new AbortController().signal)) chunks.push(c);
  const file = path.join(outDir, `${String(i).padStart(2, '0')}.wav`);
  fs.writeFileSync(file, wavFromPcm16(Buffer.concat(chunks)));
  console.log(`${String(i).padStart(2, '0')}  ${t.tool ? '[tool]' : '      '}  ${t.text}`);
}
console.log(`\nWrote ${turns.length} files to ${outDir}\nNext: start the server in another terminal (npm start), then: npm run replay`);
