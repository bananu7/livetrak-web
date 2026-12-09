// Minimal filebrowser (https://github.com/filebrowser/filebrowser, v2) client.
//
// Uploads never overwrite: POST /api/resources/<path> without ?override=true
// answers 409 if the file exists, which only needs the user's "create"
// permission. The worker's account should have create + download only.

export type Entry = {
    name: string,
    isDir: boolean,
    size: number,
    modified: string, // ISO timestamp
};

export type UploadResult = 'created' | 'exists';

type Fetch = typeof fetch;

function encodePath(path: string): string {
    return path.split('/').map(encodeURIComponent).join('/');
}

export class FilebrowserClient {
    private token: string | null = null;
    private readonly root: string;

    constructor(
        root: string,
        private readonly username: string,
        private readonly password: string,
        private readonly fetchImpl: Fetch = fetch,
    ) {
        this.root = root.endsWith('/') ? root : `${root}/`;
    }

    private async login(): Promise<string> {
        const res = await this.fetchImpl(`${this.root}api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: this.username, password: this.password, recaptcha: '' }),
        });
        if (!res.ok)
            throw new Error(`filebrowser login failed: ${res.status}`);
        this.token = await res.text();
        return this.token;
    }

    // Tokens expire (2h by default); log in again once on 401.
    private async request(path: string, init: RequestInit = {}): Promise<Response> {
        const token = this.token ?? await this.login();
        const call = (t: string) => this.fetchImpl(`${this.root}${path}`, {
            ...init,
            headers: { ...(init.headers as Record<string, string> | undefined), 'X-Auth': t },
        });
        const res = await call(token);
        if (res.status !== 401)
            return res;
        return call(await this.login());
    }

    async list(folder: string): Promise<Entry[]> {
        const res = await this.request(`api/resources/${encodePath(folder)}${folder ? '/' : ''}`);
        if (!res.ok)
            throw new Error(`listing "${folder}" failed: ${res.status}`);
        const json = await res.json() as { items?: Entry[] };
        return (json.items ?? []).map(i => ({ name: i.name, isDir: i.isDir, size: i.size, modified: i.modified }));
    }

    // URL ffmpeg can read (and seek with range requests); auth goes in the query.
    async rawUrl(path: string): Promise<string> {
        const token = this.token ?? await this.login();
        return `${this.root}api/raw/${encodePath(path)}?auth=${encodeURIComponent(token)}`;
    }

    async upload(path: string, bytes: Uint8Array): Promise<UploadResult> {
        const res = await this.request(`api/resources/${encodePath(path)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: bytes,
        });
        if (res.status === 409)
            return 'exists';
        if (!res.ok)
            throw new Error(`upload "${path}" failed: ${res.status}`);
        return 'created';
    }
}
