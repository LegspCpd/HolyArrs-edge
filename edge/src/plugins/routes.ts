import type { Router } from "../router";
import type { Db } from "../db";
import { fail, json, readJson } from "../http";
import { catalogCounters, pluginCatalog, type CatalogEntry } from "../catalogs";
import { PluginsStore, type PluginAccess, type PluginFolderGrant, type PluginFolderRequest, type PluginRecord } from "../stores/plugins";

export type PluginGuard = (req: Request) => Promise<Response | null>;

/**
 * The plugin routes: the list this deployment carries, and a record of what
 * the owner installed and approved. No plugin program is started here, so
 * start and stop only move the recorded state and say so.
 */
export function registerPluginRoutes(router: Router, db: Db, guard: PluginGuard): void {
	const store = new PluginsStore(db);

	router.get("/api/v1/plugins", async (req) => {
		const refused = await guard(req);
		if (refused) return refused;
		return json({
			// The list is built into this deployment, so there is no signed list to
			// check and no key to set. A deployment that cannot start a program
			// says so, and the page keeps install and approve but offers no start.
			key_set: true,
			blocklist_checked_at: null,
			blocklist_stale: false,
			can_run: false,
			auto_updates: false,
			offline: false,
			plugins: await rows(store),
			counters: catalogCounters(),
		});
	});

	router.post("/api/v1/plugins/:id/install", async (req, params) => {
		const refused = await guard(req);
		if (refused) return refused;
		const id = params["id"] ?? "";
		if (!ID_RE.test(id)) return fail(400, "a plugin id is lowercase letters, digits and dashes");
		const entry = pluginCatalog().find((one) => one.id === id);
		if (!entry) return fail(404, "that plugin is not on the list this deployment carries");
		const body = await optionalJson(req);
		if (body instanceof Response) return body;
		const asked = readAccess(body["access"]);
		if ("problem" in asked) return fail(400, asked.problem);
		const manifest: Record<string, unknown> = { ...entry, access: asked.access };
		const record = await store.install({ pluginId: id, version: entry.version, manifest, access: asked.access });
		return json({ plugin: viewOf(record, entry) });
	});

	router.post("/api/v1/plugins/:id/approve", async (req, params) => {
		const refused = await guard(req);
		if (refused) return refused;
		const id = params["id"] ?? "";
		const record = ID_RE.test(id) ? await store.find(id) : null;
		if (!record) return fail(404, "that plugin is not installed");
		const body = await optionalJson(req);
		if (body instanceof Response) return body;
		const asked = body["folders"];
		if (asked !== undefined && (typeof asked !== "object" || asked === null || Array.isArray(asked))) {
			return fail(400, `send {"folders": {"folder_name": "/path"}} or {}`);
		}
		const requested = record.access.requested;
		const grants: Record<string, PluginFolderGrant> = {};
		for (const [name, path] of Object.entries((asked ?? {}) as Record<string, unknown>)) {
			const wanted = requested.folders.find((one) => one.name === name);
			// A folder the plugin never asked for is not granted by a stray key.
			if (!wanted) continue;
			const chosen = typeof path === "string" ? path.trim() : "";
			if (!chosen) continue;
			if (chosen.length > 400) return fail(400, "a folder path is too long");
			grants[name] = { path: chosen, mode: wanted.mode };
		}
		const owners = body["owner_hosts"];
		if (owners !== undefined && !Array.isArray(owners)) return fail(400, `send {"owner_hosts": ["host_name:port"]}`);
		const ownerHosts: string[] = [];
		for (const one of Array.isArray(owners) ? owners : []) {
			const host = typeof one === "string" ? one.trim() : "";
			if (host && !HOST_RE.test(host)) return fail(400, `unsafe host ${JSON.stringify(one)}`);
			if (host && !ownerHosts.includes(host)) ownerHosts.push(host);
		}
		const saved = await store.approve(
			id,
			{
				hosts: [...new Set([...requested.hosts, ...ownerHosts])],
				folders: Object.keys(grants),
				actions: [...requested.actions],
				events: [...requested.events],
				grants,
				approved_at: new Date().toISOString(),
			},
			requested,
		);
		if (!saved) return fail(404, "that plugin is not installed");
		return json({ approved: true });
	});

	router.post("/api/v1/plugins/:id/start", async (req, params) => {
		const refused = await guard(req);
		if (refused) return refused;
		const id = params["id"] ?? "";
		const record = ID_RE.test(id) ? await store.find(id) : null;
		if (!record) return fail(404, "that plugin is not installed");
		await store.setState(id, "approved");
		return json({ started: true, ok: true, note: NOT_RUN });
	});

	router.post("/api/v1/plugins/:id/stop", async (req, params) => {
		const refused = await guard(req);
		if (refused) return refused;
		const id = params["id"] ?? "";
		const record = ID_RE.test(id) ? await store.find(id) : null;
		if (!record) return fail(404, "that plugin is not installed");
		await store.setState(id, "stopped");
		return json({ stopped: true, ok: true, note: NOT_RUN });
	});

	router.del("/api/v1/plugins/:id", async (req, params) => {
		const refused = await guard(req);
		if (refused) return refused;
		const id = params["id"] ?? "";
		const removed = ID_RE.test(id) ? await store.remove(id) : false;
		if (!removed) return fail(404, "that plugin is not installed");
		return json({ removed: true, ok: true });
	});
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.*:_-]{0,199}$/;
const ACTION_RE = /^[a-z][a-z0-9._-]{0,40}$/;
const MAX_HOSTS = 100;
const MAX_FOLDERS = 100;

