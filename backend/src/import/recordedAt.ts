// Folder name (YYMMDD_HHMMSS, the recorder's clock) -> instant. The recorder
// runs on Polish local time, so the wall time is read in Europe/Warsaw.

const TIME_ZONE = 'Europe/Warsaw';
const FOLDER_TIME = /^(\d{2})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
});

// UTC offset of the zone at a whole-second instant, in ms (+2h in summer).
function zoneOffset(utcMs: number): number {
    const parts: Record<string, number> = {};
    for (const p of formatter.formatToParts(new Date(utcMs)))
        if (p.type !== 'literal')
            parts[p.type] = parseInt(p.value, 10);
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - utcMs;
}

// Null if the name isn't a valid date and time. A wall time that occurs twice
// (the autumn hour) takes the earlier instant; one skipped in spring is read
// with the winter offset, i.e. lands an hour later (Temporal's 'compatible').
export function folderRecordedAt(folder: string): Date | null {
    const m = FOLDER_TIME.exec(folder);
    if (!m)
        return null;
    const [yy, mo, d, h, mi, s] = m.slice(1).map(Number);
    // two-digit years: the L-12 is from 2018, so this century
    const wall = Date.UTC(2000 + yy, mo - 1, d, h, mi, s);
    const check = new Date(wall);
    if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59 || s > 59)
        return null;

    // The offsets in force a day either side; Warsaw never changes twice within that.
    const before = zoneOffset(wall - DAY_MS);
    const after = zoneOffset(wall + DAY_MS);
    const valid = [wall - before, wall - after]
        .filter(t => t + zoneOffset(t) === wall)
        .sort((a, b) => a - b);
    return new Date(valid.length > 0 ? valid[0] : wall - before);
}
