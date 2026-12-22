export type DownloaderKind = "qbit" | "transmission" | "sabnzbd" | "nzbget";

export const KINDS: DownloaderKind[] = ["qbit", "transmission", "sabnzbd", "nzbget"];

export interface DownloaderRecord {
	id: number;
	kind: DownloaderKind;
	name: string;
	url: string;
	username: string;
	password: string;
	category: string;
}

export interface QueueItem {
	id: string;
	name: string;
	size: number;
	left: number;
	progress: number;
	state: string;
	eta: string;
	category: string;
	kind: DownloaderKind;
}

export interface AddRequest {
	link: string;
	name?: string;
	category?: string;
}

export class DownloadError extends Error {
	constructor(
		message: string,
		readonly status = 502,
	) {
		super(message);
		this.name = "DownloadError";
	}
}

export interface Client {
	readonly kind: DownloaderKind;
	/** What the client calls itself and its version, for the Connect button. */
	test(): Promise<string>;
	list(): Promise<QueueItem[]>;
	add(request: AddRequest): Promise<void>;
	pause(id: string): Promise<void>;
	resume(id: string): Promise<void>;
	remove(id: string, deleteFiles: boolean): Promise<void>;
}

export interface ClientOptions {
	fetchImpl?: typeof fetch;
}

function trimUrl(url: string): string {
	return url.replace(/\/+$/, "");
}

async function bodyText(response: Response): Promise<string> {
	return (await response.text().catch(() => "")).slice(0, 400);
}

// --- qBittorrent ------------------------------------------------------------

/** qBittorrent 4.1 and newer: a cookie from `/api/v2/auth/login`, then the torrents API. */
export class QBittorrent implements Client {
	readonly kind = "qbit" as const;
	private cookie = "";
	private readonly doFetch: typeof fetch;
	private readonly base: string;

	constructor(
		private readonly options: { url: string; username?: string; password?: string; category?: string },
		client: ClientOptions = {},
	) {
		this.base = trimUrl(options.url);
		this.doFetch = client.fetchImpl ?? ((input, init) => fetch(input, init));
	}

	private async signIn(): Promise<void> {
		const form = new URLSearchParams({ username: this.options.username ?? "", password: this.options.password ?? "" });
		const response = await this.doFetch(`${this.base}/api/v2/auth/login`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: form.toString(),
		});
		const text = (await response.text()).trim();
		if (!response.ok || (text !== "Ok." && text !== "")) throw new DownloadError(text || `qBittorrent refused the sign-in (${response.status})`, 502);
		const cookie = response.headers.get("set-cookie") ?? "";
		this.cookie = cookie
			.split(",")
			.map((part) => part.split(";")[0]?.trim() ?? "")
			.filter((part) => part.startsWith("SID="))
			.join("; ");
	}

	private async call(path: string, init: RequestInit = {}): Promise<Response> {
		if (!this.cookie) await this.signIn();
		const headers = new Headers(init.headers ?? {});
		if (this.cookie) headers.set("cookie", this.cookie);
		const response = await this.doFetch(`${this.base}${path}`, { ...init, headers });
		if (response.status === 403) {
			// The cookie expired: one more sign-in, one more try.
			await this.signIn();
			const again = new Headers(init.headers ?? {});
			if (this.cookie) again.set("cookie", this.cookie);
			return this.doFetch(`${this.base}${path}`, { ...init, headers: again });
		}
		return response;
	}

	async test(): Promise<string> {
		const response = await this.call("/api/v2/app/version");
		if (!response.ok) throw new DownloadError(`qBittorrent answered ${response.status}`, 502);
		return `qBittorrent ${(await response.text()).trim()}`;
	}

	async list(): Promise<QueueItem[]> {
		const query = this.options.category ? `?category=${encodeURIComponent(this.options.category)}` : "";
		const response = await this.call(`/api/v2/torrents/info${query}`);
		if (!response.ok) throw new DownloadError(`qBittorrent answered ${response.status}`, 502);
		const rows = (await response.json().catch(() => [])) as Array<Record<string, unknown>>;
		return rows.map((row) => {
			const size = Number(row["size"] ?? 0);
			const left = Number(row["amount_left"] ?? 0);
			return {
				id: String(row["hash"] ?? ""),
				name: String(row["name"] ?? ""),
				size,
				left,
				progress: Number(row["progress"] ?? 0),
				state: String(row["state"] ?? ""),
				eta: formatEta(Number(row["eta"] ?? 0)),
				category: String(row["category"] ?? ""),
				kind: this.kind,
			};
		});
	}

	async add(request: AddRequest): Promise<void> {
		const form = new URLSearchParams({ urls: request.link, paused: "false" });
		const category = request.category ?? this.options.category ?? "";
		if (category) form.set("category", category);
		const response = await this.call("/api/v2/torrents/add", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: form.toString(),
		});
		const said = (await response.text().catch(() => "")).trim();
		// qBittorrent answers 200 with "Fails." when it does not take the link.
		if (!response.ok || /^fails\.?$/i.test(said)) throw new DownloadError(said || `qBittorrent refused the release (${response.status})`, 502);
	}

	async pause(id: string): Promise<void> {
		await this.hashCall("/api/v2/torrents/stop", id);
	}

	async resume(id: string): Promise<void> {
		await this.hashCall("/api/v2/torrents/start", id);
	}

	async remove(id: string, deleteFiles: boolean): Promise<void> {
		await this.hashCall("/api/v2/torrents/delete", id, deleteFiles ? "true" : "false");
	}

	private async hashCall(path: string, id: string, deleteFiles?: string): Promise<void> {
		const form = new URLSearchParams({ hashes: id });
		if (deleteFiles !== undefined) form.set("deleteFiles", deleteFiles);
		const response = await this.call(path, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: form.toString(),
		});
		if (!response.ok) throw new DownloadError(`qBittorrent answered ${response.status}`, 502);
	}
}

