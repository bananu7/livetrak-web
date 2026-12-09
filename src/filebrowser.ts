const FILEBROWSER_URL_ROOT = 'https://filebrowser.nova.banachewicz.pl/';

// Function to get the access token from the FileBrowser server
export async function getToken(): Promise<string> {
    console.log('Requesting access token...');

    try {
        const url = `${FILEBROWSER_URL_ROOT}api/login`;
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-type': 'application/json; charset=UTF-8',
            },
            body: JSON.stringify({
                username: 'baitreader',
                password: 'baitreader',
                recaptcha: ""
            })
        });
        return await response.text();
    } catch (error) {
        console.error('Error while requesting access token:', error);
        throw error;
    }
}

export function makeUrl(folder: string, name: string, token: string) {
    const path = `${FILEBROWSER_URL_ROOT}api/raw/${folder}/`;
    const auth = `auth=${token}`;
    const inline = 'inline=true';

    return `${path}${name}?${auth}&${inline}`;
}

export type File = {
    path: string,
    name: string,
    size: number,
    extension: string,
    modified: string, // UTC timestamp
    mode: number,
    isDir: boolean,
    isSymlink: boolean,
    type: string,
}

export async function getDirectoryContents(token: string): Promise<File[]> {
    try {
        const url = `${FILEBROWSER_URL_ROOT}api/resources/?auth=${token}`;
        const response = await fetch(url, {
            method: 'GET',
            headers: {
                'Content-type': 'application/json; charset=UTF-8',
            }
        });
        const json = await response.json();
        return json.items;
    } catch (error) {
        console.error('Error in getDirectoryContents:', error);
        throw error;
    }
}

// Link to a folder in the filebrowser web UI, e.g. for uploading files by hand.
export function folderWebUrl(folder: string): string {
    return `${FILEBROWSER_URL_ROOT}files/${folder}/`;
}

// Lists the contents of a folder (one level). Returns null if the folder doesn't exist.
export async function getFolderContents(token: string, folder: string): Promise<File[] | null> {
    const url = `${FILEBROWSER_URL_ROOT}api/resources/${folder}/?auth=${token}`;
    const response = await fetch(url, { method: 'GET' });
    if (response.status === 404)
        return null;
    if (!response.ok)
        throw new Error(`Listing ${folder} failed: ${response.status}`);
    const json = await response.json();
    return json.items ?? [];
}

export async function getFile(token: string, path: string, name: string): Promise<any|null> {
    try {
        const url = `${FILEBROWSER_URL_ROOT}api/raw/${path}/${name}?auth=${token}`;
        const response = await fetch(url, {
            method: 'GET',
        });

        if (response.status !== 200) {
            return null;
        }

        return response;
    } catch (error) {
        console.error('Error in getFile:', error);
        throw error;
    }
}


export async function getJsonFile(token: string, path: string, name: string): Promise<any|null> {
    try {
        const response = await getFile(token, path, name);
        if (!response)
            return null;
        const json = await response.json();
        return json;
    } catch (error) {
        console.error('Error in getFile:', error);
        throw error;
    }
}
