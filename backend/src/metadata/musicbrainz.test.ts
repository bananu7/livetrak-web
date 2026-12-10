import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseRecordings, searchUrl } from './musicbrainz.js';
import { UpstreamError } from './outbound.js';

// A real answer to recording:"Paranoid" AND artist:"Black Sabbath" (2026-12-10),
// trimmed to the fields the parser reads.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/musicbrainz-recordings.json', import.meta.url), 'utf8'));

describe('searchUrl', () => {
    it('quotes the title and artist as Lucene phrases', () => {
        const url = searchUrl('Say "Hello" \\ wave', 'AC/DC');
        expect(url.origin + url.pathname).toBe('https://musicbrainz.org/ws/2/recording');
        expect(url.searchParams.get('query')).toBe('recording:"Say \\"Hello\\" \\\\ wave" AND artist:"AC/DC"');
        expect(url.searchParams.get('fmt')).toBe('json');
    });

    it('searches by title alone without an artist', () => {
        expect(searchUrl('Paranoid', null).searchParams.get('query')).toBe('recording:"Paranoid"');
    });
});

describe('parseRecordings', () => {
    const candidates = parseRecordings(fixture);

    it('lists a candidate per recording, with its artist and a release', () => {
        expect(candidates.length).toBeGreaterThan(3);
        for (const c of candidates) {
            expect(c.title).toBe('Paranoid');
            expect(c.artist).toBe('Black Sabbath');
            expect(c.recordingId).toMatch(/^[0-9a-f-]{36}$/);
            expect(c.score).toBe(100);
        }
        expect(candidates).toContainEqual({
            recordingId: '32c7dd3a-eecf-4a5c-8d84-b66a1b71707c',
            title: 'Paranoid',
            artist: 'Black Sabbath',
            releaseId: 'b3f77052-8b22-4e50-84fe-c5e803fdc407',
            release: 'Axe Attack',
            year: 1980,
            score: 100,
        });
    });

    it('puts recordings with an official release first, the oldest first among them', () => {
        const official = new Set(['Axe Attack', 'I Love Rock!', 'Paranoid (super deluxe)', 'Backtrackin’ (20th anniversary edition)']);
        const flags = candidates.map(c => c.release !== null && official.has(c.release));
        expect(flags.indexOf(false)).toBe(flags.lastIndexOf(true) + 1);
        const years = candidates.filter((_, i) => flags[i]).map(c => c.year);
        expect(years).toEqual([...years].sort((a, b) => a! - b!));
    });

    it('picks the earliest official release of a recording', () => {
        const deluxe = candidates.find(c => c.recordingId === 'f858f3ed-06bd-4495-aa84-935530dc70c6')!;
        expect(deluxe.releaseId).toBe('1454b1b2-efdc-4043-b413-5c56343e74ff');
        expect(deluxe.year).toBe(2016);
    });

    it('keeps a recording with no release at all', () => {
        expect(candidates.find(c => c.recordingId === 'c2a95a8f-f4fc-4621-b44d-a51c6c272d0d'))
            .toMatchObject({ releaseId: null, release: null, year: null });
    });

    it('joins several credited artists and skips entries it cannot read', () => {
        const out = parseRecordings({
            recordings: [
                {
                    id: '11111111-1111-4111-8111-111111111111', score: 87.6, title: 'Under Pressure',
                    'artist-credit': [{ name: 'Queen', joinphrase: ' & ' }, { name: 'David Bowie' }],
                    'first-release-date': '1981-10-26',
                },
                { id: 'not-a-uuid', title: 'x', 'artist-credit': [{ name: 'y' }] },
                { id: '22222222-2222-4222-8222-222222222222', title: 'No artist' },
                'junk',
                // the same title, artist and release again: one line for the editor
                {
                    id: '33333333-3333-4333-8333-333333333333', score: 50, title: 'under pressure',
                    'artist-credit': [{ name: 'Queen', joinphrase: ' & ' }, { name: 'David Bowie' }],
                },
            ],
        });
        expect(out).toEqual([{
            recordingId: '11111111-1111-4111-8111-111111111111', title: 'Under Pressure', artist: 'Queen & David Bowie',
            releaseId: null, release: null, year: 1981, score: 88,
        }]);
    });

    it('rejects an answer of another shape', () => {
        expect(() => parseRecordings({ error: 'The MusicBrainz web server is currently busy. Please try again later.' }))
            .toThrow(UpstreamError);
        expect(() => parseRecordings(null)).toThrow(UpstreamError);
    });
});
