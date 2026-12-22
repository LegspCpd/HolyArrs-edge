import test from "node:test";
import assert from "node:assert/strict";

import { LADDER, MUSIC_LADDER, PRESETS, goodEveryday, fourK, musicSizes, stepWord, rankStep, allowedSteps, stopsAt, stepsEdited, isMusicRules, refuse, score } from "../dist/lib.mjs";

test("the shipped presets are the ones the app ships", () => {
	const standard = goodEveryday();
	assert.equal(standard.steps.length, LADDER.length);
	assert.deepEqual(allowedSteps(standard), ["720p_tv", "720p_web", "720p_bluray", "1080p_tv", "1080p_web", "1080p_bluray"]);
	assert.equal(standard.good_enough_at, "1080p_web");
	assert.equal(standard.order, "quality_then_points");
	assert.equal(standard.upgrade_min_points, 10);
	assert.deepEqual(standard.never.slice(-2), ["cam", "telesync"]);

	assert.deepEqual(allowedSteps(fourK()), ["2160p_web", "2160p_bluray", "2160p_remux"]);
	assert.deepEqual(Object.keys(PRESETS), ["Standard", "Lite", "Best", "4K", "Lossless first", "Lossy 320 or V0", "Any music"]);
	assert.ok(isMusicRules(PRESETS["Any music"]()));
	assert.equal(isMusicRules(standard), false);
	assert.equal(Object.keys(musicSizes()).length, MUSIC_LADDER.length);
});

test("stops-at is the lowest allowed step that ranks at least as high as good enough", () => {
	// The lowest allowed step that ranks at least as high as good enough: the
	// step itself here, because it is allowed.
	assert.equal(stopsAt(goodEveryday()), "1080p_web");
	const tight = goodEveryday();
	tight.steps = tight.steps.map((step) => ({ ...step, allowed: step.quality === "1080p_web" || step.quality === "1080p_bluray" }));
	tight.good_enough_at = "1080p_web";
	assert.equal(stopsAt(tight), "1080p_web");
});

test("equal steps rank as their best member", () => {
	const body = goodEveryday();
	body.equal_steps = [["720p_web", "1080p_tv"]];
	const web = body.steps.findIndex((step) => step.quality === "720p_web");
	const tv = body.steps.findIndex((step) => step.quality === "1080p_tv");
	assert.equal(rankStep(body, web), tv);
	assert.ok(rankStep(body, web) > web);
});

test("a set whose steps moved on counts as edited", () => {
	const body = goodEveryday();
	assert.equal(stepsEdited("Standard", true, body), false);
	body.steps = body.steps.map((step) => ({ ...step, allowed: step.quality === "2160p_web" }));
	assert.equal(stepsEdited("Standard", true, body), true);
	assert.equal(stepsEdited("Standard", false, body), false);
	assert.equal(stepsEdited("Unknown", true, body), false);
});

test("steps read as words", () => {
	assert.equal(stepWord("1080p_bluray"), "1080p Blu-ray");
	assert.equal(stepWord("lossless_hires"), "Lossless hi-res");
	assert.equal(stepWord("something_else"), "something_else");
});

test("the rules refuse what they say they refuse", () => {
	const body = goodEveryday();
	const base = { title: "Film.2024.1080p.WEB-DL", step: "1080p_web", protocol: "torrent", size: 2 * 1024 ** 3, runtime_minutes: 100, traits: ["hevc"], group: "GRP" };
	assert.equal(refuse(body, base).ok, true);

	assert.match(refuse(body, { ...base, step: "2160p_remux" }).reason, /do not take/);
	assert.match(refuse(body, { ...base, step: "not_a_step" }).reason, /not on the ladder/);
	assert.match(refuse(body, { ...base, traits: ["hevc", "cam"] }).reason, /never take a cam/);
	assert.match(refuse(body, { ...base, size: 10 ** 8 }).reason, /smaller than the rules allow/);
	assert.match(refuse(body, { ...base, size: 100 * 1024 ** 3 }).reason, /bigger than the rules allow/);

	const strict = goodEveryday();
	strict.must_have = ["web_dl"];
	strict.blocked_groups = ["BadGrp"];
	assert.match(refuse(strict, base).reason, /need a web dl/);
	assert.match(refuse(strict, { ...base, traits: ["web_dl"], group: "badgrp" }).reason, /is blocked/);
	assert.equal(refuse(strict, { ...base, traits: ["web_dl"], group: "GRP" }).ok, true);
});

test("a higher step beats points, and points settle the same step", () => {
	const body = goodEveryday();
	const small = { title: "a", step: "720p_web", protocol: "torrent", size: 2 * 1024 ** 3, runtime_minutes: 100, traits: ["hevc"], group: "G" };
	const big = { ...small, step: "1080p_web" };
	assert.ok(score(body, big) > score(body, small));
	const plain = { ...small, traits: [] };
	const hevc = { ...small, traits: ["hevc"] };
	assert.ok(score(body, hevc) > score(body, plain));
	assert.ok(score(body, { ...small, traits: ["upscaled"] }) < score(body, plain));
});

test("equal steps and the order setting decide the winner", () => {
	const body = goodEveryday();
	body.equal_steps = [["720p_web", "1080p_tv"]];
	const base = { title: "a", protocol: "torrent", size: 2 * 1024 ** 3, runtime_minutes: 100, group: "G" };
	const webWithHevc = { ...base, step: "720p_web", traits: ["hevc"] };
	const tvPlain = { ...base, step: "1080p_tv", traits: [] };
	assert.ok(score(body, webWithHevc) > score(body, tvPlain), "equal steps let the points decide");

	const pointsFirst = { ...body, order: "points_then_quality" };
	assert.ok(score(pointsFirst, webWithHevc) > score(pointsFirst, tvPlain));
});

test("a per-minute size band waits for the runtime instead of refusing every file", () => {
	const body = goodEveryday();
	const base = { title: "a", step: "1080p_web", protocol: "torrent", size: 2 * 1024 ** 3, traits: [], group: "G" };
	assert.equal(refuse(body, base).ok, true, "a 2 GB release with no runtime is not refused");
	assert.equal(refuse(body, { ...base, runtime_minutes: 20 }).ok, false, "the same file for 20 minutes is too big");
});
