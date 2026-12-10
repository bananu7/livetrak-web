import { useState, useEffect, useCallback } from 'react'
import './App.css'

import { Me, getMe, hasRole, signOut } from './api'
import { Login } from './components/Login.tsx'
import { SessionList } from './components/SessionList.tsx'
import { SongList } from './components/SongList.tsx'
import { SongPage } from './components/SongPage.tsx'
import { Player } from './components/Player.tsx'
import { Upload } from './components/Upload.tsx'
import { parseSessionHash, sessionHash } from './sessionLink.ts'
import { WorkerStatus } from './components/WorkerStatus.tsx'
import { AudioSystem } from './audio'

// TODO sound was created twice in debug mode, prolly need to clean up?
let audioSystem : AudioSystem|null = null;

// The page lives in the URL hash (#/session/12, #/upload), so reloading or
// sharing a link keeps it and the browser's back button returns to the list.
type Route = { kind: 'list' } | { kind: 'session', id: number, at: number | null } | { kind: 'upload' } | { kind: 'jobs' }
    | { kind: 'songs' } | { kind: 'song', id: number };

function routeFromHash(): Route {
    const session = parseSessionHash(window.location.hash);
    if (session)
        return { kind: 'session', ...session };
    const song = /^#\/song\/(\d+)$/.exec(window.location.hash);
    if (song)
        return { kind: 'song', id: Number(song[1]) };
    if (window.location.hash === '#/songs')
        return { kind: 'songs' };
    if (window.location.hash === '#/upload')
        return { kind: 'upload' };
    if (window.location.hash === '#/admin/jobs')
        return { kind: 'jobs' };
    return { kind: 'list' };
}

function App() {
    // undefined while asking the backend, null when signed out
    const [me, setMe] = useState<Me|null|undefined>(undefined);
    const [error, setError] = useState<string|null>(null);
    const [route, setRoute] = useState<Route>(routeFromHash);

    const loadMe = useCallback(() => {
        setError(null);
        getMe()
            .then(setMe)
            .catch(e => setError(e instanceof Error ? e.message : String(e)));
    }, []);

    useEffect(() => {
        if (!audioSystem)
            audioSystem = new AudioSystem();
        loadMe();
    }, [loadMe]);

    useEffect(() => {
        const onHash = () => setRoute(routeFromHash());
        window.addEventListener('hashchange', onHash);
        return () => window.removeEventListener('hashchange', onHash);
    }, []);

    const pickSession = (id: number) => {
        window.location.hash = sessionHash(id);
    };

    const logOut = async () => {
        try {
            await signOut();
        } finally {
            setMe(null);
        }
    };

    useEffect(() => {
        if (route.kind === 'list' || route.kind === 'upload')
            document.title = route.kind === 'upload' ? 'Upload - livetrak-web' : 'livetrak-web';
    }, [route]);

    if (error) {
        return (
            <div className="loadError">
                <p>Couldn't reach the server: {error}</p>
                <button onClick={loadMe}>Retry</button>
            </div>
        );
    }

    if (me === undefined)
        return <span>Loading...</span>;

    if (me === null)
        return <Login onSignedIn={loadMe} />;

    if (!audioSystem)
        return <span>Creating audio system...</span>;

    if (route.kind === 'upload' && hasRole(me, 'editor')) {
        return (
            <div>
                <p><a href="#/">◀ Sessions</a></p>
                <Upload onDone={pickSession} />
            </div>
        );
    }

    if (route.kind === 'songs') {
        return (
            <div>
                <p><a href="#/">◀ Sessions</a></p>
                <h2>Songs</h2>
                <SongList pickSong={id => { window.location.hash = `#/song/${id}`; }} />
            </div>
        );
    }

    if (route.kind === 'song') {
        return (
            <div>
                <p><a href="#/">◀ Sessions</a> · <a href="#/songs">Songs</a></p>
                <SongPage key={route.id} songId={route.id} />
            </div>
        );
    }

    if (route.kind === 'jobs' && hasRole(me, 'admin')) {
        return (
            <div>
                <p><a href="#/">◀ Sessions</a></p>
                <WorkerStatus />
            </div>
        );
    }

    if (route.kind !== 'session') {
        return (
            <div>
                <h1>livetrak-web</h1>
                <p className="account">
                    Signed in as <strong>{me.name}</strong> · <button className="link" onClick={logOut}>Sign out</button>
                </p>
                <p><a href="#/songs">Songs</a></p>
                {hasRole(me, 'editor') && <p><a href="#/upload">Upload a session</a></p>}
                {hasRole(me, 'admin') && <p><a href="#/admin/jobs">Analysis worker status</a></p>}
                <h2>Pick a session:</h2>
                <SessionList pickSession={pickSession} />
                <span>Made with ❤️ by <a href="https://github.com/bananu7/livetrak-web">@bananu7</a></span>
                <span className="version">v{__APP_VERSION__}</span>
            </div>
        );
    }

    return (<Player key={route.id} me={me} audioSystem={audioSystem} sessionId={route.id} startAt={route.at} />);
}

export default App;
