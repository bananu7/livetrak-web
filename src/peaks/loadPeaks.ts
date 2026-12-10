import type { SessionTrack } from '../../backend/src/api/types';
import { fileUrl } from '../api';
import { Peaks, fullPeaksFile, overviewPeaksFile, parsePeaks } from './peaks';

// `overview` (16384 samples per pixel) draws the whole session; `full` (1024)
// is for a timeline zoomed into one song.
export type PeaksResolution = 'overview' | 'full';

// Where a track's peaks come from: the analysis worker's result in the
// database, else a .dat file the old peaks worker left in the session folder,
// else nowhere.
export function peaksUrl(
    sessionId: number, track: SessionTrack, folderFiles: Set<string>, resolution: PeaksResolution = 'overview',
): string | null {
    if (track.hasPeaks)
        return `/api/sessions/${sessionId}/tracks/${track.id}/peaks/${resolution}`;
    const legacy = resolution === 'full' ? fullPeaksFile(track.file) : overviewPeaksFile(track.file);
    return folderFiles.has(legacy) ? fileUrl(sessionId, legacy) : null;
}

// Loads the peaks of each track that has any, by track file.
// Tracks without peaks, or whose peaks can't be read, are left out.
export async function loadPeaks(
    sessionId: number,
    tracks: SessionTrack[],
    folderFiles: string[],
    resolution: PeaksResolution = 'overview',
): Promise<Map<string, Peaks>> {
    const present = new Set(folderFiles);
    const results = await Promise.all(tracks.map(async track => {
        const url = peaksUrl(sessionId, track, present, resolution);
        if (!url)
            return null;
        try {
            const response = await fetch(url, { credentials: 'same-origin' });
            if (!response.ok)
                return null;
            const peaks = parsePeaks(await response.arrayBuffer());
            return peaks ? [track.file, peaks] as const : null;
        } catch (e) {
            console.warn(`Couldn't load ${resolution} peaks for ${track.file} of session ${sessionId}`, e);
            return null;
        }
    }));
    return new Map(results.filter(r => r !== null));
}
