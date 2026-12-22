export interface StoredObject {
	/** Full path inside the store, starting with `/` for a path store and without one for a key store. */
	key: string;
	name: string;
	size: number;
	modified: string;
	dir: boolean;
}

/**
 * What the rest of the API needs from a store. Two things implement it: an
 * OpenList-Worker instance (a bucket over 78 cloud drives and object stores)
 * and EdgeOne Blob. Nothing else in the port talks to a driver directly.
 */
export interface Storage {
	readonly kind: "openlist" | "blob";
	readonly root: string;
	list(prefix: string): Promise<StoredObject[]>;
	stat(key: string): Promise<StoredObject | null>;
	put(key: string, body: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer): Promise<void>;
	get(key: string, range?: string | null): Promise<Response>;
	del(key: string): Promise<void>;
	move(from: string, to: string): Promise<void>;
	mkdir(key: string): Promise<void>;
}

export class StorageError extends Error {
	constructor(
		message: string,
		readonly status = 502,
	) {
		super(message);
		this.name = "StorageError";
	}
}

/** A key the store accepts: no `..`, no empty segments, one leading slash at most. */
export function cleanKey(key: string): string {
	const parts = key.split("/").filter((part) => part !== "" && part !== ".");
	if (parts.some((part) => part === "..")) throw new StorageError("that path is not allowed", 400);
	return parts.join("/");
}

/** Root joined with a key: `/holyarrs` + `artwork/x.jpg` → `/holyarrs/artwork/x.jpg`. */
export function underRoot(root: string, key: string): string {
	const base = cleanKey(root);
	const rest = cleanKey(key);
	if (!base) return `/${rest}`;
	return rest ? `/${base}/${rest}` : `/${base}`;
}

/** `/holyarrs/a/b.jpg` back to `a/b.jpg`, so keys look the same on every driver. */
export function withoutRoot(root: string, full: string): string {
	const base = cleanKey(root);
	const all = cleanKey(full);
	if (!base) return all;
	return all === base ? "" : all.slice(base.length + 1);
}
