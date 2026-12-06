import { describe, expect, it } from 'vitest';
import { EnergyVad, type VadConfig, type VadEvent } from '../src/vad/energyVad';
import { frames, silence, synthSpeechLike } from '../src/util/pcm';
import { lowNoise } from './helpers';

const CFG: VadConfig = { silenceMs: 500, minSpeechMs: 200, startGapMs: 120, minRms: 400, noiseFactor: 3, prerollMs: 300 };

function run(vad: EnergyVad, pcm: Buffer): VadEvent[] {
  const events: VadEvent[] = [];
  let t = 0;
  for (const f of frames(pcm)) {
    t += 20;
    events.push(...vad.push(Buffer.from(f), t));
  }
  return events;
}

describe('EnergyVad', () => {
  it('stays silent on silence and on low-level noise (no LLM-worthy audio)', () => {
    const vad = new EnergyVad(CFG);
    expect(run(vad, silence(2000))).toEqual([]);
    expect(run(vad, lowNoise(2000))).toEqual([]);
  });

  it('reports one start and one end for an utterance followed by enough silence', () => {
    const vad = new EnergyVad(CFG);
    const events = run(vad, Buffer.concat([silence(400), synthSpeechLike(1000), silence(800)]));
    expect(events.map((e) => e.type)).toEqual(['speech_start', 'speech_end']);
    const end = events[1] as Extract<VadEvent, { type: 'speech_end' }>;
    expect(end.speechMs).toBeGreaterThanOrEqual(900);
  });

  it('waits for the configured silence before ending, and not longer', () => {
    const vad = new EnergyVad({ ...CFG, silenceMs: 600 });
    expect(run(vad, Buffer.concat([synthSpeechLike(800), silence(500)])).map((e) => e.type)).toEqual(['speech_start']);
    const rest = run(vad, silence(200));
    expect(rest.map((e) => e.type)).toEqual(['speech_end']);
  });

  it('ignores bursts shorter than minSpeechMs (clicks, coughs)', () => {
    const vad = new EnergyVad(CFG);
    expect(run(vad, Buffer.concat([silence(300), synthSpeechLike(100), silence(900)]))).toEqual([]);
  });

  it('starts on real-speech-like audio that dips below the threshold between syllables', () => {
    const vad = new EnergyVad(CFG);
    const syllable = Buffer.concat([synthSpeechLike(150), silence(100)]); // 150 ms voiced, 100 ms dip
    const pcm = Buffer.concat([silence(300), syllable, syllable, syllable, silence(900)]);
    expect(run(vad, pcm).map((e) => e.type)).toEqual(['speech_start', 'speech_end']);
  });

  it('still ignores sparse clicks separated by long gaps', () => {
    const vad = new EnergyVad(CFG);
    const pcm = Buffer.concat([synthSpeechLike(100), silence(300), synthSpeechLike(100), silence(300), synthSpeechLike(100), silence(900)]);
    expect(run(vad, pcm)).toEqual([]);
  });

  it('does not end an utterance on a short pause inside a sentence', () => {
    const vad = new EnergyVad(CFG);
    const events = run(vad, Buffer.concat([synthSpeechLike(600), silence(300), synthSpeechLike(600), silence(800)]));
    expect(events.map((e) => e.type)).toEqual(['speech_start', 'speech_end']);
  });

  it('includes pre-roll so the first syllable is not lost', () => {
    const vad = new EnergyVad(CFG);
    const events = run(vad, Buffer.concat([silence(1000), synthSpeechLike(800)]));
    const start = events[0] as Extract<VadEvent, { type: 'speech_start' }>;
    // at least the 200 ms that triggered detection plus some lead-in
    expect(start.preroll.length / 32).toBeGreaterThanOrEqual(300);
    expect(start.preroll.length / 32).toBeLessThanOrEqual(600);
  });

  it('can detect a second utterance after the first ended', () => {
    const vad = new EnergyVad(CFG);
    const pcm = Buffer.concat([synthSpeechLike(600), silence(700), synthSpeechLike(600), silence(700)]);
    expect(run(vad, pcm).map((e) => e.type)).toEqual(['speech_start', 'speech_end', 'speech_start', 'speech_end']);
  });
});
