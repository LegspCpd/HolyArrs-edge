import type { Router } from "../router";
import { fail, json, readJson, str } from "../http";
import type { Db } from "../db";
import { cardById, cards } from "../catalogs";
import type { Card } from "../sources/card";
import { grab } from "../grab";
import { goodEveryday, type PickRulesBody } from "../mediafiles/rules";
import { clientFor, DownloadError } from "../downloads/clients";
import { DownloadersStore } from "../stores/downloaders";
import { knownKind, TitlesStore } from "../stores/titles";
import { open } from "../secrets";

export type GrabGuard = (req: Request) => Promise<Response | null>;

function number(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Titles and one grab: search the site cards, let the rules choose, send the
 * winner to a Downloader, keep the row. The rules come from the title when one
 * is saved, and are the default set otherwise.
 */
export function registerGrabRoutes(router: Router, db: Db, secret: string, guard: GrabGuard, options: { fetchImpl?: typeof fetch } = {}): void {
	const titles = new TitlesStore(db);
	const downloaders = new DownloadersStore(db);
	const route = (handler: (req: Request, params: Record<string, string>) => Promise<Response>) => async (req: Request, params: Record<string, string>) => {
		const refused = await guard(req);
		if (refused) return refused;
		try {
			return await handler(req, params);
		} catch (err) {
			if (err instanceof DownloadError) return fail(err.status, err.message);
			return fail(500, "the grab failed");
		}
	};

	router.get(
		"/api/v1/titles",
		route(async () => json({ titles: await titles.list() })),
	);

	router.post(
		"/api/v1/titles",
		route(async (req) => {
			const body = await readJson(req);
			const kind = str(body?.["kind"]).toLowerCase() || "movie";
			if (!knownKind(kind)) return fail(400, "kind is movie, tv or music");
			const name = str(body?.["name"]).trim();
			if (!name) return fail(400, "say what the title is called");
			const id = await titles.create({
				kind,
				name,
				year: number(body?.["year"]) ?? null,
				imdb: str(body?.["imdb"]),
				tmdb: str(body?.["tmdb"]),
				tvdb: str(body?.["tvdb"]),
			});
			return json({ id }, 201);
		}),
	);

	router.post(
		"/api/v1/grab",
		route(async (req) => {
			const body = await readJson(req);
			if (!body) return fail(400, "send json");

			// The title: a saved one, or one made just for this grab.
			let title = null;
			const titleId = number(body["title_id"]);
			if (titleId) title = await titles.byId(titleId);
			if (!title) {
				const imdb = str(body["imdb"]);
				if (imdb) title = await titles.byImdb(imdb);
			}
			if (!title) {
				const name = str(body["name"]).trim();
				if (!name) return fail(400, "say which title to grab: title_id, imdb or name");
				title = { id: 0, kind: str(body["kind"]).toLowerCase() || "movie", name, year: number(body["year"]) ?? null, imdb: str(body["imdb"]), tmdb: str(body["tmdb"]), tvdb: str(body["tvdb"]) };
			}
			if (!knownKind(title.kind)) return fail(400, "kind is movie, tv or music");

			const downloaderId = number(body["downloader_id"]);
			if (!downloaderId) return fail(400, "say which downloader to send it to");
			const downloader = await downloaders.record(downloaderId);
			if (!downloader) return fail(404, "no such Downloader");

			let rules = goodEveryday();
			if (title.id) {
				const saved = await titles.rulesFor(title.id);
				if (saved && saved.body) rules = saved.body as PickRulesBody;
			}
			if (body["rules"] && typeof body["rules"] === "object") rules = body["rules"] as PickRulesBody;

			const wanted = Array.isArray(body["card_ids"]) ? (body["card_ids"] as unknown[]).map((entry) => String(entry)) : null;
			const picked: Card[] = wanted
				? wanted.map((id) => cardById(id)).filter((card): card is Card => card !== null)
				: cards().filter((card) => card.kinds.includes(title.kind));
			if (picked.length === 0) return fail(400, "no site cards take that kind");

			const client = clientFor({ ...downloader, password: open(downloader.password, secret) }, options);
			const outcome = await grab({
				cards: picked,
				rules,
				query: {
					text: str(body["text"]).trim() || [title.name, title.year ? String(title.year) : ""].filter(Boolean).join(" "),
					imdb: title.imdb,
					season: number(body["season"]),
					episode: number(body["episode"]),
					kind: title.kind,
				},
				add: async (choice) => {
					await client.add({ link: choice.link, name: choice.title, category: downloader.category });
					await downloaders.noteGrab({ downloaderId, clientId: "", title: choice.title, link: choice.link, category: downloader.category, size: choice.size });
				},
				fetchImpl: options.fetchImpl,
			});

			return json({ title, grabbed: outcome.grabbed, considered: outcome.considered.slice(0, 50), reasons: outcome.reasons });
		}),
	);
}
