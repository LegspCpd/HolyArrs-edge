import { createApp } from "./app";
import { neonDb } from "./db";

interface EventContext {
	request: Request;
	env?: Record<string, string | undefined>;
	params?: Record<string, string>;
	waitUntil?: (task: Promise<unknown>) => void;
}

let app: ((req: Request) => Promise<Response>) | null = null;

/** EdgeOne Makers Cloud Function entry: one catch-all route, every API path. */
export function onRequest(context: EventContext): Promise<Response> {
	const env = context.env ?? {};
	if (!app) {
		const url = env["DATABASE_URL"] ?? "";
		const secret = env["SESSION_SECRET"] ?? "";
		if (!url || !secret) {
			return Promise.resolve(
				new Response(JSON.stringify({ error: "DATABASE_URL and SESSION_SECRET must be set on the project" }), {
					status: 500,
					headers: { "content-type": "application/json; charset=utf-8" },
				}),
			);
		}
		app = createApp({
			db: neonDb(url),
			secret,
			cronSecret: env["CRON_SECRET"],
			version: env["APP_VERSION"],
			secureCookies: env["INSECURE_COOKIES"] !== "1",
		});
	}
	return app(context.request);
}

export default onRequest;
