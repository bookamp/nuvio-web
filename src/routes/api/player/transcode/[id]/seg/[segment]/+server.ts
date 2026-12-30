import { error } from "@sveltejs/kit";
import { m } from "#lib/i18n/index.js";
import {
	type TranscodeSessionEntry,
	transcodeStore,
} from "#lib/server/transcode.js";
import {
	readHlsFmp4Segment,
	readHlsSegment,
} from "#lib/server/transcode-hls.js";
import { LOGGER, SERVER_TRANSCODE } from "#lib/services/index.js";
import type { RequestHandler } from "./$types";

type ParsedSegment =
	| {
			kind: "fmp4";
			filename: string;
			segmentIndex: number;
			contentType: string;
	  }
	| { kind: "ts"; segmentIndex: number; contentType: string };

function parseSegmentParam(segment: string): ParsedSegment | null {
	if (segment === "init.mp4") {
		return {
			kind: "fmp4",
			filename: "init.mp4",
			segmentIndex: 0,
			contentType: "video/mp4",
		};
	}
	const m4sMatch = /^(\d+)\.m4s$/.exec(segment);
	if (m4sMatch) {
		return {
			kind: "fmp4",
			filename: `seg_${m4sMatch[1]}.m4s`,
			segmentIndex: Number(m4sMatch[1]),
			contentType: "video/iso.segment",
		};
	}
	const tsMatch = /^(\d+)\.ts$/.exec(segment);
	if (tsMatch) {
		return {
			kind: "ts",
			segmentIndex: Number(tsMatch[1]),
			contentType: "video/mp2t",
		};
	}
	return null;
}

function loadSegmentData(input: {
	session: TranscodeSessionEntry;
	parsed: ParsedSegment;
	audioIndex: number;
	signal: AbortSignal;
	logger: ReturnType<App.Locals["services"]["get"]>;
}): Promise<Buffer> {
	if (input.parsed.kind === "fmp4") {
		const filename = input.parsed.filename;
		return readHlsFmp4Segment(input.session, {
			filename,
			audioIndex: input.audioIndex,
			segmentIndex: input.parsed.segmentIndex,
			signal: input.signal,
			onError: (message) => {
				input.logger.warn("ffmpeg hls fmp4 error", {
					sessionId: input.session.id,
					filename,
					error: message,
				});
			},
		});
	}
	const segmentIndex = input.parsed.segmentIndex;
	return readHlsSegment(input.session, {
		audioIndex: input.audioIndex,
		segmentIndex,
		signal: input.signal,
		onStart: (info) => {
			input.logger.info("hls ffmpeg runner started", {
				sessionId: input.session.id,
				...info,
			});
		},
		onError: (message) => {
			input.logger.warn("ffmpeg hls transcode error", {
				sessionId: input.session.id,
				segmentIndex,
				error: message,
			});
		},
	});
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

	const parsed = parseSegmentParam(params.segment);
	if (!parsed) {
		error(400, "Invalid HLS segment");
	}
	const rawAudio = Number(url.searchParams.get("audio") ?? "0");
	const audioIndex = Number.isInteger(rawAudio) && rawAudio >= 0 ? rawAudio : 0;

	const logger = locals.services.get(LOGGER);
	const startedAt = Date.now();
	try {
		const data = await loadSegmentData({
			session,
			parsed,
			audioIndex,
			signal: request.signal,
			logger,
		});
		logger.info("hls segment served", {
			sessionId: session.id,
			segment: params.segment,
			audioIndex,
			bytes: data.length,
			elapsedMs: Date.now() - startedAt,
		});
		return new Response(new Uint8Array(data), {
			status: 200,
			headers: {
				"content-type": parsed.contentType,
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
			segment: params.segment,
			error: cause instanceof Error ? cause.message : String(cause),
		});
		error(502, m.error_download_source_refused());
	}
};
