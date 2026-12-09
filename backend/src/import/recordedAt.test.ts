import { describe, expect, it } from 'vitest';
import { folderRecordedAt } from './recordedAt.js';

const iso = (folder: string) => folderRecordedAt(folder)?.toISOString() ?? null;

describe('folderRecordedAt', () => {
    it('reads the folder name as Warsaw time, summer and winter', () => {
        expect(iso('250715_193000')).toBe('2025-07-15T17:30:00.000Z'); // CEST, +2
        expect(iso('251210_193000')).toBe('2025-12-10T18:30:00.000Z'); // CET, +1
        expect(iso('190801_090502')).toBe('2019-08-01T07:05:02.000Z');
    });

    it('handles the days the clocks change', () => {
        // 2025-03-30: 02:00 CET -> 03:00 CEST
        expect(iso('250330_015959')).toBe('2025-03-30T00:59:59.000Z');
        expect(iso('250330_030000')).toBe('2025-03-30T01:00:00.000Z');
        // a wall time that doesn't exist is read with the winter offset
        expect(iso('250330_023000')).toBe('2025-03-30T01:30:00.000Z');
        // 2025-10-26: 03:00 CEST -> 02:00 CET; 02:30 happens twice, the earlier one wins
        expect(iso('251026_023000')).toBe('2025-10-26T00:30:00.000Z');
        expect(iso('251026_033000')).toBe('2025-10-26T02:30:00.000Z');
        expect(iso('251026_013000')).toBe('2025-10-25T23:30:00.000Z');
    });

    it('rejects names that are not a real date and time', () => {
        expect(folderRecordedAt('250231_120000')).toBeNull();
        expect(folderRecordedAt('251301_120000')).toBeNull();
        expect(folderRecordedAt('250101_240000')).toBeNull();
        expect(folderRecordedAt('250101_126000')).toBeNull();
        expect(folderRecordedAt('older')).toBeNull();
    });
});
