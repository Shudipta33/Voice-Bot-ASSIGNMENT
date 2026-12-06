// Generates test/fixtures/utterance.wav: 16 kHz mono PCM16, a speech-like burst followed by silence.
// It is synthetic (a tone mix), NOT a human recording. The integration test uses it with a scripted STT
// to prove the audio path (framing -> VAD -> utterance end -> pipeline). For real recordings use
// `npm run gen:audio` (TTS speech) or drop your own 16 kHz mono WAVs into data/test-audio/.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../src/config';
import { silence, synthSpeechLike, wavFromPcm16 } from '../src/util/pcm';

const out = path.join(ROOT, 'test/fixtures/utterance.wav');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, wavFromPcm16(Buffer.concat([silence(300), synthSpeechLike(1400), silence(1000)])));
console.log(`wrote ${out}`);
