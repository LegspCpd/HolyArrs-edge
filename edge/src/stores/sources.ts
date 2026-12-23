import type { Db } from "../db";

/** A source is a site card built into the deployment, or a Jackett or Prowlarr. */
export const SOURCE_KINDS = ["builtin", "jackett", "prowlarr"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** The kinds that get a row in `sources`; a built-in card never does. */
export const BRIDGE_KINDS = ["jackett", "prowlarr"] as const;
export type BridgeKind = (typeof BRIDGE_KINDS)[number];

export function isBridgeKind(value: unknown): value is BridgeKind {
	return typeof value === "string" && (BRIDGE_KINDS as readonly string[]).includes(value);
}

export interface SourceView {
	id: number;
	kind: SourceKind;
	name: string;
	url: string;
	category: string;
	enabled: boolean;
	has_api_key: boolean;
	last_test_at: string | null;
	last_test_version: string;
	last_test_error: string;
	added_at: string | null;
	/** A built-in card is part of the app, so it cannot be changed or removed. */
	removable: boolean;
	about?: string;
	languages?: string[];
}

/** A row with its sealed key, which only a call to a bridge ever opens. */
export interface SourceRecord {
	id: number;
	kind: BridgeKind;
	name: string;
	url: string;
	apiKey: string;
	category: string;
	enabled: boolean;
}

interface Row extends Record<string, unknown> {
	id: number | string;
	kind: string;
	name: string;
	url: string;
	api_key: string;
	category: string;
	enabled: boolean;
	last_test_at: string | null;
	last_test_version: string;
	last_test_error: string;
	added_at: string | null;
}

const COLUMNS = "id, kind, name, url, api_key, category, enabled, last_test_at, last_test_version, last_test_error, added_at";

/** Every query over `sources` lives here; the built-in cards are the routes' business. */
export class SourcesStore {
	constructor(private readonly db: Db) {}

	private static record(row: Row): SourceRecord {
		return {
			id: Number(row.id),
			kind: row.kind as BridgeKind,
			name: row.name,
			url: row.url,
			apiKey: row.api_key,
			category: row.category,
			enabled: row.enabled,
		};
	}

	private static view(row: Row): SourceView {
		return {
			id: Number(row.id),
			kind: row.kind as SourceKind,
			name: row.name,
			url: row.url,
			category: row.category,
			enabled: row.enabled,
			has_api_key: Boolean(row.api_key),
			last_test_at: row.last_test_at,
			last_test_version: row.last_test_version,
			last_test_error: row.last_test_error,
			added_at: row.added_at,
			removable: true,
		};
	}

	async list(): Promise<SourceView[]> {
		const rows = await this.db.query<Row>(`select ${COLUMNS} from sources order by id`);
		return rows.map((row) => SourcesStore.view(row));
	}

	async record(id: number): Promise<SourceRecord | null> {
		const rows = await this.db.query<Row>(`select ${COLUMNS} from sources where id = $1`, [id]);
		const row = rows[0];
		return row ? SourcesStore.record(row) : null;
	}

	/** Every bridge that is switched on: the ones a search asks. */
	async enabled(): Promise<SourceRecord[]> {
		const rows = await this.db.query<Row>(`select ${COLUMNS} from sources where enabled order by id`);
		return rows.map((row) => SourcesStore.record(row));
	}

	async create(entry: { kind: BridgeKind; name: string; url: string; apiKey: string; category: string; enabled: boolean }): Promise<number> {
		const rows = await this.db.query<{ id: number | string }>(
			"insert into sources (kind, name, url, api_key, category, enabled) values ($1, $2, $3, $4, $5, $6) returning id",
			[entry.kind, entry.name, entry.url, entry.apiKey, entry.category, entry.enabled],
		);
		return Number(rows[0]?.id ?? 0);
	}

	async update(
		id: number,
		entry: { kind: BridgeKind; name: string; url: string; category: string; enabled: boolean; apiKey?: string },
	): Promise<boolean> {
		const rows = await this.db.query(
			`update sources set kind = $2, name = $3, url = $4, category = $5, enabled = $6${entry.apiKey === undefined ? "" : ", api_key = $7"} where id = $1 returning id`,
			entry.apiKey === undefined
				? [id, entry.kind, entry.name, entry.url, entry.category, entry.enabled]
				: [id, entry.kind, entry.name, entry.url, entry.category, entry.enabled, entry.apiKey],
		);
		return rows.length > 0;
	}

	async del(id: number): Promise<boolean> {
		const rows = await this.db.query("delete from sources where id = $1 returning id", [id]);
		return rows.length > 0;
	}

	async noteTest(id: number, version: string, error: string): Promise<void> {
		await this.db.query("update sources set last_test_at = now(), last_test_version = $2, last_test_error = $3 where id = $1", [
			id,
			version.slice(0, 60),
			error.slice(0, 300),
		]);
	}
}
