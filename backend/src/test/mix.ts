// Mix data fixtures for tests.

import type { ChannelState, MixData } from '../mix/format.js';

export function channel(over: Partial<ChannelState> = {}): ChannelState {
    return {
        volumeDb: 0, mute: false, solo: false, pan: 0, fxSend: 0,
        eq: { bypass: false, lowCut: false, highDb: 0, midDb: 0, midFrequency: 1000, lowDb: 0 },
        ...over,
    };
}

export function mix(channels: Record<string, ChannelState>): MixData {
    return { channels, master: { volumeDb: -3, mute: false }, fxReturn: { volumeDb: -10, mute: true } };
}
