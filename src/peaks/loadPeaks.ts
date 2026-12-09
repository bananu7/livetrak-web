import type { SessionTrack } from '../../backend/src/api/types';
import { fileUrl } from '../api';
import { Peaks, overviewPeaksFile, parsePeaks } from './peaks';

// Where a track's overview peaks come from: the analysis worker's result in
// the database, else a .peaks-overview.dat file the old peaks worker left in
// the session folder, else nowhere.
export function overviewPeaksUrl(sessionId: number, track: SessionTrack, folderFiles: Set<string>): string | null {
    if (track.hasPeaks)
        return `/api/sessions/${sessionId}/tracks/${track.id}/peaks/overview`;
    const legacy = overviewPeaksFile(track.file);
    return folderFiles.has(legacy) ? fileUrl(sessionId, legacy) : null;
}

// Loads the overview peaks of each track that has any, by track file.
// Tracks without peaks, or whose peaks can't be read, are left out.
export async function loadOverviewPeaks(
    sessionId: number,
    tracks: SessionTrack[],
    folderFiles: string[],
): Promise<Map<string, Peaks>> {
    const present = new Set(folderFiles);
    const results = await Promise.all(tracks.map(async track => {
        const url = overviewPeaksUrl(sessionId, track, present);
        if (!url)
            return null;
        try {
            const response = await fetch(url, { credentials: 'same-origin' });
            if (!response.ok)
                return null;
            const peaks = parsePeaks(await response.arrayBuffer());
            return peaks ? [track.file, peaks] as const : null;
        } catch (e) {
            console.warn(`Couldn't load peaks for ${track.file} of session ${sessionId}`, e);
            return null;
        }
    }));
    return new Map(results.filter(r => r !== null));
}
