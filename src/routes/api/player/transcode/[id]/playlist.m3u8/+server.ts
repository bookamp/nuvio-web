import { error } from "@sveltejs/kit";
import { m } from "#lib/i18n/index.js";
import { transcodeStore } from "#lib/server/transcode.js";
import { buildHlsPlaylist } from "#lib/server/transcode-hls.js";
import { SERVER_TRANSCODE } from "#lib/services/index.js";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ params, url, locals }) => {
	if (!locals.services.get(SERVER_TRANSCODE)) {
		error(404, m.error_not_found());
	}
	if (!locals.session) {
		error(401, m.error_download_sign_in());
	}

	const session = transcodeStore.get(params.id, locals.session.accountKey);
	if (!session) {
		error(404, "Transcode session not found");
	}

	const rawAudio = Number(url.searchParams.get("audio") ?? "0");
	const audioIndex = Number.isInteger(rawAudio) && rawAudio >= 0 ? rawAudio : 0;

	const playlist = buildHlsPlaylist(session.info.duration, audioIndex);
	return new Response(playlist, {
		status: 200,
		headers: {
			"content-type": "application/vnd.apple.mpegurl",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		},
	});
};
