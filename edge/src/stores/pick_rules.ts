import type { Db } from "../db";
import type { PickRulesBody } from "../mediafiles/rules";

/** One set of Pick rules as the store keeps it: a library-wide set, no title. */
export interface PickRule {
	id: number;
	name: string;
	kinds: string[];
	/** The ready-made set it was copied from, or '' for one built from scratch. */
	preset_name: string;
	revision: number;
	body: PickRulesBody;
}

/** What came of a write: the row, or why it could not be made. */
export type PickRuleWrite = { rule: PickRule } | { problem: "missing" | "name" };

interface Row extends Record<string, unknown> {
	id: number | string;
	name: string | null;
	kinds: unknown;
	preset: string | null;
	is_preset: boolean | null;
	revision: number | string | null;
	body: unknown;
}

const COLUMNS = "id, name, kinds, preset, is_preset, revision, body";

function jsonOf<T>(value: unknown, fallback: T): T {
	if (value === null || value === undefined) return fallback;
	if (typeof value === "string") {
		try {
			return JSON.parse(value) as T;
		} catch {
			return fallback;
		}
	}
	return value as T;
}

function viewOf(row: Row): PickRule {
	return {
		id: Number(row.id),
		name: String(row.name ?? ""),
		kinds: jsonOf<string[]>(row.kinds, []),
		preset_name: String(row.preset ?? ""),
		revision: Number(row.revision ?? 1),
		body: jsonOf<PickRulesBody>(row.body, {} as PickRulesBody),
	};
}

function isDuplicateName(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err);
	return /duplicate key value|unique constraint/i.test(message);
}

/**
 * The library-wide Pick rules sets. A set a title carries is a row of the same
 * table with a title_id, read by the Titles store; every query here leaves
 * those rows alone.
 */
export class PickRulesStore {
	constructor(private readonly db: Db) {}

	async list(): Promise<PickRule[]> {
		const rows = await this.db.query<Row>(`select ${COLUMNS} from pick_rules where title_id is null order by id`);
		return rows.map(viewOf);
	}

	async byId(id: number): Promise<PickRule | null> {
		const rows = await this.db.query<Row>(`select ${COLUMNS} from pick_rules where id = $1 and title_id is null`, [id]);
		const row = rows[0];
		return row ? viewOf(row) : null;
	}

	/** The set already carrying this name, whatever its case: two are one. */
	async byName(name: string): Promise<PickRule | null> {
		const rows = await this.db.query<Row>(`select ${COLUMNS} from pick_rules where title_id is null and lower(name) = lower($1) limit 1`, [name]);
		const row = rows[0];
		return row ? viewOf(row) : null;
	}

	async create(entry: { name: string; kinds: string[]; preset: string; body: PickRulesBody }): Promise<PickRuleWrite> {
		if (await this.byName(entry.name)) return { problem: "name" };
		try {
			const rows = await this.db.query<Row>(
				`insert into pick_rules (name, kinds, preset, is_preset, revision, body)
				 values ($1, $2::jsonb, $3, false, 1, $4::jsonb)
				 returning ${COLUMNS}`,
				[entry.name, JSON.stringify(entry.kinds), entry.preset, JSON.stringify(entry.body)],
			);
			const row = rows[0];
			return row ? { rule: viewOf(row) } : { problem: "missing" };
		} catch (err) {
			if (isDuplicateName(err)) return { problem: "name" };
			throw err;
		}
	}

	async update(id: number, entry: { name: string; kinds: string[]; body: PickRulesBody }): Promise<PickRuleWrite> {
		const existing = await this.byId(id);
		if (!existing) return { problem: "missing" };
		const clash = await this.byName(entry.name);
		if (clash && clash.id !== id) return { problem: "name" };
		try {
			const rows = await this.db.query<Row>(
				`update pick_rules
				 set name = $2, kinds = $3::jsonb, body = $4::jsonb, revision = revision + 1, updated_at = now()
				 where id = $1 and title_id is null
				 returning ${COLUMNS}`,
				[id, entry.name, JSON.stringify(entry.kinds), JSON.stringify(entry.body)],
			);
			const row = rows[0];
			return row ? { rule: viewOf(row) } : { problem: "missing" };
		} catch (err) {
			if (isDuplicateName(err)) return { problem: "name" };
			throw err;
		}
	}

	/** Removes one set; false when there was none to remove. */
	async remove(id: number): Promise<boolean> {
		const rows = await this.db.query<{ id: number | string }>("delete from pick_rules where id = $1 and title_id is null returning id", [id]);
		return rows.length > 0;
	}
}
