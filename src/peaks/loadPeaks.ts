import { fileUrl } from '../api';
import { Peaks, overviewPeaksFile, parsePeaks } from './peaks';

// Loads the overview peaks of each track that has a peaks file in the folder
// listing. Tracks without one, or whose file can't be read, are left out.
export async function loadOverviewPeaks(
    sessionId: number,
    tracks: string[],
    folderFiles: string[],
): Promise<Map<string, Peaks>> {
    const present = new Set(folderFiles);
    const results = await Promise.all(tracks.map(async track => {
        const file = overviewPeaksFile(track);
        if (!present.has(file))
            return null;
        try {
            const response = await fetch(fileUrl(sessionId, file), { credentials: 'same-origin' });
            if (!response.ok)
                return null;
            const peaks = parsePeaks(await response.arrayBuffer());
            return peaks ? [track, peaks] as const : null;
        } catch (e) {
            console.warn(`Couldn't load ${file} of session ${sessionId}`, e);
            return null;
        }
    }));
    return new Map(results.filter(r => r !== null));
}