/** What start and stop answer, in the words the owner needs. */
const NOT_RUN = "this deployment does not run plugin programs";
const NEEDS_APPROVAL = "this plugin asks for more access: approve it on the Plugins page";
const STOPPED = "stopped by the owner";

/** The events a plugin may ask for, as the server build's manifest lists them. */
export const PLUGIN_EVENTS = [
	"library.add",
	"library.delete",
	"library.import",
	"library.upgraded",
	"library.rename",
	"library.artwork",
	"library.subtitle",
	"library.needs_decision",
	"library.edited",
	"library.refreshed",
	"library.moved",
	"library.episodes_changed",
	"library.adopted",
	"library.file_missing",
	"library.file_back",
	"download.grab",
	"download.done",
	"download.failed",
	"download.rejected",
	"download.vanished",
	"search.done",
	"search.failed",
	"search.release_held",
	"request.made",
	"request.approved",
	"request.declined",
	"request.available",
	"report.made",
	"report.fixed",
	"system.health",
	"system.media_server_updated",
	"system.list_synced",
	"system.folder_unreachable",
	"system.disk_low",
];

interface PluginView {
	id: string;
	version: string;
	installed: boolean;
	installed_version?: string;
	running: boolean;
	enabled: boolean;
	disabled_reason?: string;
	name?: string;
	author?: string;
	description?: string;
	icon?: string;
	access: PluginAccess | null;
	grants?: Record<string, PluginFolderGrant>;
	owner_hosts?: string[];
	needs_approval?: string[];
}

/** Every listed plugin, then anything installed that the list no longer carries. */
async function rows(store: PluginsStore): Promise<PluginView[]> {
	const installed = new Map((await store.list()).map((row) => [row.plugin_id, row]));
	const out: PluginView[] = [];
	for (const entry of pluginCatalog()) {
		out.push(viewOf(installed.get(entry.id) ?? null, entry));
		installed.delete(entry.id);
	}
	for (const row of installed.values()) out.push(viewOf(row, null));
	return out;
}

function viewOf(row: PluginRecord | null, entry: CatalogEntry | null): PluginView {
	const id = entry?.id ?? row?.plugin_id ?? "";
	if (!row) return { id, version: entry?.version ?? "", installed: false, running: false, enabled: false, access: null };
	const granted = row.access.approved;
	const view: PluginView = {
		id,
		version: entry?.version ?? row.version,
		installed: true,
		installed_version: row.version,
		// Nothing runs here, so a plugin is never shown as running.
		running: false,
		enabled: row.state === "approved",
		access: row.access.requested,
	};
	if (row.state === "installed") view.disabled_reason = NEEDS_APPROVAL;
	if (row.state === "stopped") view.disabled_reason = STOPPED;
	for (const key of ["name", "author", "description", "icon"] as const) {
		const value = row.manifest[key];
		if (typeof value === "string" && value) view[key] = value;
	}
	if (granted) {
		view.grants = granted.grants;
		const extra = granted.hosts.filter((host) => !row.access.requested.hosts.includes(host));
		if (extra.length) view.owner_hosts = extra;
	}
	const needs = needsOf(row);
	if (needs.length) view.needs_approval = needs;
	return view;
}

