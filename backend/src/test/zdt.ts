// A fake project file: zeros, with marker entries (low word, high word) from 0x05D0.
export function fakeZdt(markers: number[], size = 0x05D0 + 99 * 8 + 64, high: number[] = []): Uint8Array {
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    markers.forEach((m, i) => {
        const at = 0x05D0 + i * 8;
        if (at + 8 <= size) {
            view.setUint32(at, m, true);
            view.setUint32(at + 4, high[i] ?? 0, true);
        }
    });
    return bytes;
}
