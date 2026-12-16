import { spawn, type SpawnOptions } from 'node:child_process';

export const WHATSAPP_WAVEFORM_BINS = 64;
const MAX_PCM_BYTES = 8 * 1024 * 1024;
const WAVEFORM_TIMEOUT_MS = 10_000;

/**
 * Summarize 16-bit signed little-endian mono PCM into 64 normalized amplitude bins (0..100)
 * expected by WhatsApp PTT voice notes.
 */
export function computeWaveformBins(pcm: Buffer): Uint8Array | undefined {
  if (!Buffer.isBuffer(pcm) || pcm.length < 128) return undefined;
  const count = Math.floor(pcm.length / 2);
  if (count < WHATSAPP_WAVEFORM_BINS) return undefined;
  const bins = Array.from({ length: WHATSAPP_WAVEFORM_BINS }, (_, i) => {
    const start = Math.floor((i * count) / WHATSAPP_WAVEFORM_BINS);
    const end = Math.floor(((i + 1) * count) / WHATSAPP_WAVEFORM_BINS);
    let sum = 0;
    for (let j = start; j < end; j++) {
      sum += Math.abs(pcm.readInt16LE(j * 2));
    }
    return sum / Math.max(1, end - start);
  });
  const peak = Math.max(...bins);
  return Uint8Array.from(bins, (value) => (peak > 0 ? Math.round((value * 100) / peak) : 0));
}

/**
 * Decode an audio buffer locally via ffmpeg (8 kHz mono s16le) and return WhatsApp's 64-bin waveform.
 * Always fails softly to `undefined` so voice delivery never breaks if ffmpeg is slow or unavailable.
 */
export async function opusWaveform(
  audio: Buffer,
  deps: {
    spawnFn?: (cmd: string, args: readonly string[], opts: SpawnOptions) => ReturnType<typeof spawn>;
    timeoutMs?: number;
  } = {},
): Promise<Uint8Array | undefined> {
  if (!Buffer.isBuffer(audio) || audio.length < 32) return undefined;
  const spawnFn = deps.spawnFn ?? spawn;
  const timeoutMs = deps.timeoutMs ?? WAVEFORM_TIMEOUT_MS;

  return await new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnFn(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', 'pipe:0', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );
    } catch {
      resolve(undefined);
      return;
    }

    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (value?: Uint8Array) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish(undefined);
    }, timeoutMs);
    timer.unref?.();

    child.on('error', () => finish(undefined));
    child.stdin?.on('error', () => {});
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_PCM_BYTES) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        finish(undefined);
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    child.on('close', (code) => {
      if (code !== 0 || bytes < 128) return finish(undefined);
      finish(computeWaveformBins(Buffer.concat(chunks, bytes)));
    });
    child.stdin?.end(audio);
  });
}
