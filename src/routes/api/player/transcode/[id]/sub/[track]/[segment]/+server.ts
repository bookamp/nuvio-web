import { error } from "@sveltejs/kit";
import { m } from "#lib/i18n/index.js";
import {
	type TranscodeSessionEntry,
	transcodeStore,
} from "#lib/server/transcode.js";
import {
	getActiveHlsMode,
	type HlsMode,
	readHlsEmbeddedSubtitleSegment,
} from "#lib/server/transcode-hls.js";
import {
	HLS_MPEGTS_START_PTS,
	normalizeHlsWebVtt,
} from "#lib/server/transcode-hls-subtitles.js";
import { LOGGER, SERVER_TRANSCODE } from "#lib/services/index.js";
import type { RequestHandler } from "./$types";

const VTT_HEADERS = {
	"content-type": "text/vtt; charset=utf-8",
	"cache-control": "no-store",
	"x-content-type-options": "nosniff",
};

function resolveRequestedMode(
	url: URL,
	session: TranscodeSessionEntry,
): HlsMode {
	const modeParam = url.searchParams.get("mode");
	if (modeParam === "fmp4" || modeParam === "ts") {
		return modeParam;
	}
	return session.hlsMode ?? getActiveHlsMode(session);
}

async function serveEmbeddedSubtitle(input: {
	session: TranscodeSessionEntry;
	subtitleId: number;
	mode: HlsMode;
	audioIndex: number;
	segmentIndex: number;
	signal: AbortSignal;
	logger: ReturnType<App.Locals["services"]["get"]>;
}): Promise<Response> {
	try {
		const vtt = await readHlsEmbeddedSubtitleSegment(input.session, {
			subtitleId: input.subtitleId,
			mode: input.mode,
			audioIndex: input.audioIndex,
			segmentIndex: input.segmentIndex,
			signal: input.signal,
			onStart: (info) => {
				input.logger.info("hls ffmpeg runner started (subtitle)", {
					sessionId: input.session.id,
					subtitleId: input.subtitleId,
					...info,
				});
			},
			onError: (message) => {
				input.logger.warn("ffmpeg hls subtitle error", {
					sessionId: input.session.id,
					subtitleId: input.subtitleId,
					segmentIndex: input.segmentIndex,
					error: message,
				});
			},
		});
		return new Response(vtt, { status: 200, headers: VTT_HEADERS });
	} catch (cause) {
		if (input.signal.aborted) {
			error(499, "Client closed request");
		}
		input.logger.warn("hls subtitle segment failed", {
			sessionId: input.session.id,
			subtitleId: input.subtitleId,
			segmentIndex: input.segmentIndex,
			error: cause instanceof Error ? cause.message : String(cause),
		});
		error(502, m.error_download_source_refused());
	}
}

function serveAddonSubtitle(
	session: TranscodeSessionEntry,
	addonId: string,
	segmentIndex: number,
	mode: HlsMode,
): Response {
	const entry = session.addonSubtitles?.get(addonId);
	if (!entry || segmentIndex !== 0) {
		error(404, "Subtitle segment not found");
	}
	const ptsOffset = mode === "fmp4" ? 0 : HLS_MPEGTS_START_PTS;
	return new Response(normalizeHlsWebVtt(entry.vtt, ptsOffset), {
		status: 200,
		headers: VTT_HEADERS,
	});
}

export const GET: RequestHandler = ({ params, url, request, locals }) => {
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

	const segMatch = /^(\d+)\.vtt$/.exec(params.segment);
	if (!segMatch) {
		error(400, "Invalid subtitle segment");
	}
	const segmentIndex = Number(segMatch[1]);
	const mode = resolveRequestedMode(url, session);

	const addonMatch = /^addon-(\d+)$/.exec(params.track);
	if (addonMatch) {
		return serveAddonSubtitle(session, addonMatch[1], segmentIndex, mode);
	}

	const embMatch = /^emb-(\d+)$/.exec(params.track);
	if (!embMatch) {
		error(400, "Invalid subtitle track");
	}
	const subtitleId = Number(embMatch[1]);
	const hasSub = (session.info.subtitleTracks ?? []).some(
		(track) => track.id === subtitleId,
	);
	if (!hasSub) {
		error(404, "Subtitle track not found");
	}

	const rawAudio = Number(url.searchParams.get("audio") ?? "0");
	const audioIndex = Number.isInteger(rawAudio) && rawAudio >= 0 ? rawAudio : 0;
	return serveEmbeddedSubtitle({
		session,
		subtitleId,
		mode,
		audioIndex,
		segmentIndex,
		signal: request.signal,
		logger: locals.services.get(LOGGER),
	});
};
