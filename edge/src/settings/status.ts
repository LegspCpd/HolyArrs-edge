import type { Db } from "../db";
import { fail, json } from "../http";
import type { Router } from "../router";
import type { CoreStore } from "../stores/core";
import type { Storage } from "../storage/types";

/** Answers a Response to refuse the call, or null to let it through. */
export type SettingsStatusGuard = (req: Request) => Promise<Response | null>;

export interface SettingsStatusOptions {
	db: Db;
	core: CoreStore;
	storage?: Storage;
	guard: SettingsStatusGuard;
}

/** The parts this deployment carries, in the order Settings and the wizard list them. */
export const PARTS = ["movies", "shows", "music", "subtitles", "wishlist", "sources"] as const;
export type Part = (typeof PARTS)[number];

/** The row the part switches are kept in: a JSON array of the parts turned off. */
const PARTS_GROUP = "this_app";
const PARTS_OFF_KEY = "parts_off";

/** The row first-run setup writes once the wizard is finished. */
const FIRST_RUN_GROUP = "this_app";
const FIRST_RUN_DONE_KEY = "first_run_done";

/** Where this deployment's metadata server credential is kept. */
const METADATA_GROUP = "metadata";
const METADATA_INSTALLATION_KEY = "installation";

/**
 * The settings pages store each group as one JSON object under its own name,
 * so the subtitles group is the row this module reads for picked languages.
 */
const SETTINGS_GROUP = "settings";
const SUBTITLES_KEY = "subtitles";

const HAS_DOWNLOADER = "select count(*)::int as n from downloaders";
const HAS_MEDIA_SERVER = "select count(*)::int as n from media_servers";
const HAS_SOURCE = "select count(*)::int as n from sources";
const HAS_OWNER = "select count(*)::int as n from users where role = 'owner'";

/** What this deployment has set up, one flag per thing the Settings pages ask for. */
export interface ConfigStatus {
	database: boolean;
	metadata: boolean;
	store: boolean;
	downloader: boolean;
	media_server: boolean;
	subtitles: boolean;
}

export interface SettingsStatusAnswer {
	status: ConfigStatus;
	parts: Array<{ part: Part; on: boolean }>;
	setup_open: boolean;
	ready: boolean;
}

/** One thing first-run setup asks for, and whether this deployment already has it. */
export interface SetupStep {
	step: string;
	done: boolean;
}

export interface SetupStatusAnswer {
	needs_setup: boolean;
	steps: SetupStep[];
	ready: boolean;
}

/** The Storage page's rows: the folders the app lives in, in the shape the page reads. */
export interface StorageAnswer {
	app: Array<{ name: string; path: string; free_bytes: number; kind: string }>;
	library_folders: unknown[];
	save_path: string;
}

interface Snapshot {
	database: boolean;
	metadata: boolean;
	store: boolean;
	downloader: boolean;
	media_server: boolean;
	subtitles: boolean;
	sources: boolean;
	owner: boolean;
	first_run_done: boolean;
	off: Set<string>;
}

function objectAt(raw: string): Record<string, unknown> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

async function setting(core: CoreStore, group: string, key: string): Promise<string> {
	try {
		return await core.setting(group, key);
	} catch {
		// A settings row that cannot be read answers "not set" rather than failing the whole page: the page then says what to set up next.
		return "";
	}
}

async function hasRows(db: Db, sql: string): Promise<boolean> {
	try {
		const rows = await db.query<{ n: number | string }>(sql);
		return Number(rows[0]?.["n"] ?? 0) > 0;
	} catch {
		// A table that is missing or unreadable has nothing in it yet, which is what the page needs to know.
		return false;
	}
}

async function databaseAnswers(db: Db): Promise<boolean> {
	try {
		const rows = await db.query("select 1 as ok");
		return rows.length > 0;
	} catch {
		return false;
	}
}

function offParts(raw: string): Set<string> {
	if (!raw) return new Set();
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return new Set();
		return new Set(parsed.filter((one): one is string => typeof one === "string"));
	} catch {
		return new Set();
	}
}

