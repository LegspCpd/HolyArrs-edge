import type { Router } from "../router";
import { fail, json, str } from "../http";
import type { Db } from "../db";
import { open } from "../secrets";

export type PlaybackGuard = (req: Request) => Promise<Response | null>;

export interface PlaybackRouteOptions {
	db: Db;
	secret: string;
	guard: PlaybackGuard;
	fetchImpl?: typeof fetch;
}

/** One place a title opens on one configured media server. */
export interface PlaybackSource {
	server_id: number;
	server: string;
	kind: string;
	url: string;
	note: string;
}

/** One server's answer gets this long before the others are reported without it. */
const TIMEOUT_MS = 4000;

interface ServerRow extends Record<string, unknown> {
	id: number | string;
	kind: string;
	name: string;
	url: string;
	token: string;
}

interface TitleRow extends Record<string, unknown> {
	id: number | string;
	kind: string;
	name: string;
	year: number | null;
	imdb: string;
	tmdb: string;
	tvdb: string;
}

interface PlexSection {
	key: string;
	type: string;
}

interface PlexItem {
	ratingKey: string;
	title: string;
	year: string;
	guids: string[];
}

/** The app's title kinds in the words a library uses. */
function playbackKind(kind: string): "movie" | "show" | "" {
	if (kind === "movie") return "movie";
	if (kind === "tv" || kind === "show") return "show";
	return "";
}

function base(url: string): string {
	return url.replace(/\/+$/, "");
}

function attribute(attrs: string, name: string): string {
	return new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs)?.[1] ?? "";
}

function plexSections(xml: string): PlexSection[] {
	const out: PlexSection[] = [];
	for (const match of xml.matchAll(/<Directory\b([^>]*)>/g)) {
		const attrs = match[1] ?? "";
		const key = attribute(attrs, "key");
		if (key) out.push({ key, type: attribute(attrs, "type") });
	}
	return out;
}

function plexItems(xml: string): PlexItem[] {
	const out: PlexItem[] = [];
	for (const match of xml.matchAll(/<(Video|Directory)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/g)) {
		const attrs = match[2] ?? "";
		const ratingKey = attribute(attrs, "ratingKey");
		if (!ratingKey) continue;
		const guids: string[] = [];
		const own = attribute(attrs, "guid");
		if (own) guids.push(own);
		for (const found of (match[4] ?? "").matchAll(/<Guid\b([^>]*?)\/?>/g)) {
			const id = attribute(found[1] ?? "", "id");
			if (id) guids.push(id);
		}
		out.push({ ratingKey, title: attribute(attrs, "title"), year: attribute(attrs, "year"), guids });
	}
	return out;
}

/** Plex's guid in the app's `tmdb:1` form, or `""` for an agent this app cannot match. */
function plexId(guid: string): string {
	const parts = guid.split("://");
	const scheme = parts[0] ?? "";
	const value = (parts[1] ?? "").split("?")[0]?.split("/")[0] ?? "";
	if (!scheme || !value) return "";
	if (scheme === "tvdb" || scheme.endsWith(".thetvdb")) return `tvdb:${value}`;
	if (scheme === "tmdb" || scheme.endsWith(".themoviedb")) return `tmdb:${value}`;
	if (scheme === "imdb" || scheme.endsWith(".imdb")) return `imdb:${value}`;
	return "";
}

function titleIDs(title: TitleRow): string[] {
	const out: string[] = [];
	for (const key of ["tvdb", "tmdb", "imdb"] as const) {
		const value = str(title[key]).trim();
		if (value) out.push(`${key}:${value}`);
	}
	return out;
}

/**
 * The ratingKey of the title in one library list: the first item whose ids
 * match, else one whose name and year match, because a scanned title often
 * has no ids yet.
 */
function plexMatch(items: PlexItem[], ids: string[], name: string, year: number | null): string {
	if (ids.length > 0) {
		for (const item of items) {
			for (const guid of item.guids) {
				if (ids.includes(plexId(guid))) return item.ratingKey;
			}
		}
	}
	const wanted = name.trim().toLowerCase();
	if (!wanted) return "";
	for (const item of items) {
		if (item.title.trim().toLowerCase() !== wanted) continue;
		if (year !== null && item.year !== "" && Number(item.year) !== year) continue;
		return item.ratingKey;
	}
	return "";
}

