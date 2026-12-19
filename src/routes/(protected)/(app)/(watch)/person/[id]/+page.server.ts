import { getAddonClient } from "#lib/addons/server.js";
import { getLocale } from "#lib/i18n/index.js";
import { pinnedFetch } from "#lib/server/safe-fetch.js";
import { CACHE } from "#lib/services/index.js";
import { pullPersonDetail } from "#lib/watch/person-data.js";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = ({ params, url, locals, parent }) => {
	const id = params.id;
	const hintName = url.searchParams.get("name")?.trim() || null;
	const preferCrew = url.searchParams.get("preferCrew") === "1";

	const addonsAndShell = Promise.all([
		getAddonClient().catch(() => null),
		parent().catch(() => null),
	]);

	const personStatus = addonsAndShell.then(([addons, shell]) => ({
		tmdbConfigured: Boolean(shell?.ui?.tmdbApiKey?.trim()),
		hasPersonAddon: Boolean(
			addons?.registry.hasMetaProvider("person", "tmdb:1"),
		),
	}));

	const person = addonsAndShell
		.then(([addons, shell]) =>
			pullPersonDetail({
				id,
				hintName,
				preferCrew,
				deps: {
					client: addons?.client ?? null,
					cache: locals.services.get(CACHE),
					fetchImpl: pinnedFetch,
					tmdbApiKey: shell?.ui?.tmdbApiKey?.trim() ?? "",
					language: getLocale(),
				},
			}),
		)
		.catch(() => null);

	return {
		id,
		hintName,
		preferCrew,
		person,
		personStatus,
	};
};
