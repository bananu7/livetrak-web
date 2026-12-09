// livetrak peaks worker: polls filebrowser for rehearsal folders and uploads
// waveform peak files next to every track that doesn't have them yet.
//
// Environment:
//   FILEBROWSER_URL        e.g. http://filebrowser.filebrowser.svc.cluster.local:8090/
//   FILEBROWSER_USERNAME   account with create + download permissions
//   FILEBROWSER_PASSWORD
//   POLL_INTERVAL_SECONDS  default 300
//   SETTLE_MINUTES         folder must be unchanged this long before processing, default 15
//   ONLY_FOLDERS           optional comma-separated folder names (testing)
//   MAX_TRACKS_PER_RUN     optional cap per poll (testing)
//   DRY_RUN_DIR            write peak files here instead of uploading (testing)
//   RUN_ONCE=1             do a single pass and exit

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FilebrowserClient } from './filebrowser.js';
import { computePeaks, redact } from './decode.js';
import { encodeDat } from './peaks.js';
import { peakFileName, planFolder, rehearsalFoldersNewestFirst } from './plan.js';

type Config = {
    url: string, username: string, password: string,
    pollMs: number, settleMs: number,
    onlyFolders: string[] | null, maxTracks: number, dryRunDir: string | null, runOnce: boolean,
};

function required(name: string): string {
    const v = process.env[name];
    if (!v)
        throw new Error(`${name} is required`);
    return v;
}

function readConfig(): Config {
    const env = process.env;
    return {
        url: required('FILEBROWSER_URL'),
        username: required('FILEBROWSER_USERNAME'),
        password: required('FILEBROWSER_PASSWORD'),
        pollMs: Number(env.POLL_INTERVAL_SECONDS ?? 300) * 1000,
        settleMs: Number(env.SETTLE_MINUTES ?? 15) * 60 * 1000,
        onlyFolders: env.ONLY_FOLDERS ? env.ONLY_FOLDERS.split(',').map(s => s.trim()).filter(Boolean) : null,
        maxTracks: Number(env.MAX_TRACKS_PER_RUN ?? Infinity),
        dryRunDir: env.DRY_RUN_DIR || null,
        runOnce: env.RUN_ONCE === '1',
    };
}

function log(msg: string): void {
    console.log(`${new Date().toISOString()} ${msg}`);
}

let stopping = false;

// Tracks that failed to decode, keyed by path+size: don't retry them every poll,
// but do retry if the file is replaced.
const failed = new Set<string>();

async function pass(fb: FilebrowserClient, cfg: Config): Promise<void> {
    let folders = rehearsalFoldersNewestFirst(await fb.list(''));
    if (cfg.onlyFolders)
        folders = folders.filter(f => cfg.onlyFolders!.includes(f));

    let processed = 0;
    for (const folder of folders) {
        if (stopping || processed >= cfg.maxTracks)
            return;
        const plan = planFolder(await fb.list(folder), new Date(), cfg.settleMs);
        if (plan.kind === 'unsettled') {
            log(`${folder}: changed at ${plan.newestModified}, waiting for it to settle`);
            continue;
        }
        if (plan.kind === 'done')
            continue;

        for (const job of plan.jobs) {
            if (stopping || processed >= cfg.maxTracks)
                return;
            const path = `${folder}/${job.track}`;
            const key = `${path}:${job.size}`;
            if (failed.has(key))
                continue;
            processed++;

            const started = Date.now();
            try {
                const peaks = await computePeaks(await fb.rawUrl(path), job.missing.map(l => l.samplesPerPixel));
                for (const [i, level] of job.missing.entries()) {
                    const name = peakFileName(job.track, level);
                    const bytes = encodeDat(peaks[i]);
                    if (cfg.dryRunDir) {
                        await mkdir(join(cfg.dryRunDir, folder), { recursive: true });
                        await writeFile(join(cfg.dryRunDir, folder, name), bytes);
                        log(`${folder}/${name}: wrote ${bytes.length} bytes to ${cfg.dryRunDir} (dry run)`);
                    } else {
                        const result = await fb.upload(`${folder}/${name}`, bytes);
                        log(`${folder}/${name}: ${result} (${bytes.length} bytes)`);
                    }
                }
                log(`${path}: done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
            } catch (e) {
                failed.add(key);
                log(`${path}: FAILED, skipping until it changes: ${redact(e instanceof Error ? e.message : String(e))}`);
            }
        }
    }
}

async function main(): Promise<void> {
    const cfg = readConfig();
    const fb = new FilebrowserClient(cfg.url, cfg.username, cfg.password);
    log(`peaks worker starting: ${cfg.url}, poll ${cfg.pollMs / 1000} s, settle ${cfg.settleMs / 60000} min${cfg.dryRunDir ? `, dry run -> ${cfg.dryRunDir}` : ''}`);

    const stop = () => { stopping = true; log('stopping after the current track'); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);

    while (!stopping) {
        try {
            await pass(fb, cfg);
        } catch (e) {
            log(`poll failed: ${redact(e instanceof Error ? e.message : String(e))}`);
        }
        if (cfg.runOnce)
            break;
        for (let waited = 0; waited < cfg.pollMs && !stopping; waited += 1000)
            await new Promise(r => setTimeout(r, 1000));
    }
    log('peaks worker stopped');
}

main().catch(e => {
    console.error(e);
    process.exit(1);
});
