import { error } from "@sveltejs/kit";
import { m } from "#lib/i18n/index.js";
import {
	type TranscodeSessionEntry,
	transcodeStore,
} from "#lib/server/transcode.js";
import {
	buildHlsPlaylist,
	getActiveHlsMode,
	type HlsMode,
	readHlsEventPlaylist,
	resolveHlsMode,
} from "#lib/server/transcode-hls.js";
import { LOGGER, SERVER_TRANSCODE } from "#lib/services/index.js";
import type { RequestHandler } from "./$types";

async function serveFmp4Playlist(input: {
	session: TranscodeSessionEntry;
	audioIndex: number;
	signal: AbortSignal;
	logger: ReturnType<App.Locals["services"]["get"]>;
}): Promise<string> {
	try {
		return await readHlsEventPlaylist(input.session, {
			audioIndex: input.audioIndex,
			signal: input.signal,
			onStart: (info) => {
				input.logger.info("hls ffmpeg runner started", {
					sessionId: input.session.id,
					...info,
				});
			},
			onError: (message) => {
				input.logger.warn("ffmpeg hls fmp4 error", {
					sessionId: input.session.id,
					error: message,
				});
			},
		});
	} catch (cause) {
		if (input.signal.aborted) {
			error(499, "Client closed request");
		}
		input.logger.warn("hls event playlist failed", {
			sessionId: input.session.id,
			error: cause instanceof Error ? cause.message : String(cause),
		});
		error(502, m.error_download_source_refused());
	}
}

export const GET: RequestHandler = async ({ params, url, request, locals }) => {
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
	const requestedMode = url.searchParams.get("mode");
	const activeMode = session.hlsMode ?? getActiveHlsMode(session);
	const mode: HlsMode = resolveHlsMode(
		session,
		requestedMode ? 0 : (session.initialStartAt ?? 0),
		requestedMode ?? activeMode,
	);
	session.hlsMode = mode;

	const playlist =
		mode === "fmp4"
			? await serveFmp4Playlist({
					session,
					audioIndex,
					signal: request.signal,
					logger: locals.services.get(LOGGER),
				})
			: buildHlsPlaylist(session.info.duration, audioIndex);

	return new Response(playlist, {
		status: 200,
		headers: {
			"content-type": "application/vnd.apple.mpegurl",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		},
	});
};
