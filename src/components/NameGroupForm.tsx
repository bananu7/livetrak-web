import { FormEvent, useId, useState } from 'react';
import type { GroupTake, NameGroupResult, Song } from '../../backend/src/api/types';
import { formatLength, formatRange, sessionHref, sessionName } from '../songs/songs';
import { GroupChangedError, nameGroup } from '../suggestions/nameGroup';
import { nameGroupButton, nameGroupInput, takeDay } from '../suggestions/suggestions';
import './Suggestions.css';

export type NameGroupFormProps = {
    groupId: number,
    // every take of the group, the one the page is on included
    takes: GroupTake[],
    // the region the form was opened from, listed as "this take"
    hereRegionId?: number,
    // the songs loaded so far, for the title's suggestions; may still be empty
    songs: Song[],
    onNamed: (result: NameGroupResult) => void,
    // the group was named or changed meanwhile: read it again and show `message`
    onChanged: (message: string) => void,
    onCancel: () => void,
};

// "Name this song…": one title for a group of takes that sound alike, with a
// tick per take, so the ones that don't belong can be left out.
export function NameGroupForm(props: NameGroupFormProps) {
    const listId = useId();
    const all = props.takes.map(t => t.regionId);
    const [title, setTitle] = useState('');
    const [ticked, setTicked] = useState<number[]>(all);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const input = nameGroupInput(title, props.songs, ticked, all);
    const count = all.filter(id => ticked.includes(id)).length;

    // A failed save leaves the form as it was with the error under it, and the
    // same button tries again (nameGroup is safe to repeat).
    const submit = async (e: FormEvent) => {
        e.preventDefault();
        if (!input || busy)
            return;
        setBusy(true);
        setError(null);
        try {
            props.onNamed(await nameGroup(props.groupId, input));
        } catch (err) {
            if (err instanceof GroupChangedError)
                props.onChanged(err.message);
            else
                setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const toggle = (id: number, on: boolean) =>
        setTicked(ids => on ? [...ids.filter(x => x !== id), id] : ids.filter(x => x !== id));

    return (
        <form className="nameGroupForm" onSubmit={submit}>
            <ul className="groupTakes">
                {props.takes.map(t =>
                    <li key={t.regionId}>
                        <label>
                            <input type="checkbox" checked={ticked.includes(t.regionId)} disabled={busy}
                                onChange={e => toggle(t.regionId, e.target.checked)} />
                            <span className="takeDay">{takeDay(t)}</span>
                            <span className="takeSession" title={t.sessionFolder}>
                                {t.regionId === props.hereRegionId ? 'this take' : t.recordedAt !== null ? sessionName(t) : ''}
                            </span>
                            <span className="takeTimes">{formatRange(t.startSeconds, t.endSeconds)}</span>
                            <span className="takeLength">{formatLength(t.startSeconds, t.endSeconds)}</span>
                        </label>
                        <span className="takeOpen">
                            {t.regionId !== props.hereRegionId &&
                                <a href={sessionHref(t.sessionId, t.startSeconds)} title="Open this take in the player">Open</a>}
                        </span>
                    </li>
                )}
            </ul>
            <div className="nameGroupRow">
                <input className="nameGroupTitle" list={listId} value={title} placeholder="Song title" autoFocus
                    aria-label="Song title" disabled={busy} onChange={e => setTitle(e.target.value)} />
                <datalist id={listId}>
                    {props.songs.map(s => <option key={s.id} value={s.title} />)}
                </datalist>
                <button type="submit" className="btn primary" disabled={busy || !input}
                    title={count === 0 ? 'Tick at least one take' : undefined}>
                    {busy ? 'Saving…' : nameGroupButton(title, props.songs, count)}
                </button>
                <button type="button" className="btn" disabled={busy} onClick={props.onCancel}>Cancel</button>
            </div>
            {error && <div className="nameGroupError" role="alert">{error}</div>}
        </form>
    );
}
