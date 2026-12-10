import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SongDetail } from '../../backend/src/api/types';
import { SongMetadataEditor } from './SongMetadataEditor';

const song: SongDetail = {
    id: 3, title: 'Paranoid', notes: null,
    artist: 'Black Sabbath', release: 'Paranoid', year: 1970,
    mbRecordingId: null, mbReleaseId: null,
    coverUrl: '/api/songs/3/cover?v=abc', spotifyUrl: null, youtubeUrl: 'https://www.youtube.com/watch?v=0qanF-91aJo',
    typicalSeconds: null, takes: [], sessionNotes: [],
};

describe('SongMetadataEditor', () => {
    it('starts from what the song has, with the search prefilled and nothing looked up', () => {
        const html = renderToStaticMarkup(<SongMetadataEditor song={song} onChange={() => {}} onClose={() => {}} />);
        expect(html).toContain('Find on MusicBrainz');
        expect(html).toContain('placeholder="Title" aria-label="Title" value="Paranoid"');
        expect(html).toContain('id="songArtist" maxLength="300" value="Black Sabbath"');
        expect(html).toContain('id="songYear" inputMode="numeric" maxLength="4" value="1970"');
        expect(html).toContain('value="https://www.youtube.com/watch?v=0qanF-91aJo"');
        expect(html).toContain('Find the cover again');
        expect(html).toContain('Remove the cover');
        expect(html).not.toContain('songCandidates');
    });

    it('asks for an artist before looking for a cover', () => {
        const bare = { ...song, artist: null, release: null, year: null, coverUrl: null };
        const html = renderToStaticMarkup(<SongMetadataEditor song={bare} onChange={() => {}} onClose={() => {}} />);
        expect(html).toContain('title="Save an artist first"');
        expect(html).not.toContain('Remove the cover');
    });
});