async function plexGet(doFetch: typeof fetch, url: string, token: string): Promise<string | null> {
	try {
		const response = await doFetch(url, {
			method: "GET",
			headers: { accept: "application/xml", "x-plex-token": token, "x-plex-client-identifier": "holyarrs" },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!response.ok) return null;
		return await response.text();
	} catch {
		return null;
	}
}

/** Where the item opens in Plex's own web app, which wants the server's machine id. */
function plexURL(url: string, machine: string, ratingKey: string): string {
	return `${base(url)}/web/index.html#!/server/${encodeURIComponent(machine)}/details?key=${encodeURIComponent(`/library/metadata/${ratingKey}`)}`;
}

/** The title's page on one Plex server, or null when that server does not have it. */
async function plexSource(doFetch: typeof fetch, server: ServerRow, kind: "movie" | "show", title: TitleRow, secret: string): Promise<PlaybackSource | null> {
	const origin = base(server.url);
	const token = open(server.token, secret);
	if (!token) return null;
	const identity = await plexGet(doFetch, `${origin}/identity`, token);
	if (identity === null) return null;
	const machine = attribute(identity, "machineIdentifier");
	if (!machine) return null;
	const sections = await plexGet(doFetch, `${origin}/library/sections`, token);
	if (sections === null) return null;
	const wanted = kind === "show" ? "show" : "movie";
	const type = kind === "show" ? "2" : "1";
	const ids = titleIDs(title);
	for (const section of plexSections(sections)) {
		if (section.type !== wanted) continue;
		const list = await plexGet(doFetch, `${origin}/library/sections/${encodeURIComponent(section.key)}/all?type=${type}&includeGuids=1`, token);
		if (list === null) continue;
		const ratingKey = plexMatch(plexItems(list), ids, title.name, title.year);
		if (!ratingKey) continue;
		return { server_id: Number(server.id), server: server.name, kind: "plex", url: plexURL(server.url, machine, ratingKey), note: "" };
	}
	return null;
}

export function registerPlaybackRoutes(router: Router, options: PlaybackRouteOptions): void {
	const doFetch = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
	const route = (handler: (req: Request) => Promise<Response>) => async (req: Request) => {
		const refused = await options.guard(req);
		if (refused) return refused;
		try {
			return await handler(req);
		} catch {
			return fail(502, "the media servers could not be reached");
		}
	};

	router.get(
		"/api/v1/media-servers/playback-sources",
		route(async (req) => {
			const titleID = Number(new URL(req.url).searchParams.get("title_id") ?? "");
			if (!Number.isInteger(titleID) || titleID <= 0) return fail(400, "give the title_id of a title");
			const rows = await options.db.query<TitleRow>("select id, kind, name, year, imdb, tmdb, tvdb from titles where id = $1", [titleID]);
			const title = rows[0];
			if (!title) return fail(404, "no such title");
			const kind = playbackKind(title.kind);
			if (!kind) return json({ sources: [], reason: "playback links are built for movies and shows only" });
			const servers = await options.db.query<ServerRow>("select id, kind, name, url, token from media_servers order by id");
			if (servers.length === 0) return json({ sources: [], reason: "no media servers are configured" });
			const sources: PlaybackSource[] = [];
			for (const server of servers) {
				if (server.kind === "plex") {
					const source = await plexSource(doFetch, server, kind, title, options.secret);
					if (source) sources.push(source);
				} else if (server.kind === "jellyfin" || server.kind === "emby") {
					const name = server.kind === "jellyfin" ? "a Jellyfin" : "an Emby";
					sources.push({ server_id: Number(server.id), server: server.name, kind: server.kind, url: "", note: `this deployment cannot build ${name} playback link` });
				}
			}
			return sources.length > 0 ? json({ sources }) : json({ sources: [], reason: "the title is not in any media server's library" });
		}),
	);
}
