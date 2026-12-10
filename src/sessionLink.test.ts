import { describe, expect, it } from 'vitest';
import { parseSessionHash, sessionHash } from './sessionLink';

describe('session links', () => {
    it('builds links, with a time when there is one', () => {
        expect(sessionHash(12)).toBe('#/session/12');
        expect(sessionHash(12, null)).toBe('#/session/12');
        expect(sessionHash(12, 0)).toBe('#/session/12');
        expect(sessionHash(12, 754.46)).toBe('#/session/12?t=754.5');
    });

    it('parses them back', () => {
        expect(parseSessionHash('#/session/12')).toEqual({ id: 12, at: null });
        expect(parseSessionHash('#/session/12?t=754.5')).toEqual({ id: 12, at: 754.5 });
        expect(parseSessionHash(sessionHash(3, 61))).toEqual({ id: 3, at: 61 });
        expect(parseSessionHash('#/session/12?t=abc')).toBeNull();
        expect(parseSessionHash('#/songs')).toBeNull();
    });
});
