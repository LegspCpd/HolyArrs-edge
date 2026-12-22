// Builds everything an EdgeOne Makers deployment needs:
//  1. the official web app, unchanged, into app/frontend/dist (what the platform serves)
//  2. cloud-functions/api/[[default]].js, one self-contained Node module holding the whole API
//  3. edge/dist/*.mjs, ESM bundles the unit tests import
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32" });

run(process.execPath, ["edge/scripts/gen-migrations.mjs"]);

// The translations ride along as static files: a language is installed without
// asking anything outside this deployment.
const languages = join("edge", "assets", "languages");
if (existsSync(languages)) {
	cpSync(languages, join("app", "frontend", "static", "languages"), { recursive: true });
	console.log(`build: ${readdirSync(languages).filter((name) => name.endsWith(".json")).length} language packs copied`);
}

const skipWeb = process.argv.includes("--skip-web");
if (skipWeb) {
	console.log("build: skipping the web app");
} else {
	run(npm, ["--prefix", "app/frontend", "run", "build"]);
	if (!existsSync("app/frontend/dist/index.html")) {
		console.error("build: app/frontend/dist/index.html is missing; the web build did not run");
		process.exit(1);
	}
}

const shared = { bundle: true, format: "esm", platform: "node", target: "node20", legalComments: "none", logLevel: "warning" };

await build({
	...shared,
	entryPoints: ["edge/src/entry.ts"],
	outfile: "cloud-functions/api/[[default]].js",
	banner: { js: "// Built by edge/scripts/build.mjs. Do not edit." },
});

await build({
	...shared,
	entryPoints: ["edge/src/index.ts"],
	outfile: "edge/dist/lib.mjs",
});

await build({
	...shared,
	entryPoints: ["edge/src/entry.ts"],
	outfile: "edge/dist/entry.mjs",
});

console.log("build: cloud-functions/api/[[default]].js and edge/dist/*.mjs are ready");
