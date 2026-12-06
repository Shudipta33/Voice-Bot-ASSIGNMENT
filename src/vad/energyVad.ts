import { BYTES_PER_MS, rmsPcm16 } from '../util/pcm';

export interface VadConfig {
  silenceMs: number; // silence that ends an utterance
  minSpeechMs: number; // speech needed to start an utterance (filters clicks)
  startGapMs: number; // dips shorter than this do not reset that count (real speech dips between syllables)
  minRms: number; // absolute PCM16 RMS floor
  noiseFactor: number; // speech must exceed noiseFloor * factor
  prerollMs: number; // audio kept from before speech start
}

export type VadEvent =
  | { type: 'speech_start'; preroll: Buffer; at: number }
  | { type: 'speech_end'; lastSpeechAt: number; at: number; speechMs: number };

/** The VAD interface. Swap in Silero/WebRTC VAD by implementing this. */
export interface Vad {
  /** `frame` = PCM16 mono 16 kHz of any length. `nowMs` is only used to timestamp events. */
  push(frame: Buffer, nowMs: number): VadEvent[];
  reset(): void;
}

/**
 * Adaptive energy VAD.
 * - Durations come from audio length (not wall clock), so it behaves identically
 *   for live audio and for faster-than-real-time replays in tests.
 * - Noise floor is tracked only while idle, speech threshold = max(minRms, floor * factor).
 * - Hysteresis: once speaking, only 60% of the threshold is needed to stay "speech".
 */
export class EnergyVad implements Vad {
  private noise = 150;
  private speaking = false;
  private speechRunMs = 0;
  private gapMs = 0;
  private silenceMs = 0;
  private speechMs = 0;
  private lastSpeechAt = 0;
  private ring: Array<{ buf: Buffer; ms: number }> = [];
  private ringMs = 0;

  constructor(private readonly cfg: VadConfig) {}

  reset(): void {
    this.speaking = false;
    this.speechRunMs = 0;
    this.gapMs = 0;
    this.silenceMs = 0;
    this.speechMs = 0;
    this.ring = [];
    this.ringMs = 0;
  }

  private pushRing(buf: Buffer, ms: number): void {
    this.ring.push({ buf, ms });
    this.ringMs += ms;
    const max = this.cfg.prerollMs + this.cfg.minSpeechMs;
    while (this.ring.length > 1 && this.ringMs - this.ring[0].ms >= max) {
      this.ringMs -= this.ring[0].ms;
      this.ring.shift();
    }
  }

  push(frame: Buffer, nowMs: number): VadEvent[] {
    const events: VadEvent[] = [];
    const ms = frame.length / BYTES_PER_MS;
    if (ms <= 0) return events;
    const rms = rmsPcm16(frame);
    const threshold = Math.max(this.cfg.minRms, this.noise * this.cfg.noiseFactor);
    const isSpeech = rms >= (this.speaking ? threshold * 0.6 : threshold);

    if (!this.speaking) {
      this.pushRing(frame, ms);
      if (isSpeech) {
        this.speechRunMs += ms;
        this.gapMs = 0;
        this.lastSpeechAt = nowMs;
        if (this.speechRunMs >= this.cfg.minSpeechMs) {
          this.speaking = true;
          this.speechMs = this.speechRunMs;
          this.silenceMs = 0;
          events.push({ type: 'speech_start', preroll: Buffer.concat(this.ring.map((r) => r.buf)), at: nowMs });
          this.ring = [];
          this.ringMs = 0;
        }
      } else {
        this.gapMs += ms;
        if (this.gapMs > this.cfg.startGapMs) this.speechRunMs = 0;
        // Track the noise floor only on quiet frames outside a possible utterance start; clamp so a loud room cannot disable detection.
        if (this.speechRunMs === 0) this.noise = Math.min(1500, this.noise * 0.95 + rms * 0.05);
      }
      return events;
    }

    // speaking
    if (isSpeech) {
      this.silenceMs = 0;
      this.speechMs += ms;
      this.lastSpeechAt = nowMs;
    } else {
      this.silenceMs += ms;
      if (this.silenceMs >= this.cfg.silenceMs) {
        this.speaking = false;
        events.push({ type: 'speech_end', lastSpeechAt: this.lastSpeechAt, at: nowMs, speechMs: this.speechMs });
        this.speechRunMs = 0;
        this.gapMs = 0;
        this.silenceMs = 0;
        this.speechMs = 0;
      }
    }
    return events;
  }
}
