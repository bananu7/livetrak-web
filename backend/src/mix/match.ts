// Carrying a session's mix over to another session: channels are matched by
// track name, whatever the tracks' order and files.

export type NamedTrack = {
    file: string,
    name: string,
    // mixer order; null = hidden
    position: number | null,
};

// Names match exactly once trimmed and case-folded ("Git A" is "git a "),
// nothing looser.
export function foldName(name: string): string {
    return name.normalize('NFC').trim().toLowerCase();
}

export type NameMatch = {
    // mix channel key (the source session's track file) -> the target session's track file
    fileOf: Map<string, string>,
    // names of the mix's channels with no track of that name in the target session
    mixOnly: string[],
    // names of the target session's visible tracks the mix has nothing for
    sessionOnly: string[],
};

// Pairs the channels of a mix (`channelKeys`: track files of the source
// session) with the target session's tracks. Where a session has a name more
// than once, visible tracks come first (in mixer order), then hidden ones, and
// the first with a name here gets the first with that name there, the second
// the second. A channel whose file is no longer a track of the source session
// has no name to go by: it's left out, under its file name.
export function matchByName(channelKeys: string[], source: NamedTrack[], target: NamedTrack[]): NameMatch {
    const keys = new Set(channelKeys);
    const targetsByName = new Map<string, NamedTrack[]>();
    for (const t of inMixerOrder(target)) {
        const name = foldName(t.name);
        targetsByName.set(name, [...(targetsByName.get(name) ?? []), t]);
    }

    const fileOf = new Map<string, string>();
    const mixOnly: string[] = [];
    const taken = new Set<string>();
    for (const s of inMixerOrder(source)) {
        if (!keys.delete(s.file))
            continue;
        const to = targetsByName.get(foldName(s.name))?.find(t => !taken.has(t.file));
        if (to) {
            taken.add(to.file);
            fileOf.set(s.file, to.file);
        } else {
            mixOnly.push(s.name);
        }
    }
    mixOnly.push(...keys);

    const sessionOnly = inMixerOrder(target).filter(t => t.position !== null && !taken.has(t.file)).map(t => t.name);
    return { fileOf, mixOnly, sessionOnly };
}

function inMixerOrder(tracks: NamedTrack[]): NamedTrack[] {
    return [...tracks].sort((a, b) =>
        (a.position === null ? 1 : 0) - (b.position === null ? 1 : 0)
        || (a.position ?? 0) - (b.position ?? 0)
        || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}
