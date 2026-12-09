import { useState, useEffect, useCallback } from 'react'
import './App.css'

import { Me, getMe, signOut } from './api'
import { Login } from './components/Login.tsx'
import { SessionList } from './components/SessionList.tsx'
import { Player } from './components/Player.tsx'
import { AudioSystem } from './audio'

// TODO sound was created twice in debug mode, prolly need to clean up?
let audioSystem : AudioSystem|null = null;

// The open session lives in the URL hash (#/session/12), so reloading or
// sharing a link keeps it and the browser's back button returns to the list.
function sessionFromHash(): number | null {
    const m = /^#\/session\/(\d+)$/.exec(window.location.hash);
    return m ? Number(m[1]) : null;
}

function App() {
    // undefined while asking the backend, null when signed out
    const [me, setMe] = useState<Me|null|undefined>(undefined);
    const [error, setError] = useState<string|null>(null);
    const [sessionId, setSessionId] = useState<number|null>(sessionFromHash);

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
        const onHash = () => setSessionId(sessionFromHash());
        window.addEventListener('hashchange', onHash);
        return () => window.removeEventListener('hashchange', onHash);
    }, []);

    const pickSession = (id: number) => {
        window.location.hash = `#/session/${id}`;
    };

    const logOut = async () => {
        try {
            await signOut();
        } finally {
            setMe(null);
        }
    };

    useEffect(() => {
        if (!sessionId)
            document.title = 'livetrak-web';
    }, [sessionId]);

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

    if (sessionId === null) {
        return (
            <div>
                <h1>livetrak-web</h1>
                <p className="account">
                    Signed in as <strong>{me.name}</strong> · <button className="link" onClick={logOut}>Sign out</button>
                </p>
                <h2>Pick a session:</h2>
                <SessionList pickSession={pickSession} />
                <span>Made with ❤️ by <a href="https://github.com/bananu7/livetrak-web">@bananu7</a></span>
                <span className="version">v{__APP_VERSION__}</span>
            </div>
        );
    }

    return (<Player key={sessionId} me={me} audioSystem={audioSystem} sessionId={sessionId} />);
}

export default App;