/** What a row asks for that the owner has not approved yet. */
function needsOf(row: PluginRecord): string[] {
	const asked = row.access.requested;
	const done = row.access.approved;
	const out: string[] = [];
	for (const host of asked.hosts) if (!done?.hosts.includes(host)) out.push(`host:${host}`);
	for (const action of asked.actions) if (!done?.actions.includes(action)) out.push(`scope:${action}`);
	for (const event of asked.events) if (!done?.events.includes(event)) out.push(`event:${event}`);
	const chosen = done?.grants ?? {};
	for (const folder of asked.folders) {
		if (!done?.folders.includes(folder.name)) out.push(`folder:${folder.name}`);
		else if (folder.required && !chosen[folder.name]?.path) out.push(`choose:${folder.name}`);
	}
	return out;
}

/** The body as an object, or an empty one when the caller sent none. */
async function optionalJson(req: Request): Promise<Record<string, unknown> | Response> {
	if (!(req.headers.get("content-type") ?? "").includes("application/json")) return {};
	const body = await readJson(req);
	return body ?? fail(400, "send json, or nothing at all");
}

/** What a plugin asks for, as its install names it; refused keys are answered in plain words. */
function readAccess(raw: unknown): { access: PluginAccess } | { problem: string } {
	if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) return { problem: "access must be an object" };
	const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	const access: PluginAccess = { hosts: [], folders: [], actions: [], events: [] };

	const hosts = body["hosts"];
	if (hosts !== undefined) {
		if (!Array.isArray(hosts) || hosts.length > MAX_HOSTS) return { problem: `hosts must be a list of up to ${MAX_HOSTS} website names` };
		for (const one of hosts) {
			const host = typeof one === "string" ? one.trim() : "";
			if (!HOST_RE.test(host)) return { problem: `unsafe host ${JSON.stringify(one)}` };
			if (!access.hosts.includes(host)) access.hosts.push(host);
		}
	}

	const folders = body["folders"];
	if (folders !== undefined) {
		if (!Array.isArray(folders) || folders.length > MAX_FOLDERS) return { problem: `folders must be a list of up to ${MAX_FOLDERS}` };
		for (const one of folders) {
			const folder = readFolder(one);
			if ("problem" in folder) return folder;
			if (access.folders.some((seen) => seen.name.toLowerCase() === folder.folder.name.toLowerCase())) return { problem: `folder ${JSON.stringify(folder.folder.name)} is asked for twice` };
			access.folders.push(folder.folder);
		}
	}

	const actions = body["actions"];
	if (actions !== undefined) {
		if (!Array.isArray(actions)) return { problem: "actions must be a list of permission names" };
		for (const one of actions) {
			const action = typeof one === "string" ? one.trim() : "";
			if (!ACTION_RE.test(action)) return { problem: `unknown permission ${JSON.stringify(one)}` };
			if (!access.actions.includes(action)) access.actions.push(action);
		}
	}

	const events = body["events"];
	if (events !== undefined) {
		if (!Array.isArray(events)) return { problem: "events must be a list of event names" };
		for (const one of events) {
			if (typeof one !== "string" || !PLUGIN_EVENTS.includes(one)) return { problem: `unknown event ${JSON.stringify(one)}` };
			if (!access.events.includes(one)) access.events.push(one);
		}
	}

	return { access };
}

/** A folder is a plain name the owner maps to a real folder, or `{name, mode, why, required}`. */
function readFolder(raw: unknown): { folder: PluginFolderRequest } | { problem: string } {
	const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : { name: raw };
	const name = typeof obj["name"] === "string" ? obj["name"].trim() : "";
	if (!name || name.length > 40 || name.includes("..") || /[:/\\]/.test(name)) return { problem: `unsafe folder ${JSON.stringify(obj["name"])}` };
	const mode = obj["mode"] === undefined ? "read" : obj["mode"];
	if (mode !== "read" && mode !== "read_write") return { problem: `folder ${JSON.stringify(name)} mode must be read or read_write` };
	const folder: PluginFolderRequest = { name, mode };
	const why = typeof obj["why"] === "string" ? obj["why"] : "";
	if (why) {
		if (why.length > 600 || /[<>]/.test(why)) return { problem: `folder ${JSON.stringify(name)} why is too long or has markup` };
		folder.why = why;
	}
	if (obj["required"] === true) folder.required = true;
	return { folder };
}
