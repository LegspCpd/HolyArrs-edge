import { StorageError, cleanKey, underRoot, withoutRoot, type Storage, type StoredObject } from "./types";

export interface OpenListOptions {
	/** Base address of the OpenList-Worker deployment, such as `https://openlist.example.com`. */
	url: string;
	/** A token made in OpenList, when the owner has one. */
	token?: string;
	/** Otherwise the port signs in with an account and keeps the token while it lives. */
	username?: string;
	password?: string;
	/** Folder inside the drive that belongs to HolyArrs. */
	root?: string;
	fetchImpl?: typeof fetch;
}

interface OpenListReply<T> {
	code?: number;
	message?: string;
	data?: T;
}

interface OpenListEntry {
	name?: string;
	size?: number;
	is_dir?: boolean;
	modified?: string;
}

interface OpenListFile {
	name?: string;
	size?: number;
	is_dir?: boolean;
	modified?: string;
	raw_url?: string;
}

const TOKEN_LIFE = 20 * 60 * 60 * 1000;

/**
 * Storage over an OpenList-Worker instance. It speaks the OpenList HTTP API
 * (`/api/fs/*`), which is the same on the Worker and the Go build, so the port
 * works with either and with the 78 drivers behind them.
 */
export class OpenListStorage implements Storage {
	readonly kind = "openlist" as const;
	readonly root: string;
	private token: string | null;
	private tokenAt = 0;
	private readonly doFetch: typeof fetch;

	constructor(private readonly options: OpenListOptions) {
		this.root = cleanKey(options.root ?? "holyarrs");
		this.token = options.token ?? null;
		this.doFetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
	}

