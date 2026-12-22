export type MediaServerKind = "plex" | "jellyfin" | "emby";

export const MEDIA_SERVER_KINDS: MediaServerKind[] = ["plex", "jellyfin", "emby"];

export interface MediaServerRecord {
	id: number;
	kind: MediaServerKind;
	name: string;
	url: string;
	token: string;
	/** The library sections to refresh; empty means every one. */
	sections: string[];
}

export class MediaServerError extends Error {
	constructor(
		message: string,
		readonly status = 502,
	) {
		super(message);
		this.name = "MediaServerError";
	}
}

export interface MediaServerOptions {
	fetchImpl?: typeof fetch;
}

/** A Plex, Jellyfin or Emby server, as far as this port needs one: say who you are, ask it to look again. */
export class MediaServerClient {
	private readonly doFetch: typeof fetch;
	private readonly base: string;

	constructor(
		private readonly record: MediaServerRecord,
		options: MediaServerOptions = {},
	) {
		this.base = record.url.replace(/\/+$/, "");
		this.doFetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
	}

	private headers(extra: Record<string, string> = {}): Record<string, string> {
		const token = this.record.token;
		if (this.record.kind === "plex") return { accept: "application/json", "x-plex-token": token, ...extra };
		return {
			accept: "application/json",
			"x-emby-token": token,
			"x-mediabrowser-token": token,
			authorization: `MediaBrowser Client="HolyArrs", Device="HolyArrs", DeviceId="holyarrs", Version="1", Token="${token}"`,
			...extra,
		};
	}

	private async call(method: string, path: string): Promise<Response> {
		const response = await this.doFetch(`${this.base}${path}`, { method, headers: this.headers() });
		if (response.status === 401 || response.status === 403) throw new MediaServerError("the server refused the token", 401);
		if (!response.ok) throw new MediaServerError(`the server answered ${response.status}`, 502);
		return response;
	}

	async test(): Promise<string> {
		if (this.record.kind === "plex") {
			const response = await this.call("GET", "/identity");
			const text = await response.text();
			const version = /version="([^"]+)"/.exec(text)?.[1] ?? "";
			return `Plex ${version}`.trim();
		}
		const info = (await (await this.call("GET", "/System/Info")).json().catch(() => ({}))) as { Version?: string };
		const name = this.record.kind === "jellyfin" ? "Jellyfin" : "Emby";
		return `${name} ${info.Version ?? ""}`.trim();
	}

	/** The library sections the server has, so the owner can pick one. */
	async sections(): Promise<Array<{ key: string; name: string; kind: string }>> {
		if (this.record.kind !== "plex") return [];
		const text = await (await this.call("GET", "/library/sections")).text();
		const found: Array<{ key: string; name: string; kind: string }> = [];
		for (const [whole, key, title, type] of text.matchAll(/<Directory\s+([^>]*?)>/g) as Iterable<RegExpMatchArray>) {
			void whole;
			const at = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(key ?? "")?.[1] ?? "";
			found.push({ key: at("key"), name: at("title") === "" ? (title ?? "") : at("title"), kind: at("type") });
			void type;
		}
		return found;
	}

	/** Asks the server to look at its folders again: a section by key, or every section. */
	async refresh(sections?: string[]): Promise<void> {
		const wanted = (sections ?? this.record.sections).filter(Boolean);
		if (this.record.kind === "plex") {
			if (wanted.length === 0) {
				const every = await this.sections();
				for (const section of every) await this.call("GET", `/library/sections/${encodeURIComponent(section.key)}/refresh`);
				return;
			}
			for (const section of wanted) await this.call("GET", `/library/sections/${encodeURIComponent(section)}/refresh`);
			return;
		}
		await this.call("POST", "/Library/Refresh");
	}
}

export function mediaServerClient(record: MediaServerRecord, options: MediaServerOptions = {}): MediaServerClient {
	if (!(MEDIA_SERVER_KINDS as string[]).includes(record.kind)) throw new MediaServerError(`"${String(record.kind)}" is not a media server this build knows`, 400);
	return new MediaServerClient(record, options);
}
