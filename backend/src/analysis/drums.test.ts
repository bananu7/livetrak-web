import { describe, expect, it } from 'vitest';
import { isDrumTrack } from './drums.js';

// the same names as worker/tests/test_segment.py (test_drum_names, test_not_drum_names)
describe('isDrumTrack', () => {
    it.each(['Kick', 'kick in', 'SN top', 'Snare', 'BD', 'OHL', 'OH R', 'Ovh', 'Overheads', 'Tom 1', 'tom2', 'HH', 'Hi-hat', 'Drums', 'drumkit', 'Perc', 'OH', 'Snare[1]'])(
        'knows %s is drums', name => expect(isDrumTrack(name)).toBe(true));

    it.each(['Bartek gtr', 'Bass', 'Vox', 'Tommy vox', 'Keys', 'Synth', 'Ohm amp', 'Shaker mic', '1', '9/10', 'Bas K', 'Git Ł'])(
        'knows %s is not', name => expect(isDrumTrack(name)).toBe(false));
});
