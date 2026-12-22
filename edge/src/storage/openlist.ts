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

/**
 * Storage over an OpenList-Worker instance. It speaks the OpenList HTTP API
 * (`/api/fs/*`), which is the same on the Worker and the Go build, so the port
 * works with either and with the 78 drivers behind them.
 */
export class OpenListStorage implements Storage {
	readonly kind = "openlist" as const;
	readonly root: string;
	private token: string | null;
	private tokenFrom: number;
	private readonly doFetch: typeof fetch;

	constructor(private readonly options: OpenListOptions) {
		this.root = cleanKey(options.root ?? "holyarrs");
		this.token = options.token ?? null;
		this.tokenFrom = 0;
		this.doFetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
	}

	/** Signs in when no token was given, and once more when the old one expires. */
	private async auth(force = false): Promise<string> {
		if (this.token && !force && Date.now() - this.tokenFrom < 20 * 60 * 60 * 1000) return this.token;
		if (this.options.token) {
			this.token = this.options.token;
			this.tokenFrom = Date.now();
			return this.token;
		}
		const { username, password } = this.options;
		if (!username || !password) throw new StorageError("OPENLIST_USERNAME and OPENLIST_PASSWORD, or OPENLIST_TOKEN, must be set", 500);
		const reply = await this.send<{ token?: string }>("POST", "/api/auth/login", { username, password });
		const token = reply.data?.token;
		if (!token) throw new StorageError("OpenList refused the sign-in", 502);
		this.token = token;
		this.tokenFrom = Date.now();
		return token;
	}

	private async send<T>(method: string, path: string, body?: unknown, retried = false): Promise<OpenListReply<T>> {
		const auth = await this.auth();
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (auth) headers["authorization"] = auth;
		const response = await this.doFetch(new URL(path, this.options.url).toString(), {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		if (!response.ok) throw new StorageError(`OpenList answered ${response.status}`, 502);
		const reply = (await response.json().catch(() => ({}))) as OpenListReply<T>;
		if (reply.code !== 200) {
			// An expired token is the one failure worth retrying once.
			if (reply.code === 401 && !retried) {
				await this.auth(true);
				return this.send<T>(method, path, body, true);
			}
			throw new StorageError(reply.message || "OpenList refused the call", reply.code === 401 ? 401 : 502);
		}
		return reply;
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
		const token = await this.auth();
		const response = await this.doFetch(new URL("/api/fs/put", this.options.url).toString(), {
			method: "PUT",
			headers: { "file-path": encodeURIComponent(path), "content-type": "application/octet-stream", authorization: token },
			body: body as BodyInit,
			// A stream body cannot be replayed, so the platform must not buffer it.
			duplex: "half",
		} as RequestInit & { duplex: string });
		const reply = (await response.json().catch(() => ({}))) as OpenListReply<null>;
		if (!response.ok || reply.code !== 200) throw new StorageError(reply.message || `OpenList answered ${response.status}`, 502);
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
