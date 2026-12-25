#!/usr/bin/env bun
/**
 * Drift check and sync for the official Nuvio avatar catalog.
 *
 * Fetches `POST /rest/v1/rpc/get_avatar_catalog` from `https://api.nuvio.tv`,
 * compares the committed catalog metadata and PNG assets in
 * `src/lib/backend/official-avatars.json` and `src/lib/backend/avatar-assets/`,
 * and refreshes them when `--update` is passed.
 */
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
	NUVIO_BASE_URL,
	NUVIO_PUBLISHABLE_KEY,
} from "../src/lib/nuvio/client.ts";
import type { AvatarCatalogEntry } from "../src/lib/nuvio/types.ts";

export const AVATAR_CATALOG_PATH = fileURLToPath(
	new URL("../src/lib/backend/official-avatars.json", import.meta.url),
);
export const AVATAR_ASSETS_DIR = fileURLToPath(
	new URL("../src/lib/backend/avatar-assets", import.meta.url),
);

function isSafeStoragePath(storagePath: string): boolean {
	if (
		!storagePath ||
		storagePath.startsWith("/") ||
		storagePath.includes("\\") ||
		storagePath.includes("..")
	) {
		return false;
	}
	return /^[a-zA-Z0-9._/-]+$/.test(storagePath);
}

function normalizeCatalog(entries: AvatarCatalogEntry[]): AvatarCatalogEntry[] {
	return entries
		.filter((entry) => entry.is_active && isSafeStoragePath(entry.storage_path))
		.map((entry) => ({
			id: entry.id,
			display_name: entry.display_name,
			storage_path: entry.storage_path,
			category: entry.category,
			sort_order: entry.sort_order,
			is_active: entry.is_active,
			bg_color: entry.bg_color,
			created_at: entry.created_at,
		}))
		.sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
}

function listFilesRecursive(dir: string): string[] {
	if (!existsSync(dir)) {
		return [];
	}
	const found: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			found.push(...listFilesRecursive(full));
		} else if (entry.isFile()) {
			found.push(full);
		}
	}
	return found;
}

async function fetchRemoteCatalog(): Promise<AvatarCatalogEntry[]> {
	const response = await fetch(
		`${NUVIO_BASE_URL}/rest/v1/rpc/get_avatar_catalog`,
		{
			method: "POST",
			headers: {
				apikey: NUVIO_PUBLISHABLE_KEY,
				"content-type": "application/json",
			},
			body: "{}",
		},
	);
	if (!response.ok) {
		throw new Error(
			`Failed to fetch Nuvio avatar catalog: ${response.status} ${response.statusText}`,
		);
	}
	const data = (await response.json()) as AvatarCatalogEntry[];
	return normalizeCatalog(data);
}

async function downloadAvatar(storagePath: string): Promise<Uint8Array> {
	const url = `${NUVIO_BASE_URL}/storage/v1/object/public/avatars/${storagePath}`;
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(
			`Failed to fetch avatar ${storagePath}: ${response.status} ${response.statusText}`,
		);
	}
	return new Uint8Array(await response.arrayBuffer());
}

/**
 * Checks or updates the committed Nuvio avatar catalog and PNG assets.
 * Returns `true` when in sync (or updated), `false` when drifted in check mode.
 */
export async function checkOrSyncAvatars(
	shouldUpdate: boolean,
): Promise<boolean> {
	const remote = await fetchRemoteCatalog();
	const formatted = `${JSON.stringify(remote, null, "\t")}\n`;

	if (shouldUpdate) {
		mkdirSync(AVATAR_ASSETS_DIR, { recursive: true });
		writeFileSync(AVATAR_CATALOG_PATH, formatted);

		const wanted = new Set<string>();
		let updatedFiles = 0;
		for (const entry of remote) {
			wanted.add(entry.storage_path);
			const target = join(AVATAR_ASSETS_DIR, entry.storage_path);
			const bytes = await downloadAvatar(entry.storage_path);
			const existing = existsSync(target) ? readFileSync(target) : null;
			if (!(existing && Buffer.from(existing).equals(Buffer.from(bytes)))) {
				mkdirSync(dirname(target), { recursive: true });
				writeFileSync(target, bytes);
				updatedFiles += 1;
			}
		}

		for (const file of listFilesRecursive(AVATAR_ASSETS_DIR)) {
			const rel = relative(AVATAR_ASSETS_DIR, file).replace(/\\/g, "/");
			if (!wanted.has(rel)) {
				rmSync(file, { force: true });
			}
		}

		console.log(
			`Nuvio avatar catalog updated (${remote.length} avatars, ${updatedFiles} PNG files written).`,
		);
		return true;
	}

	if (!existsSync(AVATAR_CATALOG_PATH)) {
		console.error(
			"Missing src/lib/backend/official-avatars.json. Run `bun run nuvio:check:accept`.",
		);
		return false;
	}

	const committed = readFileSync(AVATAR_CATALOG_PATH, "utf8");
	if (committed !== formatted) {
		console.error(
			"Nuvio avatar catalog changed upstream. Run `bun run nuvio:check:accept` to sync.",
		);
		return false;
	}

	for (const entry of remote) {
		const target = join(AVATAR_ASSETS_DIR, entry.storage_path);
		if (!existsSync(target)) {
			console.error(
				`Missing avatar asset ${entry.storage_path}. Run \`bun run nuvio:check:accept\`.`,
			);
			return false;
		}
	}

	console.log(`Nuvio avatar catalog unchanged (${remote.length} avatars).`);
	return true;
}

if (import.meta.main) {
	const shouldUpdate = process.argv.includes("--update");
	const ok = await checkOrSyncAvatars(shouldUpdate);
	process.exit(ok ? 0 : 1);
}
