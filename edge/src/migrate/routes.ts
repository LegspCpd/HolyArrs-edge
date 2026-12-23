import type { Db } from "../db";
import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";

/** Answers a Response to refuse the call, or null to let it through. */
export type MigrateGuard = (req: Request) => Promise<Response | null>;

/** One old app the import tool reads. */
export interface MigrateSource {
	kind: string;
	name: string;
	/** Whether this deployment already keeps an address for this app. */
	configured: boolean;
	url: string;
}

/** The apps the server build's import tool reads, in the order its pages show them. */
const KINDS: ReadonlyArray<{ kind: string; name: string }> = [
	{ kind: "radarr", name: "Radarr" },
	{ kind: "sonarr", name: "Sonarr" },
	{ kind: "lidarr", name: "Lidarr" },
	{ kind: "prowlarr", name: "Prowlarr" },
	{ kind: "bazarr", name: "Bazarr" },
	{ kind: "seerr", name: "Seerr" },
	{ kind: "overseerr", name: "Overseerr" },
	{ kind: "qbittorrent", name: "qBittorrent" },
	{ kind: "sabnzbd", name: "SABnzbd" },
];

/** The two downloaders the import tool also reads, under this deployment's own names. */
const DOWNLOADER_KIND: Record<string, string> = { qbittorrent: "qbit", sabnzbd: "sabnzbd" };

// A Cloud Function has no disk and no long call, so nothing here reads an old
// app: these routes exist so the setup pages open and say so.

const NO_READ =
	"this deployment cannot read an old app: the import tool needs a disk and a long connection, and a Cloud Function has neither, so nothing was read";
const NO_SNAPSHOTS = "an import snapshot is a file on disk, and this deployment has no disk";
const NO_MOVES = "an import records what it moved on disk, and this deployment has no disk";
const NO_FOLDERS = "the folder browser walks the disks this app can see, and a Cloud Function has none";

/** The counts a preview answers, all zero because nothing was read. */
function zeroCounts(): Record<string, number> {
	const out: Record<string, number> = {};
	for (const key of [
		"titles",
		"folders",
		"quality_profiles",
		"custom_formats",
		"release_profiles",
		"delay_profiles",
		"indexers",
		"download_clients",
		"import_lists",
		"exclusions",
		"notifications",
		"app_links",
		"users",
		"requests",
		"subtitle_languages",
		"subtitle_profiles",
		"subtitle_sites",
		"categories",
		"usenet_servers",
	]) {
		out[key] = 0;
	}
	return out;
}

/**
 * The migrate routes this deployment can answer: which old apps exist and
 * which of them it already has an address for, and an honest preview that
 * reads nothing. Imports, moves and folder browsing stay on the server build,
 * which has the disk they need.
 */
export function registerMigrateRoutes(router: Router, db: Db, guard: MigrateGuard): void {
	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch {
			return fail(502, "that could not be read yet");
		}
	};

	router.get(
		"/api/v1/migrate/sources",
		route(async () => {
			const kept = await keptAddresses(db);
			const sources: MigrateSource[] = KINDS.map((one) => {
				const url = kept.get(one.kind) ?? "";
				return { kind: one.kind, name: one.name, configured: url !== "", url };
			});
			return json({ sources, imports_supported: false, reason: NO_READ });
		}),
	);

	router.post(
		"/api/v1/migrate/preview",
		route(async (req) => {
			const body = await readJson(req);
			if (!body) return fail(400, "the body must be JSON naming the app and an address");
			const kind = str(body["kind"]).trim().toLowerCase();
			const named = KINDS.find((one) => one.kind === kind);
			if (!named) return fail(400, `unknown app; pick one of ${KINDS.map((one) => one.kind).join(", ")}`);
			// The key is read and dropped: it is never answered, logged or kept.
			if (!str(body["url"]).trim()) return fail(400, "give an address with a key");
			return json({ source: { kind: named.kind, name: named.name }, counts: zeroCounts(), imports_supported: false, reason: NO_READ });
		}),
	);

	router.get(
		"/api/v1/migrate/snapshots",
		route(async () => json({ snapshots: [], reason: NO_SNAPSHOTS })),
	);

	router.get(
		"/api/v1/migrate/moves",
		route(async () => json({ moves: [], reason: NO_MOVES })),
	);

	// The setup screen asks for the folders under one path; this deployment has
	// none to list, and says so instead of leaving the step spinning.
	const folders = route(async (req) => {
		const body = req.method === "POST" ? await readJson(req) : null;
		return json({ path: str(body?.["path"]).trim(), folders: [], checked: 0, reason: NO_FOLDERS });
	});
	router.get("/api/v1/migrate/folders", folders);
	router.post("/api/v1/migrate/folders", folders);
}

/** The address this deployment keeps for each old app, where it keeps one at all. */
async function keptAddresses(db: Db): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	let rows: Array<{ kind: string; url: string }> = [];
	try {
		rows = await db.query<{ kind: string; url: string }>("select kind, url from downloaders order by id");
	} catch {
		// A database that is still being set up has no downloaders table yet.
		return out;
	}
	for (const row of rows) {
		const kind = String(row.kind ?? "");
		if (out.has(kind)) continue;
		out.set(kind, String(row.url ?? ""));
	}
	// The app's name and this deployment's name for it differ for two of them.
	for (const [app, downloader] of Object.entries(DOWNLOADER_KIND)) {
		const url = out.get(downloader);
		if (url) out.set(app, url);
	}
	return out;
}
