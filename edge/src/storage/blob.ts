import { StorageError, cleanKey, type Storage, type StoredObject } from "./types";

/** The part of an EdgeOne Blob store this port uses. The real one comes from `@edgeone/pages-blob`. */
export interface BlobStore {
	set(key: string, value: string | ArrayBuffer | Uint8Array | ReadableStream): Promise<void>;
	get(key: string, options?: { type?: "text" | "json" | "arrayBuffer" | "blob" | "stream"; consistency?: "eventual" | "strong" }): Promise<unknown>;
	delete(key: string): Promise<void>;
	list(options?: { prefix?: string; directories?: boolean; paginate?: boolean; cursor?: string }): Promise<{ blobs?: Array<{ key: string; etag?: string }>; directories?: string[]; cursor?: string }>;
}

/**
 * Storage over an EdgeOne Blob namespace. Keys are flat, so a "folder" is only
 * the prefix in front of the last slash; there is no move, which this class
 * does as copy-then-delete.
 */
export class BlobStorage implements Storage {
	readonly kind = "blob" as const;
	readonly root: string;

	constructor(
		private readonly store: BlobStore,
		root = "holyarrs",
	) {
		this.root = cleanKey(root);
	}

	private key(key: string): string {
		const clean = cleanKey(key);
		return this.root ? `${this.root}/${clean}` : clean;
	}

	async list(prefix: string): Promise<StoredObject[]> {
		const at = this.key(prefix);
		const answer = await this.store.list({ prefix: at ? `${at}/` : "", paginate: true });
		return (answer.blobs ?? []).map((blob) => ({
			key: this.root ? blob.key.slice(this.root.length + 1) : blob.key,
			name: blob.key.split("/").pop() ?? "",
			size: 0,
			modified: "",
			dir: false,
		}));
	}

	async stat(key: string): Promise<StoredObject | null> {
		try {
			const head = await this.store.get(this.key(key), { type: "arrayBuffer" });
			if (head === null || head === undefined) return null;
			const size = head instanceof ArrayBuffer ? head.byteLength : typeof head === "string" ? head.length : 0;
			return { key: cleanKey(key), name: cleanKey(key).split("/").pop() ?? "", size, modified: "", dir: false };
		} catch {
			return null;
		}
	}

	async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer): Promise<void> {
		await this.store.set(this.key(key), body as Parameters<BlobStore["set"]>[1]);
	}

	async get(key: string, range?: string | null): Promise<Response> {
		const answer = (await this.store.get(this.key(key), { type: "arrayBuffer" })) as ArrayBuffer | null;
		if (!answer) throw new StorageError("not in the blob store", 404);
		const bytes = answer instanceof ArrayBuffer ? answer : new TextEncoder().encode(String(answer)).buffer;
		if (range) return sliceRange(bytes, range);
		return new Response(bytes, { headers: { "content-length": String(bytes.byteLength) } });
	}

	async del(key: string): Promise<void> {
		await this.store.delete(this.key(key));
	}

	async move(from: string, to: string): Promise<void> {
		const body = (await this.store.get(this.key(from), { type: "arrayBuffer" })) as ArrayBuffer | null;
		if (!body) throw new StorageError("not in the blob store", 404);
		await this.store.set(this.key(to), body);
		await this.store.delete(this.key(from));
	}

	async mkdir(): Promise<void> {
		// Blob has no folders; a key's prefix is made by writing a key under it.
	}
}

/** `bytes=0-1023` over a buffer, so a player can seek a poster or a pack. */
function sliceRange(body: ArrayBuffer, header: string): Response {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) throw new StorageError("that range is not one this store serves", 416);
	const total = body.byteLength;
	const start = match[1] ? Number(match[1]) : 0;
	const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
	if (Number.isNaN(start) || start >= total || start > end) throw new StorageError("that range is outside the object", 416);
	const part = body.slice(start, end + 1);
	return new Response(part, {
		status: 206,
		headers: { "content-length": String(part.byteLength), "content-range": `bytes ${start}-${end}/${total}`, "accept-ranges": "bytes" },
	});
}
