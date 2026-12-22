import test from "node:test";
import assert from "node:assert/strict";

import { targetPath, isJunk, isSidecar, isVideo } from "../dist/lib.mjs";
import { planImport, applyImport } from "../dist/lib.mjs";
import { createApp, stubDb } from "../dist/lib.mjs";

/** A store whose listing is fixed and whose moves are written down. */
function fakeStore(files) {
	const moves = [];
	const made = [];
	return {
		moves,
		made,
		kind: "openlist",
		root: "holyarrs",
		async list(prefix) {
			return files.filter((file) => file.key.startsWith(`${prefix}/`) || file.key === prefix).map((file) => ({
				key: file.key,
				name: file.key.split("/").pop() ?? "",
				size: file.size ?? 0,
				modified: "",
				dir: Boolean(file.dir),
			}));
		},
		async stat(key) {
			return files.find((file) => file.key === key) ?? null;
		},
		async put() {},
		async get() {
			return new Response("");
		},
		async del() {},
		async move(from, to) {
			moves.push({ from, to });
		},
		async mkdir(key) {
			made.push(key);
		},
	};
}

test("a film is placed under its own folder with its quality in the name", () => {
	assert.equal(
		targetPath({ kind: "movie", name: "Arrival", year: 2016, step: "1080p_bluray", extension: "mkv", perTitleFolder: true }),
		"Arrival (2016)/Arrival (2016) [1080p Blu-ray].mkv",
	);
	assert.equal(targetPath({ kind: "movie", name: "Arrival: Part 2", year: 2016, extension: ".MKV", perTitleFolder: false }), "Arrival Part 2 (2016).mkv");
	assert.equal(
		targetPath({ kind: "tv", name: "Severance", season: 2, episode: 3, episodeTitle: "Who Is Alive?", step: "1080p_web", extension: "mkv", perTitleFolder: true }),
		"Severance/Season 02/Severance - S02E03 - Who Is Alive [1080p web].mkv",
	);
});

test("a release's own files are told apart from junk", () => {
	assert.equal(isVideo("Arrival.2016.mkv"), true);
	assert.equal(isVideo("Arrival.2016.nfo"), false);
	assert.equal(isSidecar("Arrival.2016.en.srt"), true);
	for (const junk of ["sample.mkv", "Arrival-sample.mkv", "readme.txt", "movie.nfo", "setup.exe", ".DS_Store", "poster.jpg"]) {
		assert.equal(isJunk(junk), true, junk);
	}
	assert.equal(isJunk("Arrival.2016.1080p.mkv"), false);
});

test("a plan takes the biggest video and the subtitles beside it", async () => {
	const store = fakeStore([
		{ key: "downloads/Arrival.2016.1080p/Sample/arrival-sample.mkv", size: 5_000_000 },
		{ key: "downloads/Arrival.2016.1080p/Arrival.2016.1080p.BluRay.x264.mkv", size: 8_000_000_000 },
		{ key: "downloads/Arrival.2016.1080p/Arrival.2016.1080p.BluRay.x264.en.srt", size: 40_000 },
		{ key: "downloads/Arrival.2016.1080p/movie.nfo", size: 2_000 },
	]);
	const plan = await planImport({
		storage: store,
		folder: "downloads/Arrival.2016.1080p",
		naming: { kind: "movie", name: "Arrival", year: 2016, step: "1080p_bluray", extension: "mkv", perTitleFolder: true },
	});

	assert.equal(plan.steps.length, 2);
	const video = plan.steps.find((step) => step.role === "video");
	assert.equal(video.from, "downloads/Arrival.2016.1080p/Arrival.2016.1080p.BluRay.x264.mkv");
	assert.equal(video.to, "library/Arrival (2016)/Arrival (2016) [1080p Blu-ray].mkv");
	const subtitle = plan.steps.find((step) => step.role === "subtitle");
	assert.equal(subtitle.to, "library/Arrival (2016)/Arrival.2016.1080p.BluRay.x264.en.srt");
	assert.ok(plan.skipped.some((entry) => entry.reason === "junk"));
});

