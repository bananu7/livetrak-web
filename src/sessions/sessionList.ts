import type { SessionSummary } from '../../backend/src/api/types'

const pad = (n: number) => String(n).padStart(2, '0');

// "2026-12-06" in the browser's time zone; null if undated
export function recordedDate(s: Pick<SessionSummary, 'recordedAt'>): string | null {
    if (!s.recordedAt)
        return null;
    const d = new Date(s.recordedAt);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// "1h50m", "1h05m", "45m"; "—" when unknown
export function formatLength(seconds: number | null): string {
    if (seconds === null || !Number.isFinite(seconds) || seconds < 0)
        return '—';
    const minutes = Math.round(seconds / 60);
    const h = Math.floor(minutes / 60);
    return h > 0 ? `${h}h${pad(minutes % 60)}m` : `${minutes}m`;
}

export type YearGroup = { year: string, sessions: SessionSummary[] };

export const UNDATED = 'Undated';

// Groups by the local year, keeping the incoming order (newest first, as the
// API returns them); undated sessions go last.
export function groupByYear(sessions: SessionSummary[]): YearGroup[] {
    const groups: YearGroup[] = [];
    const byYear = new Map<string, YearGroup>();
    for (const s of sessions) {
        const year = s.recordedAt ? String(new Date(s.recordedAt).getFullYear()) : UNDATED;
        let g = byYear.get(year);
        if (!g) {
            g = { year, sessions: [] };
            byYear.set(year, g);
            groups.push(g);
        }
        g.sessions.push(s);
    }
    const undated = byYear.get(UNDATED);
    return undated ? [...groups.filter(g => g !== undated), undated] : groups;
}

// Case-insensitive match on song titles and the folder name; blank matches all.
export function matchesFilter(s: SessionSummary, filter: string): boolean {
    const q = filter.trim().toLowerCase();
    if (!q)
        return true;
    return s.folder.toLowerCase().includes(q) || s.songTitles.some(t => t.toLowerCase().includes(q));
}
