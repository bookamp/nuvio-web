import { error } from "@sveltejs/kit";
import { m } from "#lib/i18n/index.js";
import { transcodeStore } from "#lib/server/transcode.js";
import { readHlsSegment } from "#lib/server/transcode-hls.js";
import { LOGGER, SERVER_TRANSCODE } from "#lib/services/index.js";
import type { RequestHandler } from "./$types";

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

	const match = /^(\d+)\.ts$/.exec(params.segment);
	if (!match) {
		error(400, "Invalid HLS segment");
	}
	const segmentIndex = Number(match[1]);
	const rawAudio = Number(url.searchParams.get("audio") ?? "0");
	const audioIndex = Number.isInteger(rawAudio) && rawAudio >= 0 ? rawAudio : 0;

	const logger = locals.services.get(LOGGER);
	try {
		const segment = await readHlsSegment(session, {
			audioIndex,
			segmentIndex,
			signal: request.signal,
			onError: (message) => {
				logger.warn("ffmpeg hls transcode error", {
					sessionId: session.id,
					segmentIndex,
					error: message,
				});
			},
		});
		return new Response(new Uint8Array(segment), {
			status: 200,
			headers: {
				"content-type": "video/mp2t",
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
			},
		});
	} catch (cause) {
		if (request.signal.aborted) {
			error(499, "Client closed request");
		}
		logger.warn("hls segment failed", {
			sessionId: session.id,
			segmentIndex,
			error: cause instanceof Error ? cause.message : String(cause),
		});
		error(502, m.error_download_source_refused());
	}
};
