import { StorageError, cleanKey, type Storage, type StoredObject } from "./types";

/** The part of an EdgeOne Blob store this port uses. The real one comes from `@edgeone/pages-blob`. */
export interface BlobStore {
	set(key: string, value: string | ArrayBuffer | Blob | ReadableStream): Promise<void>;
	get(key: string, options?: { type?: "text" | "json" | "arrayBuffer" | "blob" | "stream"; consistency?: "eventual" | "strong" }): Promise<unknown>;
	delete(key: string): Promise<void>;
	list(options?: { prefix?: string; directories?: boolean; paginate?: boolean; cursor?: string }): Promise<{ blobs?: Array<{ key: string; etag?: string }>; directories?: string[]; cursor?: string }>;
	/** Optional: the SDK answers sizes without the bytes. */
	getWithHeaders?(key: string, options?: { consistency?: "eventual" | "strong" }): Promise<{ body: unknown; headers: Record<string, string> } | null>;
}

/** Whatever the SDK answered, as bytes. */
async function toBytes(value: unknown): Promise<Uint8Array | null> {
	if (value === null || value === undefined) return null;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	if (typeof value === "string") return new TextEncoder().encode(value);
	const maybeBlob = value as { arrayBuffer?: () => Promise<ArrayBuffer> };
	if (typeof maybeBlob.arrayBuffer === "function") return new Uint8Array(await maybeBlob.arrayBuffer());
	return null;
}

/** The SDK writes `ArrayBuffer`, `Blob`, `string` or a stream; a view is sent as its own bytes. */
function toInput(value: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer): string | ArrayBuffer | Blob | ReadableStream {
	if (ArrayBuffer.isView(value)) {
		const view = value as Uint8Array;
		const copy = new Uint8Array(view.byteLength);
		copy.set(view);
		return copy.buffer;
	}
	return value;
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

	/** A full store key back to a HolyArrs key. */
	private strip(key: string): string {
		if (!this.root) return key;
		if (key === this.root) return "";
		return key.startsWith(`${this.root}/`) ? key.slice(this.root.length + 1) : key;
	}

	async list(prefix: string): Promise<StoredObject[]> {
		const at = this.key(prefix);
		const under = at ? `${at}/` : "";
		// `directories` makes the SDK group by the next slash, which is the same
		// shape OpenList answers with: one level, folders marked as folders.
		const answer = await this.store.list({ prefix: under, directories: true, paginate: true });
		// Keep only this level: a deeper key belongs to the folder the SDK already
		// reported for it. The test is on the store key, before the root is cut off.
		const files = (answer.blobs ?? [])
			.filter((blob) => !blob.key.slice(under.length).includes("/"))
			.map((blob) => this.strip(blob.key))
			.map((key) => ({ key, name: key.split("/").pop() ?? "", size: 0, modified: "", dir: false }));
		const folders = (answer.directories ?? [])
			.map((dir) => this.strip(dir.replace(/\/+$/, "")))
			.filter((key) => key !== "")
			.map((key) => ({ key, name: key.split("/").pop() ?? "", size: 0, modified: "", dir: true }));
		return [...folders, ...files];
	}

	async stat(key: string): Promise<StoredObject | null> {
		const clean = cleanKey(key);
		// A size from the headers costs nothing; only a store without them reads the
		// object, and then it reads a stream rather than a whole film in memory.
		if (this.store.getWithHeaders) {
			const head = await this.store.getWithHeaders(this.key(key));
			if (!head) return null;
			const length = Number(head.headers["content-length"] ?? "");
			return { key: clean, name: clean.split("/").pop() ?? "", size: Number.isFinite(length) ? length : 0, modified: String(head.headers["last-modified"] ?? ""), dir: false };
		}
		const stream = (await this.store.get(this.key(key), { type: "stream" })) as ReadableStream<Uint8Array> | null;
		if (!stream) return null;
		let size = 0;
		const reader = stream.getReader();
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			size += chunk.value?.byteLength ?? 0;
		}
		return { key: clean, name: clean.split("/").pop() ?? "", size, modified: "", dir: false };
	}

	async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer): Promise<void> {
		await this.store.set(this.key(key), toInput(body));
	}

	async get(key: string, range?: string | null): Promise<Response> {
		if (range) {
			// A range needs the object in hand; a plain read is streamed through.
			const bytes = await toBytes(await this.store.get(this.key(key), { type: "arrayBuffer" }));
			if (!bytes) throw new StorageError("not in the blob store", 404);
			return sliceRange(bytes, range);
		}
		const stream = (await this.store.get(this.key(key), { type: "stream" })) as ReadableStream<Uint8Array> | null;
		if (!stream) throw new StorageError("not in the blob store", 404);
		return new Response(stream as unknown as BodyInit, { headers: { "accept-ranges": "bytes" } });
	}

	async del(key: string): Promise<void> {
		await this.store.delete(this.key(key));
	}

	async move(from: string, to: string): Promise<void> {
		// Copied as a stream: a library film is not read into memory to be renamed.
		const stream = (await this.store.get(this.key(from), { type: "stream" })) as ReadableStream<Uint8Array> | null;
		if (!stream) throw new StorageError("not in the blob store", 404);
		await this.store.set(this.key(to), stream);
		await this.store.delete(this.key(from));
	}

	async mkdir(): Promise<void> {
		// Blob has no folders; a key's prefix is made by writing a key under it.
	}
}

/**
 * `bytes=0-1023` (a range), `bytes=-500` (the last 500) and `bytes=100-` (the
 * rest) over the object, so a player can seek a poster or a pack.
 */
function sliceRange(body: Uint8Array, header: string): Response {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) throw new StorageError("that range is not one this store serves", 416);
	const total = body.byteLength;
	const [, from, to] = match;
	if (!from && !to) throw new StorageError("that range is not one this store serves", 416);
	let start: number;
	let end: number;
	if (!from) {
		// A suffix range: the last N bytes, which is how a player reads an MP4 index.
		const last = Number(to);
		if (!Number.isFinite(last) || last <= 0) throw new StorageError("that range is outside the object", 416);
		start = Math.max(0, total - last);
		end = total - 1;
	} else {
		start = Number(from);
		end = to ? Math.min(Number(to), total - 1) : total - 1;
	}
	if (Number.isNaN(start) || start >= total || start > end) throw new StorageError("that range is outside the object", 416);
	const part = body.subarray(start, end + 1);
	return new Response(part as unknown as BodyInit, {
		status: 206,
		headers: { "content-length": String(part.byteLength), "content-range": `bytes ${start}-${end}/${total}`, "accept-ranges": "bytes" },
	});
}
