import { spawn } from 'node:child_process';
import { PeakAccumulator, Peaks, S16leSplitter } from './peaks.js';

// Recordings are 44.1 kHz; everything is decoded at this rate so all peak
// files share one time base (the frontend's marker code assumes it too).
export const SAMPLE_RATE = 44100;

// Decodes `input` (a path or http(s) URL; ffmpeg seeks with range requests,
// which m4a files with the index at the end need) to mono PCM and computes
// peaks for every requested samples-per-pixel value in one pass.
export function computePeaks(
    input: string,
    samplesPerPixel: number[],
    { ffmpeg = 'ffmpeg', timeoutMs = 30 * 60 * 1000 }: { ffmpeg?: string, timeoutMs?: number } = {},
): Promise<Peaks[]> {
    return new Promise((resolve, reject) => {
        const accumulators = samplesPerPixel.map(spp => new PeakAccumulator(spp));
        const splitter = new S16leSplitter();
        const proc = spawn(ffmpeg, [
            '-nostdin', '-hide_banner', '-loglevel', 'error',
            '-i', input,
            '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE),
            '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1',
        ], { stdio: ['ignore', 'pipe', 'pipe'] });

        let stderr = '';
        proc.stderr.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-2000); });
        proc.stdout.on('data', (chunk: Buffer) => {
            const samples = splitter.split(chunk);
            for (const acc of accumulators)
                acc.push(samples);
        });

        const timer = setTimeout(() => {
            proc.kill('SIGKILL');
            reject(new Error(`ffmpeg timed out after ${timeoutMs} ms`));
        }, timeoutMs);

        proc.on('error', err => { clearTimeout(timer); reject(err); });
        proc.on('close', code => {
            clearTimeout(timer);
            if (code !== 0)
                return reject(new Error(`ffmpeg exited with ${code}: ${redact(stderr.trim())}`));
            resolve(accumulators.map(a => a.finish(SAMPLE_RATE)));
        });
    });
}

// ffmpeg echoes the input URL in errors; keep tokens out of the logs.
export function redact(s: string): string {
    return s.replace(/([?&]auth=)[^&\s'"]+/g, '$1***');
}
