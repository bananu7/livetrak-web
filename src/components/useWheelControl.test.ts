import { describe, expect, it } from 'vitest';
import { SCROLL_THROUGH_MS, wheelEngages } from './useWheelControl';

const knob = {};

describe('wheelEngages', () => {
    it('engages a control when the page has been still', () => {
        expect(wheelEngages({ lastAt: -Infinity, owner: null }, 0)).toBe(true);
        expect(wheelEngages({ lastAt: 1000, owner: null }, 1000 + SCROLL_THROUGH_MS)).toBe(true);
    });

    it('lets an ongoing page scroll pass over a control', () => {
        expect(wheelEngages({ lastAt: 1000, owner: null }, 1100)).toBe(false);
    });

    it('keeps engaging while a control is being wheeled, however fast', () => {
        expect(wheelEngages({ lastAt: 1000, owner: knob }, 1010)).toBe(true);
    });
});
