import { error } from "@sveltejs/kit";
import { m } from "#lib/i18n/index.js";
import { transcodeStore } from "#lib/server/transcode.js";
import {
	getActiveHlsMode,
	HLS_SEGMENT_SECONDS,
} from "#lib/server/transcode-hls.js";
import { buildHlsSubtitlePlaylist } from "#lib/server/transcode-hls-subtitles.js";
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

	const addonMatch = /^addon-(\d+)\.m3u8$/.exec(params.track);
	if (addonMatch) {
		const entry = session.addonSubtitles?.get(addonMatch[1]);
		if (!entry) {
			error(404, "Subtitle track not found");
		}
		const playlist = buildHlsSubtitlePlaylist({
			durationSeconds: session.info.duration,
			segmentSeconds: HLS_SEGMENT_SECONDS,
			trackPath: `addon-${entry.id}`,
			singleFile: true,
		});
		return new Response(playlist, {
			status: 200,
			headers: {
				"content-type": "application/vnd.apple.mpegurl",
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
			},
		});
	}

	const embMatch = /^emb-(\d+)\.m3u8$/.exec(params.track);
	if (embMatch) {
		const trackId = Number(embMatch[1]);
		const exists = (session.info.subtitleTracks ?? []).some(
			(track) => track.id === trackId,
		);
		if (!exists) {
			error(404, "Subtitle track not found");
		}
		const rawAudio = Number(url.searchParams.get("audio") ?? "0");
		const audioIndex =
			Number.isInteger(rawAudio) && rawAudio >= 0 ? rawAudio : 0;
		const mode =
			url.searchParams.get("mode") ??
			session.hlsMode ??
			getActiveHlsMode(session);
		const playlist = buildHlsSubtitlePlaylist({
			durationSeconds: session.info.duration,
			segmentSeconds: HLS_SEGMENT_SECONDS,
			trackPath: `emb-${trackId}`,
			singleFile: false,
			query: `audio=${audioIndex}&mode=${mode}`,
		});
		return new Response(playlist, {
			status: 200,
			headers: {
				"content-type": "application/vnd.apple.mpegurl",
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
			},
		});
	}

	error(400, "Invalid subtitle playlist");
};
