// Computes golden .dat files with the old TypeScript peaks code (server/src/peaks.ts).
// usage: node --experimental-transform-types make_golden.mts <peaks.ts> <input.s16le> <outdir>
import { readFileSync, writeFileSync } from 'node:fs';

const [peaksPath, inputPath, outDir] = process.argv.slice(2);
const { PeakAccumulator, S16leSplitter, encodeDat } = await import(peaksPath);

const pcm = new Uint8Array(readFileSync(inputPath));
for (const spp of [1024, 16384]) {
    const acc = new PeakAccumulator(spp);
    const splitter = new S16leSplitter();
    // odd chunk sizes, like a pipe would deliver
    for (let i = 0; i < pcm.length; i += 4097)
        acc.push(splitter.split(pcm.subarray(i, Math.min(i + 4097, pcm.length))));
    const dat = encodeDat(acc.finish(44100));
    writeFileSync(`${outDir}/golden_${spp}.dat`, dat);
    console.log(spp, dat.length);
}
