// Small helpers for the edit routes: path ids, JSON bodies and field checks.
// Every check records a message instead of throwing, so a 400 lists all problems.

import type { Context } from 'hono';

const MAX_ID = 2 ** 31 - 1; // Postgres integer

export function parseId(value: string | undefined): number | null {
    if (value === undefined || !/^\d{1,10}$/.test(value))
        return null;
    const id = Number(value);
    return id >= 1 && id <= MAX_ID ? id : null;
}

// The request body as a JSON object, or null if it isn't one.
export async function jsonObject(c: Context): Promise<Record<string, unknown> | null> {
    try {
        const body: unknown = await c.req.json();
        return typeof body === 'object' && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : null;
    } catch {
        return null;
    }
}

export class Fields {
    readonly errors: string[] = [];

    constructor(private readonly body: Record<string, unknown>, allowed: string[]) {
        for (const key of Object.keys(body))
            if (!allowed.includes(key))
                this.errors.push(`${key}: unknown field`);
    }

    has(key: string): boolean {
        return key in this.body;
    }

    string(key: string, opts: { max: number, optional?: false }): string;
    string(key: string, opts: { max: number, optional: true }): string | undefined;
    string(key: string, { max, optional }: { max: number, optional?: boolean }): string | undefined {
        const v = this.body[key];
        if (v === undefined && optional)
            return undefined;
        if (typeof v !== 'string' || v.trim() === '' || v.length > max) {
            this.errors.push(`${key}: expected a non-empty string of at most ${max} characters`);
            return '';
        }
        return v.trim();
    }

    // undefined = absent (leave unchanged); null = clear
    nullableString(key: string, max: number): string | null | undefined {
        const v = this.body[key];
        if (v === undefined || v === null)
            return v;
        if (typeof v !== 'string' || v.length > max) {
            this.errors.push(`${key}: expected a string of at most ${max} characters, or null`);
            return undefined;
        }
        return v.trim() === '' ? null : v.trim();
    }

    seconds(key: string, opts: { optional?: false }): number;
    seconds(key: string, opts: { optional: true }): number | undefined;
    seconds(key: string, { optional }: { optional?: boolean }): number | undefined {
        const v = this.body[key];
        if (v === undefined && optional)
            return undefined;
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 24 * 3600) {
            this.errors.push(`${key}: expected seconds, 0..86400`);
            return 0;
        }
        return v;
    }

    nullableSeconds(key: string): number | null | undefined {
        const v = this.body[key];
        return v === undefined || v === null ? v : this.seconds(key, {});
    }

    nullableId(key: string): number | null | undefined {
        const v = this.body[key];
        if (v === undefined || v === null)
            return v;
        const id = typeof v === 'number' && Number.isInteger(v) ? parseId(String(v)) : null;
        if (id === null)
            this.errors.push(`${key}: expected an id or null`);
        return id ?? undefined;
    }

    id(key: string): number {
        const id = this.nullableId(key);
        if (id === null || id === undefined) {
            if (id === null || !this.errors.some(e => e.startsWith(`${key}:`)))
                this.errors.push(`${key}: expected an id`);
            return 0;
        }
        return id;
    }

    boolean(key: string, opts: { optional: true }): boolean | undefined {
        const v = this.body[key];
        if (v === undefined && opts.optional)
            return undefined;
        if (typeof v !== 'boolean') {
            this.errors.push(`${key}: expected true or false`);
            return undefined;
        }
        return v;
    }

    raw(key: string): unknown {
        return this.body[key];
    }
}