// --- Transmission -----------------------------------------------------------

/** Transmission's RPC: a session id arrives with the first 409 and is sent back on every call. */
export class Transmission implements Client {
	readonly kind = "transmission" as const;
	private sessionId = "";
	private readonly doFetch: typeof fetch;
	private readonly url: string;
	private readonly authorization: string;

	constructor(
		private readonly options: { url: string; username?: string; password?: string; category?: string },
		client: ClientOptions = {},
	) {
		this.url = `${trimUrl(options.url)}/transmission/rpc`;
		this.doFetch = client.fetchImpl ?? ((input, init) => fetch(input, init));
		this.authorization = options.username ? `Basic ${btoa(`${options.username}:${options.password ?? ""}`)}` : "";
	}

	private async rpc<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
		const call = async (): Promise<Response> => {
			const headers: Record<string, string> = { "content-type": "application/json" };
			if (this.sessionId) headers["x-transmission-session-id"] = this.sessionId;
			if (this.authorization) headers["authorization"] = this.authorization;
			return this.doFetch(this.url, { method: "POST", headers, body: JSON.stringify({ method, arguments: args }) });
		};
		let response = await call();
		if (response.status === 409) {
			this.sessionId = response.headers.get("x-transmission-session-id") ?? "";
			if (!this.sessionId) throw new DownloadError("Transmission did not send a session id", 502);
			response = await call();
		}
		if (!response.ok) throw new DownloadError(`Transmission answered ${response.status}`, 502);
		const answer = (await response.json().catch(() => ({}))) as { result?: string; arguments?: T };
		if (answer.result && answer.result !== "success") throw new DownloadError(answer.result, 502);
		return (answer.arguments ?? {}) as T;
	}

	async test(): Promise<string> {
		const session = await this.rpc<{ "version"?: string }>("session-get");
		return `Transmission ${session.version ?? ""}`.trim();
	}

	async list(): Promise<QueueItem[]> {
		const answer = await this.rpc<{ torrents?: Array<Record<string, unknown>> }>("torrent-get", {
			fields: ["id", "name", "totalSize", "leftUntilDone", "percentDone", "status", "eta", "labels", "error"],
		});
		const labels = this.options.category ?? "";
		return (answer.torrents ?? [])
			.filter((row) => {
				if (!labels) return true;
				const rowLabels = row["labels"];
				const text = Array.isArray(rowLabels) ? rowLabels.join(",") : String(rowLabels ?? "");
				return text === "" || text.includes(labels);
			})
			.map((row) => ({
				id: String(row["id"] ?? ""),
				name: String(row["name"] ?? ""),
				size: Number(row["totalSize"] ?? 0),
				left: Number(row["leftUntilDone"] ?? 0),
				progress: Number(row["percentDone"] ?? 0),
				state: statusName(Number(row["status"] ?? 0)),
				eta: formatEta(Number(row["eta"] ?? 0)),
				category: String(row["labels"] ?? ""),
				kind: this.kind,
			}));
	}

	async add(request: AddRequest): Promise<void> {
		const category = request.category ?? this.options.category ?? "";
		// Transmission 4 sends an upload's labels; an older build ignores the key and
		// the queue filter then sees no label, which is why the filter also keeps
		// torrents with no label at all when a category is set.
		await this.rpc("torrent-add", category ? { filename: request.link, labels: [category] } : { filename: request.link });
	}

	async pause(id: string): Promise<void> {
		await this.rpc("torrent-stop", { ids: [Number(id)] });
	}

	async resume(id: string): Promise<void> {
		await this.rpc("torrent-start", { ids: [Number(id)] });
	}

	async remove(id: string, deleteFiles: boolean): Promise<void> {
		await this.rpc("torrent-remove", { ids: [Number(id)], "delete-local-data": deleteFiles });
	}
}

