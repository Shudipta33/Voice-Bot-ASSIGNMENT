/** PCM16 LE mono @ 16 kHz = 32 bytes per millisecond. */
export const SAMPLE_RATE = 16000;
export const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000;

export const pcmDurationMs = (bytes: number): number => bytes / BYTES_PER_MS;

export function rmsPcm16(buf: Buffer): number {
  const n = buf.length >> 1;
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = buf.readInt16LE(i * 2);
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

/** HTTP/stream chunks can split a 16-bit sample in half; re-align so we only emit whole samples. */
export class Pcm16Aligner {
  private carry: Buffer | null = null;

  push(chunk: Buffer): Buffer | null {
    let buf = this.carry ? Buffer.concat([this.carry, chunk]) : chunk;
    if (buf.length % 2 === 1) {
      this.carry = buf.subarray(buf.length - 1);
      buf = buf.subarray(0, buf.length - 1);
    } else {
      this.carry = null;
    }
    return buf.length ? buf : null;
  }
}

/** Parse a RIFF/WAVE file that is PCM16 mono 16 kHz. Throws a readable error otherwise. */
export function parseWav16kMono(file: Buffer): Buffer {
  if (file.toString('ascii', 0, 4) !== 'RIFF' || file.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a RIFF/WAVE file');
  }
  let offset = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  while (offset + 8 <= file.length) {
    const id = file.toString('ascii', offset, offset + 4);
    const size = file.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      fmt = {
        format: file.readUInt16LE(body),
        channels: file.readUInt16LE(body + 2),
        rate: file.readUInt32LE(body + 4),
        bits: file.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV data chunk before fmt chunk');
      if (fmt.format !== 1 || fmt.channels !== 1 || fmt.rate !== SAMPLE_RATE || fmt.bits !== 16) {
        throw new Error(
          `WAV must be PCM16 mono 16000 Hz (got format=${fmt.format} channels=${fmt.channels} rate=${fmt.rate} bits=${fmt.bits})`,
        );
      }
      return file.subarray(body, Math.min(file.length, body + size));
    }
    offset = body + size + (size % 2);
  }
  throw new Error('WAV has no data chunk');
}

export function wavFromPcm16(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Synthetic "speech-like" burst: amplitude-modulated tone mix. Used by mocks and test fixtures. */
export function synthSpeechLike(ms: number, amplitude = 9000): Buffer {
  const n = Math.round((ms / 1000) * SAMPLE_RATE);
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.5 * t); // syllable-rate wobble
    const v =
      Math.sin(2 * Math.PI * 180 * t) * 0.5 + Math.sin(2 * Math.PI * 540 * t) * 0.3 + Math.sin(2 * Math.PI * 1300 * t) * 0.2;
    out.writeInt16LE(Math.round(v * env * amplitude), i * 2);
  }
  return out;
}

export function silence(ms: number): Buffer {
  return Buffer.alloc(Math.round((ms / 1000) * SAMPLE_RATE) * 2);
}

/** Split into fixed-size frames (default 20 ms) like the browser client does. */
export function* frames(pcm: Buffer, frameMs = 20): Generator<Buffer> {
  const size = frameMs * BYTES_PER_MS;
  for (let i = 0; i < pcm.length; i += size) yield pcm.subarray(i, Math.min(pcm.length, i + size));
}

/**
 * Decode any common WAV (PCM 8/16/24/32-bit or float32, any rate, any channel count) to the
 * pipeline format: PCM16 mono 16 kHz. Tolerates streamed WAVs whose size fields are 0 or 0xFFFFFFFF.
 * Resampling is linear interpolation: plenty for speech playback.
 */
export function decodeWavToPcm16Mono16k(file: Buffer): Buffer {
  if (file.length < 12 || file.toString('ascii', 0, 4) !== 'RIFF' || file.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a RIFF/WAVE file');
  }
  let offset = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  let data: Buffer | null = null;
  while (offset + 8 <= file.length) {
    const id = file.toString('ascii', offset, offset + 4);
    const size = file.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      let format = file.readUInt16LE(body);
      if (format === 0xfffe && size >= 26) format = file.readUInt16LE(body + 24); // WAVE_FORMAT_EXTENSIBLE
      fmt = { format, channels: file.readUInt16LE(body + 2), rate: file.readUInt32LE(body + 4), bits: file.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      const end = size === 0 || size === 0xffffffff || body + size > file.length ? file.length : body + size;
      data = file.subarray(body, end);
      break;
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('WAV is missing its fmt or data chunk');
  const { format, channels, rate, bits } = fmt;
  const bytes = bits / 8;
  if (!(format === 1 || format === 3) || ![8, 16, 24, 32].includes(bits) || channels < 1) {
    throw new Error(`Unsupported WAV encoding (format=${format} bits=${bits} channels=${channels})`);
  }
  const frameBytes = bytes * channels;
  const n = Math.floor(data.length / frameBytes);
  const read = (i: number): number => {
    if (format === 3) return bits === 32 ? data!.readFloatLE(i) : 0;
    if (bits === 8) return (data!.readUInt8(i) - 128) / 128;
    if (bits === 16) return data!.readInt16LE(i) / 32768;
    if (bits === 24) return data!.readIntLE(i, 3) / 8388608;
    return data!.readInt32LE(i) / 2147483648;
  };
  const mono = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0;
    for (let c = 0; c < channels; c++) s += read(f * frameBytes + c * bytes);
    mono[f] = s / channels;
  }
  const outLen = rate === SAMPLE_RATE ? n : Math.floor((n * SAMPLE_RATE) / rate);
  const out = Buffer.alloc(outLen * 2);
  for (let i = 0; i < outLen; i++) {
    const pos = rate === SAMPLE_RATE ? i : (i * rate) / SAMPLE_RATE;
    const i0 = Math.floor(pos);
    const i1 = Math.min(n - 1, i0 + 1);
    const v = mono[i0] + (mono[i1] - mono[i0]) * (pos - i0);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2);
  }
  return out;
}

/** Same as wavFromPcm16 but at any sample rate (test helper and adapters). */
export function wavFromPcm16At(pcm: Buffer, rate: number, channels = 1): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2 * channels, 28);
  header.writeUInt16LE(2 * channels, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
