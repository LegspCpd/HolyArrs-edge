import type { Db } from "../db";

/** The states an Ask moves through, as the app names them. */
export const ASK_STATES = ["asked", "approved", "turned_down", "available"] as const;
export type AskState = (typeof ASK_STATES)[number];

export interface AskView {
	id: number;
	title_id: number | null;
	kind: string;
	name: string;
	year: number | null;
	imdb: string;
	state: AskState;
	asked_by: number | null;
	decided_by: number | null;
	note: string;
	created_at: string;
	decided_at: string | null;
}

interface Row extends Record<string, unknown> {
	id: number | string;
	title_id: number | string | null;
	kind: string;
	name: string;
	year: number | null;
	imdb: string;
	state: string;
	asked_by: number | string | null;
	decided_by: number | string | null;
	note: string;
	created_at: string;
	decided_at: string | null;
}

const COLUMNS = "id, title_id, kind, name, year, imdb, state, asked_by, decided_by, note, created_at, decided_at";

function view(row: Row): AskView {
	return {
		id: Number(row.id),
		title_id: row.title_id === null ? null : Number(row.title_id),
		kind: row.kind,
		name: row.name,
		year: row.year,
		imdb: row.imdb,
		state: row.state as AskState,
		asked_by: row.asked_by === null ? null : Number(row.asked_by),
		decided_by: row.decided_by === null ? null : Number(row.decided_by),
		note: row.note,
		created_at: row.created_at,
		decided_at: row.decided_at,
	};
}

/** Every query over `asks` lives here. */
export class AsksStore {
	constructor(private readonly db: Db) {}

	async list(filter: { askedBy?: number; state?: string; limit?: number } = {}): Promise<AskView[]> {
		const where: string[] = [];
		const params: unknown[] = [];
		if (filter.askedBy !== undefined) {
			params.push(filter.askedBy);
			where.push(`asked_by = $${params.length}`);
		}
		if (filter.state) {
			params.push(filter.state);
			where.push(`state = $${params.length}`);
		}
		params.push(Math.min(filter.limit ?? 200, 500));
		const rows = await this.db.query<Row>(`select ${COLUMNS} from asks ${where.length ? `where ${where.join(" and ")}` : ""} order by id desc limit $${params.length}`, params);
		return rows.map(view);
	}

	async byId(id: number): Promise<AskView | null> {
		const rows = await this.db.query<Row>(`select ${COLUMNS} from asks where id = $1`, [id]);
		const row = rows[0];
		return row ? view(row) : null;
	}

	async create(entry: { titleId: number | null; kind: string; name: string; year: number | null; imdb: string; askedBy: number; note: string }): Promise<number> {
		const rows = await this.db.query<{ id: number | string }>(
			`insert into asks (title_id, kind, name, year, imdb, state, asked_by, note) values ($1, $2, $3, $4, $5, 'asked', $6, $7) returning id`,
			[entry.titleId, entry.kind, entry.name, entry.year, entry.imdb, entry.askedBy, entry.note.slice(0, 500)],
		);
		return Number(rows[0]?.id ?? 0);
	}

	/** Moves an ask on: only one still waiting, or already approved, may move. */
	async move(id: number, state: AskState, decidedBy: number | null, note: string): Promise<boolean> {
		const rows = await this.db.query(
			`update asks
			 set state = $2,
			     decided_by = $3,
			     note = case when $4 = '' then note else $4 end,
			     decided_at = now()
			 where id = $1 and state = any($5::text[])
			 returning id`,
			[id, state, decidedBy, note.slice(0, 500), state === "asked" ? ["asked"] : ["asked", "approved"]],
		);
		return rows.length > 0;
	}

	async del(id: number): Promise<boolean> {
		const rows = await this.db.query("delete from asks where id = $1 and state = 'asked' returning id", [id]);
		return rows.length > 0;
	}
}
