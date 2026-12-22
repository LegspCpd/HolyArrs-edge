import type { Storage } from "./types";
import { BlobStorage } from "./blob";
import { OpenListStorage } from "./openlist";

export interface StorageEnv {
	STORAGE_DRIVER?: string;
	STORAGE_ROOT?: string;
	OPENLIST_URL?: string;
	OPENLIST_TOKEN?: string;
	OPENLIST_USERNAME?: string;
	OPENLIST_PASSWORD?: string;
	BLOB_STORE?: string;
}

/**
 * Picks the store from the project's environment. OpenList wins when both are
 * configured, because it is the one that can hold a library.
 */
export async function storageFromEnv(env: StorageEnv): Promise<Storage | null> {
	const root = env.STORAGE_ROOT ?? "holyarrs";
	const choice = (env.STORAGE_DRIVER ?? "").toLowerCase();
	if (choice === "blob" || (!choice && !env.OPENLIST_URL && env.BLOB_STORE)) {
		return openBlob(env.BLOB_STORE ?? "holyarrs", root);
	}
	if (env.OPENLIST_URL || choice === "openlist") {
		if (!env.OPENLIST_URL) return null;
		return new OpenListStorage({
			url: env.OPENLIST_URL,
			token: env.OPENLIST_TOKEN,
			username: env.OPENLIST_USERNAME,
			password: env.OPENLIST_PASSWORD,
			root,
		});
	}
	return null;
}

/** Loads the platform SDK only when Blob is the store, so tests and OpenList deploys never need it. */
export async function openBlob(namespace: string, root: string): Promise<Storage> {
	const mod = (await import("@edgeone/pages-blob").catch(() => null)) as { getStore?: (name: string) => unknown } | null;
	if (!mod?.getStore) throw new Error("the EdgeOne Blob SDK is not installed; run npm install");
	return new BlobStorage(mod.getStore(namespace) as ConstructorParameters<typeof BlobStorage>[0], root);
}

export * from "./types";
export { BlobStorage } from "./blob";
export { OpenListStorage } from "./openlist";
