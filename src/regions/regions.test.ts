import { describe, expect, it } from 'vitest';
import type { SessionRegion } from '../../backend/src/api/types';
import { canSplit, findSong, formatBpm, isUnreviewed, newRegionBounds, nextRegion, regionAt, regionLabel, upsertRegion } from './regions';

function region(id: number, startSeconds: number, endSeconds: number, extra: Partial<SessionRegion> = {}): SessionRegion {
    return {
        id, startSeconds, endSeconds, songId: null, songTitle: null, source: 'auto',
        confidence: null, confirmedBy: null, confirmedAt: null, bpm: null, ...extra,
    };
}

describe('regions', () => {
    it('labels and formats', () => {
        expect(regionLabel(region(1, 0, 1))).toBe('Unlabelled');
        expect(regionLabel(region(1, 0, 1, { songTitle: 'Alpha' }))).toBe('Alpha');
        expect(formatBpm(127.6)).toBe('128 BPM');
        expect(formatBpm(null)).toBeNull();
        expect(formatBpm(0)).toBeNull();
        expect(isUnreviewed(region(1, 0, 1))).toBe(true);
        expect(isUnreviewed(region(1, 0, 1, { confirmedAt: '2026-12-09T00:00:00Z' }))).toBe(false);
    });

    it('finds the region at a time', () => {
        const rs = [region(1, 10, 100), region(2, 90, 200), region(3, 300, 400)];
        expect(regionAt(rs, 5)).toBeNull();
        expect(regionAt(rs, 10)?.id).toBe(1);
        expect(regionAt(rs, 95)?.id).toBe(2);
        expect(regionAt(rs, 200)).toBeNull();
        expect(regionAt(rs, 399.9)?.id).toBe(3);
    });

    it('replaces a region keeping start order', () => {
        const rs = [region(1, 10, 100), region(2, 200, 300)];
        expect(upsertRegion(rs, region(2, 5, 50)).map(r => r.id)).toEqual([2, 1]);
        expect(upsertRegion(rs, region(3, 150, 160)).map(r => r.id)).toEqual([1, 3, 2]);
    });

    it('places a new region at the playhead', () => {
        const rs = [region(1, 10, 100), region(2, 200, 300)];
        expect(newRegionBounds(rs, 100, 1000)).toEqual({ startSeconds: 100, endSeconds: 200 });
        expect(newRegionBounds(rs, 400.04, 1000)).toEqual({ startSeconds: 400, endSeconds: 580 });
        expect(newRegionBounds(rs, 900, 1000)).toEqual({ startSeconds: 900, endSeconds: 1000 });
        expect(newRegionBounds(rs, 999.5, 1000)).toBeNull();
        expect(newRegionBounds(rs, 50, 1000)).toBeNull();
    });

    it('splits only with room on both sides', () => {
        expect(canSplit(region(1, 10, 100), 50)).toBe(true);
        expect(canSplit(region(1, 10, 100), 10.5)).toBe(false);
        expect(canSplit(region(1, 10, 100), 99.5)).toBe(false);
        expect(canSplit(region(1, 10, 100), 150)).toBe(false);
    });

    it('finds the region to merge with', () => {
        const rs = [region(1, 10, 100), region(2, 110, 200), region(3, 500, 600)];
        expect(nextRegion(rs, rs[0])?.id).toBe(2);
        expect(nextRegion(rs, rs[1])).toBeNull(); // 300 s later: another song
        expect(nextRegion(rs, rs[2])).toBeNull();
    });

    it('matches song titles loosely', () => {
        const songs = [{ id: 1, title: 'Alpha ', notes: null, regionCount: 0 }];
        expect(findSong(songs, ' alpha')?.id).toBe(1);
        expect(findSong(songs, 'Beta')).toBeUndefined();
    });
});