/** Transmission's RPC status codes: 0 stopped, 1-2 checking, 3-4 downloading, 5-6 seeding. */
function statusName(status: number): string {
	if (status === 0) return "stopped";
	if (status === 1 || status === 2) return "checking";
	if (status === 3 || status === 4) return "downloading";
	if (status === 5 || status === 6) return "seeding";
	return "unknown";
}

// --- SABnzbd ----------------------------------------------------------------

export class Sabnzbd implements Client {
	readonly kind = "sabnzbd" as const;
	private readonly doFetch: typeof fetch;
	private readonly base: string;

	constructor(
		private readonly options: { url: string; password?: string; category?: string },
		client: ClientOptions = {},
	) {
		this.base = `${trimUrl(options.url)}/api`;
		this.doFetch = client.fetchImpl ?? ((input, init) => fetch(input, init));
	}

	private async call<T>(mode: string, extra: Record<string, string> = {}): Promise<T> {
		const query = new URLSearchParams({ mode, output: "json", ...extra });
		if (this.options.password) query.set("apikey", this.options.password);
		const response = await this.doFetch(`${this.base}?${query.toString()}`);
		if (!response.ok) throw new DownloadError(`SABnzbd answered ${response.status}`, 502);
		const answer = (await response.json().catch(() => ({}))) as T & { status?: boolean; error?: string };
		if (answer.status === false) throw new DownloadError(answer.error || "SABnzbd refused the call", 502);
		return answer;
	}

	async test(): Promise<string> {
		const version = await this.call<{ version?: string }>("version");
		return `SABnzbd ${version.version ?? ""}`.trim();
	}

	async list(): Promise<QueueItem[]> {
		const answer = await this.call<{ queue?: { slots?: Array<Record<string, unknown>> } }>("queue");
		return (answer.queue?.slots ?? []).map((row) => {
			const size = Number(row["mb"] ?? 0) * 1024 * 1024;
			const left = Number(row["mbleft"] ?? 0) * 1024 * 1024;
			return {
				id: String(row["nzo_id"] ?? ""),
				name: String(row["filename"] ?? ""),
				size,
				left,
				progress: Number(row["percentage"] ?? 0) / 100,
				state: String(row["status"] ?? ""),
				eta: String(row["timeleft"] ?? ""),
				category: String(row["cat"] ?? ""),
				kind: this.kind,
			};
		});
	}

	async add(request: AddRequest): Promise<void> {
		const extra: Record<string, string> = { name: request.link };
		const category = request.category ?? this.options.category ?? "";
		if (category) extra["cat"] = category;
		if (request.name) extra["nzbname"] = request.name;
		const answer = await this.call<{ nzo_ids?: string[] }>("addurl", extra);
		// SABnzbd answers ok with an empty list when it queued nothing.
		if (!answer.nzo_ids || answer.nzo_ids.length === 0) throw new DownloadError("SABnzbd queued nothing", 502);
	}

	async pause(id: string): Promise<void> {
		await this.call("queue", { name: "pause", value: id });
	}

	async resume(id: string): Promise<void> {
		await this.call("queue", { name: "resume", value: id });
	}

	async remove(id: string, deleteFiles: boolean): Promise<void> {
		await this.call("queue", { name: "delete", value: id, del_files: deleteFiles ? "1" : "0" });
	}
}

