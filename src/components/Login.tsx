import { FormEvent, useState } from 'react'
import { signIn } from '../api'
import './Login.css'

export type LoginProps = {
    onSignedIn: () => void,
}

export function Login(props: LoginProps) {
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState<string|null>(null);
    const [busy, setBusy] = useState(false);

    const submit = async (e: FormEvent) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
            await signIn(username.trim(), password);
            props.onSignedIn();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            setBusy(false);
        }
    };

    return (
        <form className="login" onSubmit={submit}>
            <h1>livetrak-web</h1>
            <label>
                Username
                <input type="text" name="username" autoComplete="username" autoCapitalize="none"
                    autoFocus required value={username} onChange={e => setUsername(e.target.value)} />
            </label>
            <label>
                Password
                <input type="password" name="password" autoComplete="current-password"
                    required value={password} onChange={e => setPassword(e.target.value)} />
            </label>
            {error && <p className="error" role="alert">{error}</p>}
            <button type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        </form>
    );
}
