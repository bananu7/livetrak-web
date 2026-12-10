import { ChangeEvent, DragEvent, FormEvent, useEffect, useRef, useState } from 'react'
import type { SongAttachment } from '../../backend/src/api/types'
import { type Me, deleteSongAttachment, hasRole, listSongAttachments, patchSongAttachment, uploadSongAttachment } from '../api'
import {
    ACCEPT, canEditAttachment, formatBytes, kindName, percent, splitFilename, uploadProblem, upsertAttachment,
} from '../songs/attachments'
import { formatDay } from '../songs/songs'

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

type Sending = { name: string, sent: number, total: number };

export type SongAttachmentsProps = {
    songId: number,
    me: Me,
}

// Sheet music, tabs and charts for a song: everyone downloads, editors upload,
// the uploader (or an admin) renames, labels and deletes.
export function SongAttachments({ songId, me }: SongAttachmentsProps) {
    const [list, setList] = useState<SongAttachment[]|null>(null);
    const [loadError, setLoadError] = useState<string|null>(null);
    // one line per file that couldn't be uploaded
    const [problems, setProblems] = useState<string[]>([]);
    const [sending, setSending] = useState<Sending|null>(null);
    const [queued, setQueued] = useState(0);
    const [dragging, setDragging] = useState(false);
    const [previewId, setPreviewId] = useState<number|null>(null);
    const [editingId, setEditingId] = useState<number|null>(null);
    const picker = useRef<HTMLInputElement>(null);
    const canUpload = hasRole(me, 'editor');

    useEffect(() => {
        let stale = false;
        setList(null);
        setLoadError(null);
        listSongAttachments(songId)
            .then(l => { if (!stale) setList(l); })
            .catch(e => { if (!stale) setLoadError(message(e)); });
        return () => { stale = true; };
    }, [songId]);

    // one at a time, so progress is readable and a failure names its file
    const upload = async (files: File[]) => {
        if (sending || files.length === 0)
            return;
        const failed: string[] = [];
        setProblems([]);
        for (const [i, file] of files.entries()) {
            setQueued(files.length - i - 1);
            const problem = uploadProblem(file);
            if (problem) {
                failed.push(`${file.name}: ${problem}`);
                continue;
            }
            setSending({ name: file.name, sent: 0, total: file.size });
            try {
                const created = await uploadSongAttachment(songId, file, (sent, total) => setSending({ name: file.name, sent, total }));
                setList(l => upsertAttachment(l ?? [], created));
            } catch (e) {
                failed.push(`${file.name}: ${message(e)}`);
            }
        }
        setSending(null);
        setQueued(0);
        setProblems(failed);
    };

    const onPick = (e: ChangeEvent<HTMLInputElement>) => {
        const files = Array.from(e.target.files ?? []);
        e.target.value = '';
        void upload(files);
    };

    const onDrop = (e: DragEvent) => {
        e.preventDefault();
        setDragging(false);
        void upload(Array.from(e.dataTransfer.files));
    };

    const remove = async (a: SongAttachment) => {
        if (!window.confirm(`Delete ${a.filename}? This can't be undone.`))
            return;
        try {
            await deleteSongAttachment(a.id);
            setList(l => (l ?? []).filter(x => x.id !== a.id));
            if (previewId === a.id)
                setPreviewId(null);
        } catch (e) {
            setProblems([`${a.filename}: ${message(e)}`]);
        }
    };

    const preview = list?.find(a => a.id === previewId && a.inlineUrl) ?? null;

    return (
        <section className="songAttachments">
            <h3>Attachments{list ? ` (${list.length})` : ''}</h3>
            {loadError && <p className="loadError">Couldn't load the attachments: {loadError}</p>}
            {!list && !loadError && <p className="empty">Loading…</p>}
            {list && list.length === 0 && <p className="empty">No sheet music, tabs or charts yet.</p>}
            {list && list.length > 0 &&
                <table>
                    <thead>
                        <tr><th>file</th><th>label</th><th>instrument</th><th>type</th><th>size</th><th>added</th><th></th></tr>
                    </thead>
                    <tbody>
                        {list.map(a => editingId === a.id
                            ? <EditRow key={a.id} attachment={a}
                                onSaved={saved => { setList(l => upsertAttachment(l ?? [], saved)); setEditingId(null); }}
                                onCancel={() => setEditingId(null)} />
                            : <tr key={a.id}>
                                <td><a href={a.downloadUrl} download={a.filename} title="download">{a.filename}</a></td>
                                <td>{a.label ?? ''}</td>
                                <td>{a.instrument ?? ''}</td>
                                <td>{kindName(a.kind)}</td>
                                <td>{formatBytes(a.size)}</td>
                                <td title={a.createdAt}>{formatDay(a.createdAt)} · {a.uploaderName ?? 'deleted user'}</td>
                                <td className="attachmentActions">
                                    {a.inlineUrl &&
                                        <button onClick={() => setPreviewId(previewId === a.id ? null : a.id)}>
                                            {previewId === a.id ? 'Hide' : 'Preview'}
                                        </button>}
                                    {canEditAttachment(me, a) && <>
                                        <button onClick={() => setEditingId(a.id)}>Edit</button>
                                        <button onClick={() => remove(a)}>Delete</button>
                                    </>}
                                </td>
                            </tr>
                        )}
                    </tbody>
                </table>
            }

            {preview &&
                <div className="attachmentPreview">
                    <p className="noteMeta">{preview.filename} <button onClick={() => setPreviewId(null)}>Close</button></p>
                    {/* The backend serves these with a CSP that allows nothing; the
                        iframe gets no sandbox attribute because browsers' PDF
                        viewers don't run in a sandboxed frame. */}
                    {preview.kind === 'pdf'
                        ? <iframe src={preview.inlineUrl!} title={preview.filename} referrerPolicy="no-referrer" />
                        : <img src={preview.inlineUrl!} alt={preview.filename} />}
                </div>
            }

            {canUpload &&
                <div className={`attachmentDrop${dragging ? ' dragging' : ''}`}
                    onDragOver={e => { e.preventDefault(); setDragging(true); }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={onDrop}>
                    {sending
                        ? <>
                            <p>Uploading {sending.name}… {percent(sending.sent, sending.total)}%{queued > 0 && ` (${queued} more waiting)`}</p>
                            <progress value={sending.sent} max={sending.total || 1} />
                        </>
                        : <p>
                            Drop files here, or <button onClick={() => picker.current?.click()}>choose files</button>.
                            {' '}<span className="noteMeta">PDF, Guitar Pro, MusicXML, MIDI, PNG/JPEG or text chord sheets, up to 50 MB each.</span>
                        </p>}
                    <input ref={picker} type="file" multiple accept={ACCEPT} hidden onChange={onPick} />
                </div>
            }
            {problems.length > 0 &&
                <ul className="attachmentProblems">
                    {problems.map((p, i) => <li key={i} className="loadError">{p}</li>)}
                </ul>
            }
        </section>
    );
}

type EditRowProps = {
    attachment: SongAttachment,
    onSaved: (a: SongAttachment) => void,
    onCancel: () => void,
}

// Rename and label in place. The extension isn't editable: the file's type was
// checked against it when it was uploaded.
function EditRow({ attachment: a, onSaved, onCancel }: EditRowProps) {
    const { stem, ext } = splitFilename(a.filename);
    const [name, setName] = useState(stem);
    const [label, setLabel] = useState(a.label ?? '');
    const [instrument, setInstrument] = useState(a.instrument ?? '');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string|null>(null);

    const save = async (e: FormEvent) => {
        e.preventDefault();
        if (name.trim() === '') {
            setError('the name is empty');
            return;
        }
        setSaving(true);
        setError(null);
        try {
            onSaved(await patchSongAttachment(a.id, {
                filename: `${name.trim()}${ext}`,
                label: label.trim() || null,
                instrument: instrument.trim() || null,
            }));
        } catch (err) {
            setError(message(err));
            setSaving(false);
        }
    };

    return (
        <tr>
            <td colSpan={7}>
                <form className="attachmentEdit" onSubmit={save}>
                    <label>name <input value={name} maxLength={150} onChange={e => setName(e.target.value)} autoFocus />{ext}</label>
                    <label>label <input value={label} maxLength={100} placeholder="Guitar tab" onChange={e => setLabel(e.target.value)} /></label>
                    <label>instrument <input value={instrument} maxLength={100} placeholder="Bass" onChange={e => setInstrument(e.target.value)} /></label>
                    <button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
                    <button type="button" onClick={onCancel} disabled={saving}>Cancel</button>
                    {error && <span className="loadError">{error}</span>}
                </form>
            </td>
        </tr>
    );
}
