import { getDirectoryContents, getFolderContents, getJsonFile } from '../filebrowser';
import { TrackMeta, TrackRow, findPreviousRehearsal, parseTrackList, proposeTrackList } from './trackList';

// Where the proposed track names came from, shown in the editor.
export type TrackListSource =
    | { kind: 'previous', folder: string }      // previous rehearsal's tracks.json
    | { kind: 'generated', previous: string | null } // from file names; previous had no usable tracks.json
    | { kind: 'current' };                      // editing the list currently loaded

export type TrackListResolution =
    // the folder has its own tracks.json: load it directly
    | { kind: 'ready', tracks: TrackMeta[], files: string[] }
    // no tracks.json: ask the user to confirm a proposal
    | { kind: 'confirm', rows: TrackRow[], source: TrackListSource, invalidOwnFile: boolean, hasTracksJson: boolean, files: string[] };

const TRACKS_JSON = 'tracks.json';

async function readTrackList(token: string, folder: string): Promise<TrackMeta[] | null> {
    try {
        return parseTrackList(await getJsonFile(token, folder, TRACKS_JSON));
    } catch {
        // unreadable or not JSON
        return null;
    }
}

export async function resolveTrackList(token: string, folder: string): Promise<TrackListResolution> {
    const contents = await getFolderContents(token, folder);
    if (!contents)
        throw new Error(`Folder ${folder} not found`);
    const files = contents.filter(f => !f.isDir).map(f => f.name);

    let invalidOwnFile = false;
    const hasTracksJson = files.includes(TRACKS_JSON);
    if (hasTracksJson) {
        const own = await readTrackList(token, folder);
        if (own)
            return { kind: 'ready', tracks: own, files };
        invalidOwnFile = true;
    }

    const root = await getDirectoryContents(token);
    const previous = findPreviousRehearsal(root.filter(f => f.isDir).map(f => f.name), folder);

    if (previous) {
        const previousContents = await getFolderContents(token, previous);
        if (previousContents?.some(f => f.name === TRACKS_JSON)) {
            const template = await readTrackList(token, previous);
            if (template) {
                return {
                    kind: 'confirm',
                    rows: proposeTrackList(files, template),
                    source: { kind: 'previous', folder: previous },
                    invalidOwnFile,
                    hasTracksJson,
                    files,
                };
            }
        }
    }

    return {
        kind: 'confirm',
        rows: proposeTrackList(files, null),
        source: { kind: 'generated', previous },
        invalidOwnFile,
        hasTracksJson,
        files,
    };
}
