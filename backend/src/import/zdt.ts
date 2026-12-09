// Markers from the Zoom L-12 project file (PRJDATA.ZDT). Adapted from the
// player's binaryZdtToProjectData (src/zoom/zoom_l12.ts), made tolerant of
// short or garbage files since the importer reads whatever is on the volume.

// Up to 99 markers, 8 bytes each (little-endian sample position, low then
// high word), from this offset; an all-zero entry ends the list.
const MARKERS_OFFSET = 0x05D0;
const MAX_MARKERS = 99;

// The recorder's sample rate; the player assumes it too.
export const ZDT_SAMPLE_RATE = 44100;

// Marker sample positions in file order. A truncated file yields the markers
// that fit. The player ignores the high word (always 0 in practice); here a
// non-zero one (> 27 hours in) is taken as garbage and ends the list.
export function parseZdtMarkers(bytes: Uint8Array): number[] {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const markers: number[] = [];
    for (let i = 0; i < MAX_MARKERS; i++) {
        const at = MARKERS_OFFSET + i * 8;
        if (at + 8 > view.byteLength)
            break;
        const low = view.getUint32(at, true);
        const high = view.getUint32(at + 4, true);
        if (high !== 0 || low === 0)
            break;
        markers.push(low);
    }
    return markers;
}
