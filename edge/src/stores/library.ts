import type { Db } from "../db";

export interface LibraryFile {
	id: number;
	title_id: number | null;
	kind: string;
	path: string;
	size_bytes: number;
	step: string;
	download_id: number | null;
	imported_at: string;
	moved_from: string;
}

interface Row extends Record<string, unknown> {
	id: number | string;
	title_id: number | string | null;
	kind: string;
	path: string;
	size_bytes: number | string;
	step: string;
	download_id: number | string | null;
	imported_at: string;
	moved_from: string;
}

export class LibraryStore {
	constructor(private readonly db: Db) {}

	async recent(limit = 100): Promise<LibraryFile[]> {
		const rows = await this.db.query<Row>(
			"select id, title_id, kind, path, size_bytes, step, download_id, imported_at, moved_from from library_files order by imported_at desc limit $1",
			[Math.min(limit, 500)],
		);
		return rows.map((row) => ({
			id: Number(row.id),
			title_id: row.title_id === null ? null : Number(row.title_id),
			kind: row.kind,
			path: row.path,
			size_bytes: Number(row.size_bytes),
			step: row.step,
			download_id: row.download_id === null ? null : Number(row.download_id),
			imported_at: row.imported_at,
			moved_from: row.moved_from,
		}));
	}

	/** The files a title has, newest first. */
	async forTitle(titleId: number): Promise<LibraryFile[]> {
		const rows = await this.db.query<Row>(
			"select id, title_id, kind, path, size_bytes, step, download_id, imported_at, moved_from from library_files where title_id = $1 order by imported_at desc",
			[titleId],
		);
		return rows.map((row) => ({
			id: Number(row.id),
			title_id: row.title_id === null ? null : Number(row.title_id),
			kind: row.kind,
			path: row.path,
			size_bytes: Number(row.size_bytes),
			step: row.step,
			download_id: row.download_id === null ? null : Number(row.download_id),
			imported_at: row.imported_at,
			moved_from: row.moved_from,
		}));
	}

	async record(entry: { titleId: number | null; kind: string; path: string; size: number; step: string; downloadId: number | null; movedFrom: string }): Promise<number> {
		const rows = await this.db.query<{ id: number | string }>(
			`insert into library_files (title_id, kind, path, size_bytes, step, download_id, moved_from)
			 values ($1, $2, $3, $4, $5, $6, $7)
			 on conflict (path) do update set size_bytes = excluded.size_bytes, step = excluded.step, moved_from = excluded.moved_from, imported_at = now()
			 returning id`,
			[entry.titleId, entry.kind, entry.path, entry.size, entry.step, entry.downloadId, entry.movedFrom],
		);
		return Number(rows[0]?.id ?? 0);
	}
}
