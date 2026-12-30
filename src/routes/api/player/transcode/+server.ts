import { error, json } from "@sveltejs/kit";
import { readHostFfmpegSettings } from "#lib/admin/admin-data.js";
import { httpUrlOrNull } from "#lib/core/url.js";
import { m } from "#lib/i18n/index.js";
import { transcodeStore } from "#lib/server/transcode.js";
import {
	prewarmHlsSession,
	resolveHlsMode,
} from "#lib/server/transcode-hls.js";
import { DATABASE, LOGGER, SERVER_TRANSCODE } from "#lib/services/index.js";
import type { RequestHandler } from "./$types";

async function parseTranscodePayload(request: Request) {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		error(400, "Invalid request body");
	}
	if (typeof body !== "object" || body === null) {
		error(400, "Invalid request body");
	}
	const payload = body as {
		url?: unknown;
		headers?: unknown;
		forceVideoTranscode?: unknown;
		forceAudioTranscode?: unknown;
		startAt?: unknown;
		preferHls?: unknown;
	};
	const target = httpUrlOrNull(
		typeof payload.url === "string" ? payload.url : null,
	);
	if (!target) {
		error(400, m.error_download_source_url());
	}
	const startAtSeconds =
		typeof payload.startAt === "number" &&
		Number.isFinite(payload.startAt) &&
		payload.startAt > 0
			? payload.startAt
			: 0;
	return {
		target,
		headers: payload.headers,
		forceVideoTranscode: payload.forceVideoTranscode === true,
		forceAudioTranscode: payload.forceAudioTranscode === true,
		startAtSeconds,
		preferHls: payload.preferHls === true,
	};
}

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.services.get(SERVER_TRANSCODE)) {
		error(404, m.error_not_found());
	}
	if (!locals.session) {
		error(401, m.error_download_sign_in());
	}
	const req = await parseTranscodePayload(request);
	const hostFfmpeg = readHostFfmpegSettings(
		locals.services.get(DATABASE).connect(),
	);
	const logger = locals.services.get(LOGGER);
	try {
		const startedAt = Date.now();
		const session = await transcodeStore.create({
			accountKey: locals.session.accountKey,
			url: req.target,
			headers: req.headers,
			forceVideoTranscode: req.forceVideoTranscode,
			forceAudioTranscode: req.forceAudioTranscode,
			trackFallback: (number) => m.player_audio_track_fallback({ number }),
			hostFfmpeg,
			initialStartAt: req.startAtSeconds,
			signal: request.signal,
		});
		const hlsMode = resolveHlsMode(session, req.startAtSeconds);
		session.hlsMode = hlsMode;
		if (req.preferHls) {
			void prewarmHlsSession(session, {
				audioIndex: 0,
				startAtSeconds: req.startAtSeconds,
				onStart: (info) =>
					logger.info("hls ffmpeg prewarm started", {
						sessionId: session.id,
						...info,
					}),
			}).catch(() => undefined);
		}
		logger.info("transcode probe ready", {
			sessionId: session.id,
			videoCodec: session.info.videoCodec,
			canCopyVideo: session.info.canCopyVideo,
			hlsMode,
			audioTracks: session.info.audioTracks.length,
			subtitleTracks: session.info.subtitleTracks?.length ?? 0,
			duration: session.info.duration,
			elapsedMs: Date.now() - startedAt,
		});
		return json({
			sessionId: session.id,
			duration: session.info.duration,
			mime: session.info.mime,
			videoCodec: session.info.videoCodec,
			canCopyVideo: session.info.canCopyVideo,
			hlsMode,
			audioTracks: session.info.audioTracks,
			subtitleTracks: session.info.subtitleTracks ?? [],
		});
	} catch (cause) {
		logger.warn("transcode probe failed", {
			origin: new URL(req.target).origin,
			error: cause instanceof Error ? cause.message : String(cause),
		});
		error(502, m.error_download_source_refused());
	}
};