function languagesOf(raw: string): unknown[] {
	const languages = objectAt(raw)["languages"];
	return Array.isArray(languages) ? languages : [];
}

/** Every answer this module gives comes from one read, so its three routes cannot disagree. */
async function snapshot(options: SettingsStatusOptions): Promise<Snapshot> {
	const [database, downloader, media_server, sources, owner, metadata, firstRun, subtitles, partsOff] = await Promise.all([
		databaseAnswers(options.db),
		hasRows(options.db, HAS_DOWNLOADER),
		hasRows(options.db, HAS_MEDIA_SERVER),
		hasRows(options.db, HAS_SOURCE),
		hasRows(options.db, HAS_OWNER),
		setting(options.core, METADATA_GROUP, METADATA_INSTALLATION_KEY),
		setting(options.core, FIRST_RUN_GROUP, FIRST_RUN_DONE_KEY),
		setting(options.core, SETTINGS_GROUP, SUBTITLES_KEY),
		setting(options.core, PARTS_GROUP, PARTS_OFF_KEY),
	]);
	return {
		database,
		metadata: metadata !== "",
		store: Boolean(options.storage),
		downloader,
		media_server,
		subtitles: languagesOf(subtitles).length > 0,
		sources,
		owner,
		first_run_done: firstRun === "1",
		off: offParts(partsOff),
	};
}

function partsOf(snap: Snapshot): Array<{ part: Part; on: boolean }> {
	return PARTS.map((part) => ({ part, on: !snap.off.has(part) }));
}

/**
 * What is set up and what a person still has to set up: the flags the Settings
 * pages colour by, the parts' switches, whether first-run setup is still open,
 * the Storage page's folders, and the wizard's steps. Everything is read from
 * the deployment's own rows, so a page never shows a setup step that is done or
 * missing one that is not.
 */
export function registerSettingsStatusRoutes(router: Router, options: SettingsStatusOptions): void {
	const route = (handler: () => Promise<Response>) => async (req: Request) => {
		const refused = await options.guard(req);
		if (refused) return refused;
		try {
			return await handler();
		} catch {
			return fail(500, "the setup status could not be read");
		}
	};

	router.get(
		"/api/v1/settings/status",
		route(async () => {
			const snap = await snapshot(options);
			const status: ConfigStatus = {
				database: snap.database,
				metadata: snap.metadata,
				store: snap.store,
				downloader: snap.downloader,
				media_server: snap.media_server,
				subtitles: snap.subtitles,
			};
			// Subtitles are needed too: a deployment without picked languages still has a set-up step left, so it is not ready.
			const ready = status.database && status.metadata && status.store && status.downloader && status.media_server && status.subtitles;
			const answer: SettingsStatusAnswer = {
				status,
				parts: partsOf(snap),
				setup_open: snap.owner && !snap.first_run_done,
				ready,
			};
			return json(answer);
		}),
	);

	// The Storage page lists the folders the app lives in. On edge those are the store's own names rather than paths, and there is no free space to report.
	router.get(
		"/api/v1/app/storage",
		route(async () => {
			const store = options.storage;
			const answer: StorageAnswer = {
				app: store ? [{ name: `${store.kind} · ${store.root}`, path: `/${store.root}`, free_bytes: -1, kind: store.kind }] : [],
				library_folders: [],
				save_path: store ? `/${store.root}` : "",
			};
			return json(answer);
		}),
	);

	// First run: an owner exists or it does not, and each wizard step answers whether the thing it asks for is already here.
	router.get(
		"/api/v1/setup/status",
		route(async () => {
			const snap = await snapshot(options);
			const steps: SetupStep[] = [
				{ step: "server", done: snap.media_server },
				{ step: "folders", done: snap.store },
				{ step: "sources", done: snap.sources },
				{ step: "downloads", done: snap.downloader },
				{ step: "subtitles", done: snap.subtitles },
				{ step: "access", done: snap.owner },
			];
			const answer: SetupStatusAnswer = {
				needs_setup: !snap.owner,
				steps,
				ready: steps.every((one) => one.done),
			};
			return json(answer);
		}),
	);
}
