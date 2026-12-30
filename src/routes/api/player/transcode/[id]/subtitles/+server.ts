import { error, json } from "@sveltejs/kit";
import { m } from "#lib/i18n/index.js";
import { transcodeStore } from "#lib/server/transcode.js";
import { getActiveHlsMode } from "#lib/server/transcode-hls.js";
import {
	HLS_MPEGTS_START_PTS,
	normalizeHlsWebVtt,
} from "#lib/server/transcode-hls-subtitles.js";
import { SERVER_TRANSCODE } from "#lib/services/index.js";
import type { RequestHandler } from "./$types";

const MAX_VTT_BYTES = 2 * 1024 * 1024;

export const POST: RequestHandler = async ({ params, request, locals }) => {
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
		key?: unknown;
		label?: unknown;
		language?: unknown;
		vtt?: unknown;
	};
	if (
		typeof payload.key !== "string" ||
		!payload.key ||
		typeof payload.vtt !== "string" ||
		payload.vtt.length > MAX_VTT_BYTES
	) {
		error(400, "Invalid subtitle payload");
	}

	session.addonSubtitles ??= new Map();
	const existing = [...session.addonSubtitles.values()].find(
		(entry) => entry.key === payload.key,
	);
	const subId = existing?.id ?? String(session.addonSubtitles.size);
	const mode = session.hlsMode ?? getActiveHlsMode(session);
	const ptsOffset = mode === "fmp4" ? 0 : HLS_MPEGTS_START_PTS;
	session.addonSubtitles.set(subId, {
		id: subId,
		key: payload.key,
		label:
			typeof payload.label === "string" && payload.label.trim()
				? payload.label.trim()
				: "Subtitles",
		language:
			typeof payload.language === "string" ? payload.language.trim() : "",
		vtt: normalizeHlsWebVtt(payload.vtt, ptsOffset),
	});

	return json({ subId: `addon-${subId}` });
};
