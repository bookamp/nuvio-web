import { error } from "@sveltejs/kit";
import { m } from "#lib/i18n/index.js";
import { transcodeStore } from "#lib/server/transcode.js";
import { resolveHlsMode } from "#lib/server/transcode-hls.js";
import { buildHlsMasterPlaylist } from "#lib/server/transcode-hls-subtitles.js";
import { LOGGER, SERVER_TRANSCODE } from "#lib/services/index.js";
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
	const activeSubId = url.searchParams.get("sub");
	const startSeconds = url.searchParams.has("start")
		? Math.max(0, Number(url.searchParams.get("start")) || 0)
		: (session.initialStartAt ?? 0);
	const mode = resolveHlsMode(
		session,
		startSeconds,
		url.searchParams.get("mode"),
	);
	session.hlsMode = mode;

	const playlist = buildHlsMasterPlaylist({
		audioIndex,
		activeSubId,
		mode,
		videoCodec: session.info.videoCodec,
		embeddedSubtitles: session.info.subtitleTracks,
		addonSubtitles: [...(session.addonSubtitles?.values() ?? [])],
	});
	locals.services.get(LOGGER).info("hls playlist served", {
		sessionId: session.id,
		mode,
		audioIndex,
		activeSubId,
		embeddedSubs: session.info.subtitleTracks?.length ?? 0,
		addonSubs: session.addonSubtitles?.size ?? 0,
	});
	return new Response(playlist, {
		status: 200,
		headers: {
			"content-type": "application/vnd.apple.mpegurl",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		},
	});
};
