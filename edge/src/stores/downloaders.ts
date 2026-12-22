import type { Db } from "../db";
import type { DownloaderKind, DownloaderRecord } from "../downloads/clients";

export interface DownloaderView {
	id: number;
	kind: DownloaderKind;
	name: string;
	url: string;
	username: string;
	category: string;
	has_password: boolean;
	last_test_at: string | null;
	last_test_version: string;
	last_test_error: string;
}

interface Row extends Record<string, unknown> {
	id: number | string;
	kind: string;
	name: string;
	url: string;
	username: string;
	password: string;
	category: string;
	last_test_at: string | null;
	last_test_version: string;
	last_test_error: string;
}

/** Every query over `downloaders` and `downloads` lives here. */
export class DownloadersStore {
	constructor(private readonly db: Db) {}

	private static view(row: Row): DownloaderView {
		return {
			id: Number(row.id),
			kind: row.kind as DownloaderKind,
			name: row.name,
			url: row.url,
			username: row.username,
			category: row.category,
			has_password: Boolean(row.password),
			last_test_at: row.last_test_at,
			last_test_version: row.last_test_version,
			last_test_error: row.last_test_error,
		};
	}

	async list(): Promise<DownloaderView[]> {
		const rows = await this.db.query<Row>("select id, kind, name, url, username, password, category, last_test_at, last_test_version, last_test_error from downloaders order by id");
		return rows.map((row) => DownloadersStore.view(row));
	}

	/** The row with its sealed password, which only a client call ever opens. */
	async record(id: number): Promise<DownloaderRecord | null> {
		const rows = await this.db.query<Row>("select id, kind, name, url, username, password, category, last_test_at, last_test_version, last_test_error from downloaders where id = $1", [id]);
		const row = rows[0];
		if (!row) return null;
		return { id: Number(row.id), kind: row.kind as DownloaderKind, name: row.name, url: row.url, username: row.username, password: row.password, category: row.category };
	}

	async create(entry: { kind: DownloaderKind; name: string; url: string; username: string; password: string; category: string }): Promise<number> {
		const rows = await this.db.query<{ id: number | string }>(
			`insert into downloaders (kind, name, url, username, password, category)
			 values ($1, $2, $3, $4, $5, $6) returning id`,
			[entry.kind, entry.name, entry.url, entry.username, entry.password, entry.category],
		);
		return Number(rows[0]?.id ?? 0);
	}

	async update(
		id: number,
		entry: { kind: DownloaderKind; name: string; url: string; username: string; password?: string; category: string },
	): Promise<boolean> {
		const rows = await this.db.query(
			`update downloaders set kind = $2, name = $3, url = $4, username = $5, category = $6, updated_at = now()
			 ${entry.password === undefined ? "" : ", password = $7"}
			 where id = $1 returning id`,
			entry.password === undefined ? [id, entry.kind, entry.name, entry.url, entry.username, entry.category] : [id, entry.kind, entry.name, entry.url, entry.username, entry.category, entry.password],
		);
		return rows.length > 0;
	}

	async del(id: number): Promise<boolean> {
		const rows = await this.db.query("delete from downloaders where id = $1 returning id", [id]);
		return rows.length > 0;
	}

	async noteTest(id: number, version: string, error: string): Promise<void> {
		await this.db.query(
			`update downloaders set last_test_at = now(), last_test_version = $2, last_test_error = $3, updated_at = now() where id = $1`,
			[id, version, error.slice(0, 300)],
		);
	}

	async noteGrab(entry: { downloaderId: number; clientId: string; title: string; link: string; category: string; size: number }): Promise<number> {
		const rows = await this.db.query<{ id: number | string }>(
			`insert into downloads (downloader_id, client_id, title, link, category, size_bytes, state)
			 values ($1, $2, $3, $4, $5, $6, 'grabbed') returning id`,
			[entry.downloaderId, entry.clientId, entry.title, entry.link, entry.category, entry.size],
		);
		return Number(rows[0]?.id ?? 0);
	}
}
