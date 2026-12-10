// Links into the player: #/session/12 opens a session, #/session/12?t=754.5
// opens it with the playhead at 754.5 s (a song take, a note).

export function sessionHash(sessionId: number, atSeconds?: number | null): string {
    if (atSeconds === undefined || atSeconds === null || !Number.isFinite(atSeconds) || atSeconds <= 0)
        return `#/session/${sessionId}`;
    return `#/session/${sessionId}?t=${Math.round(atSeconds * 10) / 10}`;
}

export function parseSessionHash(hash: string): { id: number, at: number | null } | null {
    const m = /^#\/session\/(\d+)(?:\?t=(\d+(?:\.\d+)?))?$/.exec(hash);
    if (!m)
        return null;
    return { id: Number(m[1]), at: m[2] === undefined ? null : Number(m[2]) };
}
