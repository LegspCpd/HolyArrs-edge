import { createApp } from "./app";
import { neonDb } from "./db";
import { storageFromEnv } from "./storage";

interface EventContext {
	request: Request;
	env?: Record<string, string | undefined>;
	params?: Record<string, string>;
	waitUntil?: (task: Promise<unknown>) => void;
}

type Handler = (req: Request) => Promise<Response>;

let app: Promise<Handler> | null = null;

function missing(what: string): Handler {
	return () =>
		Promise.resolve(
			new Response(JSON.stringify({ error: `${what} must be set on the project` }), {
				status: 500,
				headers: { "content-type": "application/json; charset=utf-8" },
			}),
		);
}

/** EdgeOne Makers Cloud Function entry: one catch-all route, every API path. */
export function onRequest(context: EventContext): Promise<Response> {
	const env = context.env ?? {};
	app ??= (async () => {
		const databaseUrl = env["DATABASE_URL"] ?? "";
		const secret = env["SESSION_SECRET"] ?? "";
		if (!databaseUrl) return missing("DATABASE_URL");
		if (!secret) return missing("SESSION_SECRET");
		// A store that is down must not take the app down: the rest of the API
		// works, and the store routes answer with the store's own error.
		const storage = await storageFromEnv(env).catch(() => null);
		return createApp({
			db: neonDb(databaseUrl),
			secret,
			version: env["APP_VERSION"],
			secureCookies: env["INSECURE_COOKIES"] !== "1",
			...(env["HOLYARRS_ARR_API_KEY"] ? { arrApiKey: env["HOLYARRS_ARR_API_KEY"] } : {}),
			storage: storage ?? undefined,
		});
	})();
	return app.then((handler) => handler(context.request));
}

export default onRequest;
