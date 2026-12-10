// Cover art: where to look for a song's cover, and the cache on our volume.
// Images are downloaded once and served from here; the player never loads
// them from the source.

import { randomBytes } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CoverSource } from '../api/types.js';
import { getImage, getJson, type Image, type ImageMime, type Outbound } from './outbound.js';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export type CoverQuery = {
    title: string,
    artist: string | null,
    mbReleaseId: string | null,
};

export type FoundCover = Image & { source: CoverSource };

async function fromCoverArtArchive(out: Outbound, q: CoverQuery): Promise<Image | null> {
    if (!q.mbReleaseId)
        return null;
    // 307 to archive.org, which redirects again to the file; 404 if the release has no front cover
    return getImage(out, `https://coverartarchive.org/release/${encodeURIComponent(q.mbReleaseId)}/front-500`);
}

async function fromDeezer(out: Outbound, q: CoverQuery): Promise<Image | null> {
    const url = new URL('https://api.deezer.com/search');
    url.searchParams.set('q', `artist:"${q.artist!.replace(/"/g, '')}" track:"${q.title.replace(/"/g, '')}"`);
    url.searchParams.set('limit', '1');
    const json = await getJson(out, url);
    const first = isObject(json) && Array.isArray(json.data) ? json.data[0] : null;
    const album = isObject(first) && isObject(first.album) ? first.album : null;
    const cover = album && (album.cover_big ?? album.cover_xl ?? album.cover_medium);
    return typeof cover === 'string' ? getImage(out, cover) : null;
}

async function fromItunes(out: Outbound, q: CoverQuery): Promise<Image | null> {
    const url = new URL('https://itunes.apple.com/search');
    url.searchParams.set('term', `${q.artist} ${q.title}`);
    url.searchParams.set('entity', 'song');
    url.searchParams.set('limit', '1');
    const json = await getJson(out, url);
    const first = isObject(json) && Array.isArray(json.results) ? json.results[0] : null;
    const artwork = isObject(first) ? first.artworkUrl100 : null;
    // the URL ends in the size; 600 px is the same file scaled by their CDN
    return typeof artwork === 'string' ? getImage(out, artwork.replace(/\/100x100bb\.(jpg|png|webp)$/, '/600x600bb.$1')) : null;
}

// The Cover Art Archive's front cover of the picked release; failing that the
// first Deezer hit for artist + title, then iTunes. The two fallbacks search
// by name, so they are only tried when the song has an artist: a title alone
// would match some other band's song of the same name.
export async function findCover(out: Outbound, q: CoverQuery): Promise<FoundCover | null> {
    const sources: [CoverSource, (out: Outbound, q: CoverQuery) => Promise<Image | null>][] = [
        ['coverartarchive', fromCoverArtArchive],
        ...(q.artist ? [['deezer', fromDeezer], ['itunes', fromItunes]] as typeof sources : []),
    ];
    let failure: unknown = null;
    for (const [source, find] of sources) {
        try {
            const image = await find(out, q);
            if (image)
                return { ...image, source };
        } catch (e) {
            // one source being down shouldn't stop the next from answering
            failure ??= e;
        }
    }
    if (failure)
        throw failure;
    return null;
}

// --- the cache --------------------------------------------------------------------

const EXTENSION: Record<ImageMime, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MIME_BY_EXTENSION: Record<string, ImageMime> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

// Names we made up ourselves (32 hex digits + extension): nothing from a
// request or another site ever becomes part of a path.
const COVER_FILE = /^([0-9a-f]{32})\.(jpg|png|webp)$/;

// The path and type of a stored cover, or null if `file` isn't one of ours.
// The type comes from the name, not from the database column.
export function coverPath(coversDir: string, file: string): { path: string, mime: ImageMime, version: string } | null {
    const m = COVER_FILE.exec(file);
    return m ? { path: join(coversDir, file), mime: MIME_BY_EXTENSION[m[2]!]!, version: m[1]! } : null;
}

export async function storeCover(coversDir: string, image: Image): Promise<{ file: string, mime: ImageMime }> {
    await mkdir(coversDir, { recursive: true });
    const file = `${randomBytes(16).toString('hex')}.${EXTENSION[image.mime]}`;
    // written under a temporary name first, so a half-written cover is never served
    const tmp = join(coversDir, `.${file}.tmp`);
    await writeFile(tmp, image.bytes, { flag: 'wx' });
    await rename(tmp, join(coversDir, file));
    return { file, mime: image.mime };
}

export async function removeCover(coversDir: string, file: string | null): Promise<void> {
    const cover = file === null ? null : coverPath(coversDir, file);
    if (cover)
        await unlink(cover.path).catch(() => {});
}
