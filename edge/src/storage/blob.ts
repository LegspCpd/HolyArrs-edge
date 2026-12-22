import { StorageError, cleanKey, type Storage, type StoredObject } from "./types";

/** The part of an EdgeOne Blob store this port uses. The real one comes from `@edgeone/pages-blob`. */
export interface BlobStore {
	set(key: string, value: string | ArrayBuffer | Uint8Array | ReadableStream): Promise<void>;
	get(key: string, options?: { type?: "text" | "json" | "arrayBuffer" | "blob" | "stream"; consistency?: "eventual" | "strong" }): Promise<unknown>;
	delete(key: string): Promise<void>;
	list(options?: { prefix?: string; directories?: boolean; paginate?: boolean; cursor?: string }): Promise<{ blobs?: Array<{ key: string; etag?: string }>; directories?: string[]; cursor?: string }>;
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
		const bytes = await toBytes(await this.store.get(this.key(key), { type: "arrayBuffer" }));
		if (!bytes) return null;
		const clean = cleanKey(key);
		return { key: clean, name: clean.split("/").pop() ?? "", size: bytes.byteLength, modified: "", dir: false };
	}

	async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer): Promise<void> {
		await this.store.set(this.key(key), body as Parameters<BlobStore["set"]>[1]);
	}

	async get(key: string, range?: string | null): Promise<Response> {
		const bytes = await toBytes(await this.store.get(this.key(key), { type: "arrayBuffer" }));
		if (!bytes) throw new StorageError("not in the blob store", 404);
		if (range) return sliceRange(bytes, range);
		return new Response(bytes as unknown as BodyInit, { headers: { "content-length": String(bytes.byteLength), "accept-ranges": "bytes" } });
	}

	async del(key: string): Promise<void> {
		await this.store.delete(this.key(key));
	}

	async move(from: string, to: string): Promise<void> {
		const bytes = await toBytes(await this.store.get(this.key(from), { type: "arrayBuffer" }));
		if (!bytes) throw new StorageError("not in the blob store", 404);
		await this.store.set(this.key(to), bytes as unknown as Parameters<BlobStore["set"]>[1]);
		await this.store.delete(this.key(from));
	}

	async mkdir(): Promise<void> {
		// Blob has no folders; a key's prefix is made by writing a key under it.
	}
}

/** `bytes=0-1023` over the object, so a player can seek a poster or a pack. */
function sliceRange(body: Uint8Array, header: string): Response {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) throw new StorageError("that range is not one this store serves", 416);
	const total = body.byteLength;
	const start = match[1] ? Number(match[1]) : 0;
	const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
	if (Number.isNaN(start) || start >= total || start > end) throw new StorageError("that range is outside the object", 416);
	const part = body.subarray(start, end + 1);
	return new Response(part as unknown as BodyInit, {
		status: 206,
		headers: { "content-length": String(part.byteLength), "content-range": `bytes ${start}-${end}/${total}`, "accept-ranges": "bytes" },
	});
}
