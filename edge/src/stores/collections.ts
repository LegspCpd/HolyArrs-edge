import type { Db } from "../db";

/** The longest a tag name may be, and how many a title may carry; a tag box keeps the same limits. */
export const MAX_TAG = 40;
export const MAX_TAGS = 20;

/** A tag as it is saved: lowercase, words joined by dashes, with no dashes at either end. */
export function cleanTag(raw: string): string {
	const one = raw
		.toLowerCase()
		.trim()
		.split(/\s+/)
		.join("-")
		.replace(/^[-,]+|[-,]+$/g, "");
	return [...one].slice(0, MAX_TAG).join("");
}

/** The distinct cleaned names of a list, in the order given, at most MAX_TAGS of them. */
export function cleanTags(raw: readonly unknown[]): string[] {
	const out: string[] = [];
	for (const value of raw) {
		if (typeof value !== "string") continue;
		const tag = cleanTag(value);
		if (!tag || out.includes(tag)) continue;
		if (out.length >= MAX_TAGS) break;
		out.push(tag);
	}
	return out;
}

export interface Collection {
	id: number;
	name: string;
	/** The TMDB collection id, or "" for one this deployment made by hand. */
	tmdb_id: string;
	sort_name: string;
	title_ids: number[];
}

export interface Tag {
	id: number;
	name: string;
	colour: string;
	/** How many titles carry it. */
	titles: number;
}

interface CollectionRow extends Record<string, unknown> {
	id: number | string;
	name: string;
	tmdb_id: string | null;
	sort_name: string | null;
	title_id: number | string | null;
}

interface TagRow extends Record<string, unknown> {
	id: number | string;
	name: string;
	colour: string | null;
	titles?: number | string;
}

const COLLECTION_SELECT = `select c.id, c.name, c.tmdb_id, c.sort_name, ct.title_id
	from collections c
	left join title_collections ct on ct.collection_id = c.id`;
const COLLECTION_ORDER = "order by lower(coalesce(nullif(c.sort_name, ''), c.name)), c.id, ct.title_id";

/** Groups the joined rows into one collection each, with its titles in id order. */
function grouped(rows: CollectionRow[]): Collection[] {
	const out: Collection[] = [];
	const by = new Map<number, Collection>();
	for (const row of rows) {
		const id = Number(row.id);
		let one = by.get(id);
		if (!one) {
			one = { id, name: row.name, tmdb_id: row.tmdb_id ?? "", sort_name: row.sort_name ?? "", title_ids: [] };
			by.set(id, one);
			out.push(one);
		}
		if (row.title_id !== null) one.title_ids.push(Number(row.title_id));
	}
	return out;
}

/** The collections a library groups its titles by, and what each one holds. */
export class CollectionsStore {
	constructor(private readonly db: Db) {}

	async list(): Promise<Collection[]> {
		return grouped(await this.db.query<CollectionRow>(`${COLLECTION_SELECT} ${COLLECTION_ORDER}`));
	}

	async byId(id: number): Promise<Collection | null> {
		const rows = await this.db.query<CollectionRow>(`${COLLECTION_SELECT} where c.id = $1 order by ct.title_id`, [id]);
		return grouped(rows)[0] ?? null;
	}

	/** Saves a collection by name, keeping what is already known about one with that name. */
	async save(entry: { name: string; tmdb_id: string; sort_name: string }): Promise<number> {
		const rows = await this.db.query<{ id: number | string }>(
			`insert into collections (name, tmdb_id, sort_name) values ($1, $2, $3)
			 on conflict (name) do update set
			   tmdb_id = case when excluded.tmdb_id <> '' then excluded.tmdb_id else collections.tmdb_id end,
			   sort_name = case when excluded.sort_name <> '' then excluded.sort_name else collections.sort_name end
			 returning id`,
			[entry.name, entry.tmdb_id, entry.sort_name],
		);
		return Number(rows[0]?.id ?? 0);
	}