	/** One HTTP call with a token that is passed in, so signing in never signs in again. */
	private async raw<T>(method: string, path: string, body: unknown, token: string | null): Promise<OpenListReply<T>> {
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (token) headers["authorization"] = token;
		const response = await this.doFetch(new URL(path, this.options.url).toString(), {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const reply = (await response.json().catch(() => ({}))) as OpenListReply<T>;
		if (!response.ok && reply.code === undefined) throw new StorageError(`OpenList answered ${response.status}`, 502);
		return reply;
	}

	/** Signs in when no token was given, and once more when the old one expires. */
	private async auth(force = false): Promise<string> {
		if (this.token && !force && Date.now() - this.tokenAt < TOKEN_LIFE) return this.token;
		if (this.options.token) {
			this.token = this.options.token;
			this.tokenAt = Date.now();
			return this.token;
		}
		const { username, password } = this.options;
		if (!username || !password) throw new StorageError("OPENLIST_USERNAME and OPENLIST_PASSWORD, or OPENLIST_TOKEN, must be set", 500);
		const reply = await this.raw<{ token?: string }>("POST", "/api/auth/login", { username, password }, null);
		const token = reply.data?.token;
		if (reply.code !== 200 || !token) throw new StorageError(reply.message || "OpenList refused the sign-in", 502);
		this.token = token;
		this.tokenAt = Date.now();
		return token;
	}

	private async send<T>(method: string, path: string, body?: unknown): Promise<OpenListReply<T>> {
		const token = await this.auth();
		const reply = await this.raw<T>(method, path, body, token);
		if (reply.code === 200) return reply;
		// An expired token is the one failure worth retrying once.
		if (reply.code === 401) {
			const fresh = await this.auth(true);
			const again = await this.raw<T>(method, path, body, fresh);
			if (again.code === 200) return again;
			throw new StorageError(again.message || "OpenList refused the call", 401);
		}
		throw new StorageError(reply.message || "OpenList refused the call", 502);
	}

	async list(prefix: string): Promise<StoredObject[]> {
		const path = underRoot(this.root, prefix);
		const reply = await this.send<{ content?: OpenListEntry[] }>("POST", "/api/fs/list", { path, page: 1, per_page: 0 });
		return (reply.data?.content ?? []).map((entry) => ({
			key: withoutRoot(this.root, `${path}/${entry.name ?? ""}`),
			name: entry.name ?? "",
			size: entry.size ?? 0,
			modified: entry.modified ?? "",
			dir: Boolean(entry.is_dir),
		}));
	}

	async stat(key: string): Promise<StoredObject | null> {
		const path = underRoot(this.root, key);
		try {
			const reply = await this.send<OpenListFile>("POST", "/api/fs/get", { path });
			const file = reply.data;
			if (!file) return null;
			return { key: cleanKey(key), name: file.name ?? cleanKey(key).split("/").pop() ?? "", size: file.size ?? 0, modified: file.modified ?? "", dir: Boolean(file.is_dir) };
		} catch (err) {
			if (err instanceof StorageError && err.status === 502) return null;
			throw err;
		}
	}

	async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer): Promise<void> {
		const path = underRoot(this.root, key);
		const write = async (token: string): Promise<OpenListReply<null>> => {
			const response = await this.doFetch(new URL("/api/fs/put", this.options.url).toString(), {
				method: "PUT",
				headers: { "file-path": encodeURIComponent(path), "content-type": "application/octet-stream", authorization: token },
				body: body as BodyInit,
				duplex: "half",
			} as RequestInit & { duplex: string });
			return (await response.json().catch(() => ({}))) as OpenListReply<null>;
		};
		let reply = await write(await this.auth());
		if (reply.code === 401) {
			// The token OpenList knows is gone. Signing in again helps the next
			// attempt; a stream is spent by the first one, so ask for the bytes once
			// more rather than failing silently, and never leave a stale token behind.
			await this.auth(true);
			if (typeof (body as ReadableStream<Uint8Array>).getReader !== "function") reply = await write(this.token ?? (await this.auth()));
			else throw new StorageError("the store signed in again; send the file once more", 409);
		}
		if (reply.code !== 200) throw new StorageError(reply.message || "OpenList refused the upload", reply.code === 401 ? 409 : 502);
	}

	async get(key: string, range?: string | null): Promise<Response> {
		const path = underRoot(this.root, key);
		const reply = await this.send<OpenListFile>("POST", "/api/fs/get", { path });
		const rawUrl = reply.data?.raw_url;
		if (!rawUrl) throw new StorageError("OpenList gave no download link; is the drive loaded?", 502);
		const headers: Record<string, string> = {};
		if (range) headers["range"] = range;
		const response = await this.doFetch(rawUrl, { headers });
		if (!response.ok && response.status !== 206) throw new StorageError(`the drive answered ${response.status}`, 502);
		return response;
	}

	async del(key: string): Promise<void> {
		const clean = cleanKey(key);
		const at = clean.lastIndexOf("/");
		await this.send("POST", "/api/fs/remove", { dir: underRoot(this.root, at < 0 ? "" : clean.slice(0, at)), names: [clean.slice(at + 1)] });
	}

	async move(from: string, to: string): Promise<void> {
		const src = cleanKey(from);
		const dst = cleanKey(to);
		const srcName = src.slice(src.lastIndexOf("/") + 1);
		const dstName = dst.slice(dst.lastIndexOf("/") + 1);
		const srcDir = src.slice(0, src.lastIndexOf("/") + 1).replace(/\/$/, "");
		const dstDir = dst.slice(0, dst.lastIndexOf("/") + 1).replace(/\/$/, "");
		if (srcDir !== dstDir) {
			await this.send("POST", "/api/fs/move", { src_dir: underRoot(this.root, srcDir), dst_dir: underRoot(this.root, dstDir), names: [srcName] });
		}
		if (srcName !== dstName) {
			await this.send("POST", "/api/fs/rename", { path: underRoot(this.root, dstDir ? `${dstDir}/${srcName}` : srcName), name: dstName });
		}
	}

	async mkdir(key: string): Promise<void> {
		await this.send("POST", "/api/fs/mkdir", { path: underRoot(this.root, key) });
	}
}
