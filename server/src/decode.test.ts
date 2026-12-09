import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { computePeaks, redact } from './decode.js';

function hasFfmpeg(): boolean {
    try {
        execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

describe('redact', () => {
    test('hides auth tokens in URLs', () => {
        expect(redact("Error opening 'http://fb/api/raw/x.m4a?auth=eyJhbGci.abc&inline=true': 404"))
            .toBe("Error opening 'http://fb/api/raw/x.m4a?auth=***&inline=true': 404");
    });
});

describe.skipIf(!hasFfmpeg())('computePeaks (ffmpeg)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peaks-test-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    test('half-scale 1 s sine at 44.1 kHz -> 100 pixels of +/- ~64', async () => {
        const wav = join(dir, 'sine.wav');
        // same signal on both channels of a 48 kHz stereo file: exercises resampling and the stereo->mono downmix
        execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0.5*sin(2*PI*440*t)|0.5*sin(2*PI*440*t):s=48000:d=1', wav]);
        const [detail, overview] = await computePeaks(wav, [441, 44100]);
        expect(detail.sampleRate).toBe(44100);
        expect(detail.data.length).toBe(200);
        const maxes = Array.from(detail.data).filter((_, i) => i % 2 === 1);
        const mins = Array.from(detail.data).filter((_, i) => i % 2 === 0);
        expect(Math.min(...maxes)).toBeGreaterThanOrEqual(60);
        expect(Math.max(...maxes)).toBeLessThanOrEqual(64);
        expect(Math.max(...mins)).toBeLessThanOrEqual(-60);
        expect(Array.from(overview.data)).toHaveLength(2);
    });

    test('rejects unreadable input', async () => {
        await expect(computePeaks(join(dir, 'missing.m4a'), [1024])).rejects.toThrow(/ffmpeg exited/);
    });
});
