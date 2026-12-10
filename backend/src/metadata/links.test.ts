import { describe, expect, it } from 'vitest';
import { normalizeSpotifyUrl, normalizeYoutubeUrl } from './links.js';

describe('normalizeSpotifyUrl', () => {
    it('keeps the kind and id of track and album links', () => {
        expect(normalizeSpotifyUrl('https://open.spotify.com/track/1jzDzZWeSDBg5fhNc3tczV?si=abc123'))
            .toBe('https://open.spotify.com/track/1jzDzZWeSDBg5fhNc3tczV');
        expect(normalizeSpotifyUrl(' https://open.spotify.com/intl-pl/track/1jzDzZWeSDBg5fhNc3tczV/ '))
            .toBe('https://open.spotify.com/track/1jzDzZWeSDBg5fhNc3tczV');
        expect(normalizeSpotifyUrl('https://open.spotify.com/album/6r7LZXAVueS5DqdrvXJJK7'))
            .toBe('https://open.spotify.com/album/6r7LZXAVueS5DqdrvXJJK7');
    });

    it('refuses anything else', () => {
        for (const bad of [
            '', 'spotify', 'spotify:track:1jzDzZWeSDBg5fhNc3tczV',
            'https://open.spotify.com/playlist/1jzDzZWeSDBg5fhNc3tczV',
            'https://open.spotify.com/track/short',
            'https://open.spotify.com.evil.example/track/1jzDzZWeSDBg5fhNc3tczV',
            'https://evil.example/?u=https://open.spotify.com/track/1jzDzZWeSDBg5fhNc3tczV',
            'javascript:alert(1)//open.spotify.com/track/1jzDzZWeSDBg5fhNc3tczV',
        ])
            expect(normalizeSpotifyUrl(bad), bad).toBeNull();
    });
});

describe('normalizeYoutubeUrl', () => {
    it('reads the video id from the usual link shapes', () => {
        const want = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
        for (const ok of [
            'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            'https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s&list=PL123',
            'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
            'https://music.youtube.com/watch?v=dQw4w9WgXcQ&feature=share',
            'https://youtu.be/dQw4w9WgXcQ?si=xyz',
            'https://www.youtube.com/embed/dQw4w9WgXcQ',
            'https://www.youtube.com/shorts/dQw4w9WgXcQ',
            'http://www.youtube.com/watch?v=dQw4w9WgXcQ',
        ])
            expect(normalizeYoutubeUrl(ok), ok).toBe(want);
    });

    it('refuses anything else', () => {
        for (const bad of [
            '', 'dQw4w9WgXcQ',
            'https://www.youtube.com/watch?v=tooshort',
            'https://www.youtube.com/watch?v=dQw4w9WgXcQ"><script>',
            'https://www.youtube.com/playlist?list=PL123',
            'https://www.youtube.com/channel/dQw4w9WgXcQ',
            'https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ',
            'https://vimeo.com/123456',
        ])
            expect(normalizeYoutubeUrl(bad), bad).toBeNull();
    });
});
