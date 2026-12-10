// Links to a song's original recording. Only Spotify track/album links and
// YouTube video links are accepted, and they are stored in one normal form,
// so the player can build the embed URL from the id without trusting the
// stored string any further.

function parse(value: string): URL | null {
    try {
        const url = new URL(value.trim());
        return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
    } catch {
        return null;
    }
}

// https://open.spotify.com/track/<22 chars> (also /album/, an /intl-xx/ prefix,
// and whatever ?si= query the share button adds) -> https://open.spotify.com/<kind>/<id>
export function normalizeSpotifyUrl(value: string): string | null {
    const url = parse(value);
    if (!url || url.hostname.toLowerCase() !== 'open.spotify.com')
        return null;
    const m = /^\/(?:intl-[a-z]{2}(?:-[a-zA-Z]{2})?\/)?(track|album)\/([A-Za-z0-9]{22})\/?$/.exec(url.pathname);
    return m ? `https://open.spotify.com/${m[1]}/${m[2]}` : null;
}

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

// youtube.com/watch?v=<id>, youtu.be/<id>, /embed/<id>, /shorts/<id>, music.youtube.com
// -> https://www.youtube.com/watch?v=<id>
export function normalizeYoutubeUrl(value: string): string | null {
    const url = parse(value);
    if (!url)
        return null;
    const host = url.hostname.toLowerCase();
    let id: string | null = null;
    if (host === 'youtu.be')
        id = url.pathname.slice(1).replace(/\/$/, '');
    else if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
        if (url.pathname === '/watch')
            id = url.searchParams.get('v');
        else
            id = /^\/(?:embed|shorts|live)\/([^/]+)\/?$/.exec(url.pathname)?.[1] ?? null;
    }
    return id !== null && YOUTUBE_ID.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
}