	async remove(id: number): Promise<boolean> {
		const rows = await this.db.query<{ id: number | string }>("delete from collections where id = $1 returning id", [id]);
		return rows.length > 0;
	}

	/** Puts titles in a collection, leaving the ones already there; ids of titles this deployment does not have are left out. */
	async addTitles(collectionId: number, titleIds: number[]): Promise<void> {
		if (titleIds.length === 0) return;
		await this.db.query(
			`insert into title_collections (title_id, collection_id)
			 select t.id, $1 from titles t where t.id = any($2::bigint[])
			 on conflict do nothing`,
			[collectionId, titleIds],
		);
	}

	async removeTitles(collectionId: number, titleIds: number[]): Promise<void> {
		if (titleIds.length === 0) return;
		await this.db.query("delete from title_collections where collection_id = $1 and title_id = any($2::bigint[])", [collectionId, titleIds]);
	}
}

/** The tags a library labels its titles with, and each title's own list. */
export class TagsStore {
	constructor(private readonly db: Db) {}

	async list(): Promise<Tag[]> {
		const rows = await this.db.query<TagRow>(
			`select g.id, g.name, g.colour, count(tt.title_id) as titles
			 from tags g left join title_tags tt on tt.tag_id = g.id
			 group by g.id, g.name, g.colour
			 order by lower(g.name), g.id`,
		);
		return rows.map((row) => ({ id: Number(row.id), name: row.name, colour: row.colour ?? "", titles: Number(row.titles ?? 0) }));
	}

	/** Saves a tag by name; a name already saved keeps its row and takes the colour given. */
	async save(entry: { name: string; colour: string }): Promise<Tag> {
		const rows = await this.db.query<TagRow>(
			`insert into tags (name, colour) values ($1, $2)
			 on conflict (name) do update set colour = case when excluded.colour <> '' then excluded.colour else tags.colour end
			 returning id, name, colour`,
			[entry.name, entry.colour],
		);
		const row = rows[0];
		if (!row) return { id: 0, name: entry.name, colour: entry.colour, titles: 0 };
		const id = Number(row.id);
		return { id, name: row.name, colour: row.colour ?? "", titles: await this.count(id) };
	}

	async update(id: number, entry: { name: string | null; colour: string | null }): Promise<Tag | null> {
		const rows = await this.db.query<TagRow>(
			"update tags set name = coalesce($2, name), colour = coalesce($3, colour) where id = $1 returning id, name, colour",
			[id, entry.name, entry.colour],
		);
		const row = rows[0];
		if (!row) return null;
		return { id, name: row.name, colour: row.colour ?? "", titles: await this.count(id) };
	}

	async remove(id: number): Promise<boolean> {
		const rows = await this.db.query<{ id: number | string }>("delete from tags where id = $1 returning id", [id]);
		return rows.length > 0;
	}

	async count(id: number): Promise<number> {
		const rows = await this.db.query<{ n: number | string }>("select count(*) as n from title_tags where tag_id = $1", [id]);
		return Number(rows[0]?.n ?? 0);
	}

	/** The names on a title, alphabetically. */
	async forTitle(titleId: number): Promise<string[]> {
		const rows = await this.db.query<{ name: string }>(
			"select g.name from tags g join title_tags tt on tt.tag_id = g.id where tt.title_id = $1 order by lower(g.name), g.id",
			[titleId],
		);
		return rows.map((row) => row.name);
	}

	/** Sets a title's tags to exactly this list, making any tag it does not have yet. */
	async setTitleTags(titleId: number, names: string[]): Promise<string[]> {
		await this.db.query("delete from title_tags where title_id = $1", [titleId]);
		if (names.length > 0) {
			await this.db.query("insert into tags (name) select unnest($1::text[]) on conflict (name) do update set name = excluded.name", [names]);
			await this.db.query(
				`insert into title_tags (title_id, tag_id) select $1, g.id from tags g where g.name = any($2::text[]) on conflict do nothing`,
				[titleId, names],
			);
		}
		return this.forTitle(titleId);
	}
}