test("a folder with only a subfolder is looked into one level", async () => {
	const store = fakeStore([
		{ key: "downloads/Release/Arrival.2016", dir: true },
		{ key: "downloads/Release/Arrival.2016/Arrival.mkv", size: 1_000 },
		{ key: "downloads/Release/Arrival.2016/readme.txt", size: 10 },
	]);
	const plan = await planImport({
		storage: store,
		folder: "downloads/Release",
		naming: { kind: "movie", name: "Arrival", year: 2016, extension: "mkv", perTitleFolder: true },
	});
	assert.equal(plan.steps.length, 1);
	assert.equal(plan.steps[0].from, "downloads/Release/Arrival.2016/Arrival.mkv");
});

test("an import applies the plan and makes the folder it needs", async () => {
	const store = fakeStore([{ key: "downloads/X/film.mkv", size: 100 }]);
	const plan = await planImport({
		storage: store,
		folder: "downloads/X",
		naming: { kind: "movie", name: "Film", year: 2024, extension: "mkv", perTitleFolder: true },
	});
	const done = await applyImport(store, plan);
	assert.deepEqual(done.failed, []);
	assert.equal(done.moved.length, 1);
	assert.deepEqual(store.moves[0], { from: "downloads/X/film.mkv", to: "library/Film (2024)/Film (2024).mkv" });
	assert.deepEqual(store.made, ["library/Film (2024)"]);
});

test("an import that finds no video says so instead of moving anything", async () => {
	const store = fakeStore([{ key: "downloads/Y/readme.txt", size: 10 }]);
	const plan = await planImport({ storage: store, folder: "downloads/Y", naming: { kind: "movie", name: "Film", extension: "mkv", perTitleFolder: true } });
	assert.equal(plan.steps.length, 0);
	assert.equal(plan.skipped.length, 1);
});

test("the import routes need a store and the owner", async () => {
	const bare = createApp({ db: stubDb(), secret: "s" });
	assert.equal((await bare(new Request("http://edge.test/api/v1/library/files"))).status, 404, "no store, no routes");

	const store = fakeStore([{ key: "downloads/X/film.mkv", size: 100 }]);
	const app = createApp({ db: stubDb(), secret: "s", storage: store });
	assert.equal((await app(new Request("http://edge.test/api/v1/library/files"))).status, 401);
	assert.equal((await app(new Request("http://edge.test/api/v1/imports/plan", { method: "POST" }))).status, 401);
});

test("a release that arrived as a zip is opened, then read like any other", async () => {
	const { readFileSync } = await import("node:fs");
	const { fileURLToPath } = await import("node:url");
	const zip = new Uint8Array(readFileSync(fileURLToPath(new URL("./fixtures/release.zip", import.meta.url))));

	const written = new Map();
	const storage = {
		kind: "openlist",
		root: "holyarrs",
		async list(prefix) {
			const seen = [...written.keys()].filter((key) => key.startsWith(`${prefix}/`) && !key.slice(prefix.length + 1).includes("/"));
			return seen.map((key) => ({ key, name: key.split("/").pop() ?? "", size: written.get(key)?.length ?? 0, modified: "", dir: false }));
		},
		async stat() {
			return null;
		},
		async put(key, body) {
			written.set(key, new Uint8Array(body));
		},
		async get() {
			return new Response(zip);
		},
		async del() {},
		async move() {},
		async mkdir() {},
	};
	// The archive itself sits in the download folder, as a release that came packed does.
	written.set("downloads/Release/release.zip", zip);

	const plan = await planImport({
		storage,
		folder: "downloads/Release",
		naming: { kind: "movie", name: "Arrival", year: 2016, extension: "mkv", perTitleFolder: true },
	});

	assert.equal(plan.steps.filter((step) => step.role === "video").length, 1, "the film inside the zip became the release");
	assert.match(plan.steps[0].from, /Arrival\.2016\.1080p\.BluRay\.x264\.mkv$/);
	assert.ok([...written.keys()].some((key) => key.endsWith("en.srt")), "the subtitle came out too");
	assert.ok(![...written.keys()].some((key) => key.endsWith("readme.txt")), "junk stayed out");
});