// --- NZBGet -----------------------------------------------------------------

export class Nzbget implements Client {
	readonly kind = "nzbget" as const;
	private readonly doFetch: typeof fetch;
	private readonly url: string;
	private readonly authorization: string;
	private nextId = 1;

	constructor(
		private readonly options: { url: string; username?: string; password?: string; category?: string },
		client: ClientOptions = {},
	) {
		this.url = `${trimUrl(options.url)}/jsonrpc`;
		this.doFetch = client.fetchImpl ?? ((input, init) => fetch(input, init));
		this.authorization = options.username ? `Basic ${btoa(`${options.username}:${options.password ?? ""}`)}` : "";
	}

	private async rpc<T>(method: string, params: unknown[] = []): Promise<T> {
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (this.authorization) headers["authorization"] = this.authorization;
		const response = await this.doFetch(this.url, {
			method: "POST",
			headers,
			body: JSON.stringify({ version: "1.1", method, params, id: this.nextId++ }),
		});
		if (!response.ok) throw new DownloadError(`NZBGet answered ${response.status}`, 502);
		const answer = (await response.json().catch(() => ({}))) as { result?: T; error?: { message?: string } | null };
		if (answer.error) throw new DownloadError(answer.error.message || "NZBGet refused the call", 502);
		return answer.result as T;
	}

	async test(): Promise<string> {
		const version = await this.rpc<string>("version");
		return `NZBGet ${version ?? ""}`.trim();
	}

	async list(): Promise<QueueItem[]> {
		const rows = (await this.rpc<Array<Record<string, unknown>>>("listgroups", [0])) ?? [];
		return rows.map((row) => {
			const size = Number(row["FileSizeMB"] ?? 0) * 1024 * 1024;
			const left = Number(row["RemainingSizeMB"] ?? 0) * 1024 * 1024;
			return {
				id: String(row["NZBID"] ?? ""),
				name: String(row["NZBName"] ?? ""),
				size,
				left,
				progress: size > 0 ? (size - left) / size : 0,
				state: String(row["Status"] ?? ""),
				eta: formatEta(Number(row["RemainingSizeMB"] ?? 0) > 0 ? -1 : 0),
				category: String(row["Category"] ?? ""),
				kind: this.kind,
			};
		});
	}

	async add(request: AddRequest): Promise<void> {
		const category = request.category ?? this.options.category ?? "";
		// append: name, NZB content, category, priority, add-to-top, add-paused, then the rest.
		const id = await this.rpc<number>("append", [request.name ?? "HolyArrs", request.link, category, 0, false, false, "", 0, "SCORE", false, []]);
		// NZBGet answers 0 (or a negative code) when it did not take the NZB.
		if (typeof id !== "number" || id <= 0) throw new DownloadError("NZBGet did not take the NZB", 502);
	}

	async pause(id: string): Promise<void> {
		await this.rpc("editqueue", ["GroupPause", "", [Number(id)]]);
	}

	async resume(id: string): Promise<void> {
		await this.rpc("editqueue", ["GroupResume", "", [Number(id)]]);
	}

	async remove(id: string, deleteFiles: boolean): Promise<void> {
		await this.rpc("editqueue", [deleteFiles ? "GroupFinalDelete" : "GroupDelete", "", [Number(id)]]);
	}
}

function formatEta(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds <= 0) return "";
	const total = Math.trunc(seconds);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	if (hours > 0) return `${hours}h ${minutes}m`;
	return `${minutes}m`;
}

/** The client for one row. A link that is an NZB goes to an nzb client, anything else to a torrent client. */
export function clientFor(downloader: DownloaderRecord, options: ClientOptions = {}): Client {
	switch (downloader.kind) {
		case "qbit":
			return new QBittorrent({ url: downloader.url, username: downloader.username, password: downloader.password, category: downloader.category }, options);
		case "transmission":
			return new Transmission({ url: downloader.url, username: downloader.username, password: downloader.password, category: downloader.category }, options);
		case "sabnzbd":
			return new Sabnzbd({ url: downloader.url, password: downloader.password, category: downloader.category }, options);
		case "nzbget":
			return new Nzbget({ url: downloader.url, username: downloader.username, password: downloader.password, category: downloader.category }, options);
		default:
			throw new DownloadError(`"${String(downloader.kind)}" is not a client this build knows`, 400);
	}
}
