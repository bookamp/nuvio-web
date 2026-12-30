import { audioTrackLabel } from "#lib/player/transmux.js";

export interface FfprobeStream {
	index: number;
	codec_type?: string;
	codec_name?: string;
	profile?: string;
	level?: number;
	pix_fmt?: string;
	channels?: number;
	disposition?: {
		attached_pic?: number;
		default?: number;
		original?: number;
	};
	tags?: Record<string, string>;
}

export interface FfprobeResult {
	format?: {
		duration?: string;
		format_name?: string;
	};
	streams?: FfprobeStream[];
}

export interface TranscodeSubtitleTrack {
	id: number;
	streamIndex: number;
	label: string;
	language: string;
	codec: string;
}

export interface AddonSubtitleEntry {
	id: string;
	key: string;
	label: string;
	language: string;
	vtt: string;
}

const TEXT_SUBTITLE_CODECS = new Set([
	"subrip",
	"srt",
	"ass",
	"ssa",
	"webvtt",
	"mov_text",
	"text",
]);

/** Extract ffprobe text subtitle streams (skipping bitmap formats like PGS/VobSub). */
export function extractProbeSubtitles(
	streams: FfprobeStream[],
): TranscodeSubtitleTrack[] {
	return streams
		.filter(
			(stream) =>
				stream.codec_type === "subtitle" &&
				TEXT_SUBTITLE_CODECS.has((stream.codec_name ?? "").toLowerCase()),
		)
		.map((stream, index) => {
			const codec = (stream.codec_name ?? "").toLowerCase();
			const language = stream.tags?.language ?? stream.tags?.LANGUAGE ?? "und";
			const title = stream.tags?.title ?? stream.tags?.TITLE ?? null;
			return {
				id: index,
				streamIndex: stream.index,
				label: audioTrackLabel(
					{ name: title, languageCode: language },
					`Subtitle ${index + 1}`,
				),
				language: language === "und" ? "" : language,
				codec,
			};
		});
}

/** MPEG-TS 90kHz PTS offset emitted by ffmpeg's default muxdelay (`1.400000s`). */
export const HLS_MPEGTS_START_PTS = 126_000;

function timestampHeader(ptsOffset = HLS_MPEGTS_START_PTS): string {
	return `X-TIMESTAMP-MAP=MPEGTS:${ptsOffset},LOCAL:00:00:00.000`;
}

function escapeAttr(value: string): string {
	return value.replace(/["\\\r\n]/g, " ").trim() || "Subtitles";
}

/** Ensure a WebVTT payload includes the HLS MPEG-TS alignment header. */
export function normalizeHlsWebVtt(
	rawVtt: string,
	ptsOffset = HLS_MPEGTS_START_PTS,
): string {
	const header = timestampHeader(ptsOffset);
	const cleaned = rawVtt.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	const lines = cleaned.split("\n");
	if (!lines[0]?.trim().startsWith("WEBVTT")) {
		return `WEBVTT\n${header}\n\n${cleaned}`;
	}
	const filtered = lines.filter(
		(line, idx) => idx >= 6 || !line.startsWith("X-TIMESTAMP-MAP="),
	);
	return [filtered[0], header, ...filtered.slice(1)].join("\n");
}

function parseVttTime(raw: string): number | null {
	const match = /^(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})$/.exec(raw.trim());
	if (!match) {
		return null;
	}
	const hours = Number(match[1] ?? "0");
	const minutes = Number(match[2]);
	const seconds = Number(match[3]);
	const ms = Number(match[4]);
	return hours * 3600 + minutes * 60 + seconds + ms / 1000;
}

function formatVttTime(seconds: number): string {
	const totalMs = Math.max(0, Math.round(seconds * 1000));
	const pad = (value: number, width = 2) => String(value).padStart(width, "0");
	const hh = Math.floor(totalMs / 3_600_000);
	const mm = Math.floor(totalMs / 60_000) % 60;
	const ss = Math.floor(totalMs / 1000) % 60;
	const ms = totalMs % 1000;
	return `${pad(hh)}:${pad(mm)}:${pad(ss)}.${pad(ms, 3)}`;
}

function parseCueBlock(
	block: string,
	baseOffsetSeconds: number,
	windowStart: number,
	windowEnd: number,
): string | null {
	const lines = block.split("\n");
	const timingIdx = lines.findIndex((line) => line.includes("-->"));
	if (timingIdx < 0) {
		return null;
	}
	const timingLine = lines[timingIdx];
	const arrow = timingLine.indexOf("-->");
	const rawStart = timingLine.slice(0, arrow).trim();
	const rest = timingLine.slice(arrow + 3).trim();
	const [rawEnd, ...settings] = rest.split(/\s+/);
	const relStart = parseVttTime(rawStart);
	const relEnd = parseVttTime(rawEnd ?? "");
	if (relStart === null || relEnd === null) {
		return null;
	}
	const absStart = relStart + baseOffsetSeconds;
	const absEnd = relEnd + baseOffsetSeconds;
	if (absEnd <= windowStart || absStart >= windowEnd) {
		return null;
	}
	const suffix = settings.length > 0 ? ` ${settings.join(" ")}` : "";
	const body = lines.slice(timingIdx + 1).join("\n");
	return `${formatVttTime(absStart)} --> ${formatVttTime(absEnd)}${suffix}\n${body}`;
}

/**
 * Extract WebVTT cues from an ffmpeg live `.vtt` file whose timestamps start at
 * `baseOffsetSeconds`, returning cues overlapping `[windowStart, windowEnd)`.
 */
export function sliceWebVttWindow(
	rawVtt: string,
	baseOffsetSeconds: number,
	window: { start: number; end: number },
	ptsOffset = HLS_MPEGTS_START_PTS,
): string {
	const cleaned = rawVtt.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	const blocks = cleaned.split(/\n{2,}/);
	const cues: string[] = [];
	for (const block of blocks) {
		const trimmed = block.trim();
		if (
			!trimmed ||
			trimmed.startsWith("WEBVTT") ||
			trimmed.startsWith("NOTE")
		) {
			continue;
		}
		const cue = parseCueBlock(
			trimmed,
			baseOffsetSeconds,
			window.start,
			window.end,
		);
		if (cue) {
			cues.push(cue);
		}
	}
	const header = `WEBVTT\n${timestampHeader(ptsOffset)}\n\n`;
	return cues.length > 0 ? `${header}${cues.join("\n\n")}\n` : header;
}

function formatSubtitleMediaLine(input: {
	label: string;
	language: string;
	selected: boolean;
	autoselect: boolean;
	uri: string;
}): string {
	const lang = input.language
		? `,LANGUAGE="${escapeAttr(input.language)}"`
		: "";
	return `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${escapeAttr(input.label)}"${lang},DEFAULT=${input.selected ? "YES" : "NO"},AUTOSELECT=${input.autoselect ? "YES" : "NO"},FORCED=NO,URI="${input.uri}",CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog"`;
}

/** Build the HLS multivariant master playlist referencing `media.m3u8` and any subtitle renditions. */
export function buildHlsMasterPlaylist(input: {
	audioIndex: number;
	activeSubId?: string | null;
	mode?: "fmp4" | "ts";
	videoCodec?: string;
	embeddedSubtitles?: TranscodeSubtitleTrack[];
	addonSubtitles?: AddonSubtitleEntry[];
}): string {
	const embedded = input.embeddedSubtitles ?? [];
	const addons = input.addonSubtitles ?? [];
	const lines = ["#EXTM3U", "#EXT-X-VERSION:7"];
	const hasSubs = embedded.length > 0 || addons.length > 0;
	const mode = input.mode ?? "ts";

	for (const sub of addons) {
		lines.push(
			formatSubtitleMediaLine({
				label: sub.label,
				language: sub.language,
				selected: input.activeSubId === `addon-${sub.id}`,
				autoselect: true,
				uri: `sub/addon-${sub.id}.m3u8`,
			}),
		);
	}
	for (const sub of embedded) {
		const selected = input.activeSubId === `emb-${sub.id}`;
		lines.push(
			formatSubtitleMediaLine({
				label: sub.label,
				language: sub.language,
				selected,
				autoselect: selected,
				uri: `sub/emb-${sub.id}.m3u8?audio=${input.audioIndex}&mode=${mode}`,
			}),
		);
	}

	const subsAttr = hasSubs ? ',SUBTITLES="subs"' : "";
	const vCodec =
		mode === "fmp4" && input.videoCodec ? input.videoCodec : "avc1.640029";
	lines.push(
		`#EXT-X-STREAM-INF:BANDWIDTH=4500000,CODECS="${vCodec},mp4a.40.2"${subsAttr}`,
	);
	lines.push(`media.m3u8?audio=${input.audioIndex}&mode=${mode}`);
	return `${lines.join("\n")}\n`;
}

/** Build a WebVTT VOD playlist either for a single full-movie VTT or per-segment `.vtt` slices. */
export function buildHlsSubtitlePlaylist(input: {
	durationSeconds: number;
	segmentSeconds: number;
	trackPath: string;
	singleFile: boolean;
	query?: string;
}): string {
	const totalDuration =
		Number.isFinite(input.durationSeconds) && input.durationSeconds > 0
			? input.durationSeconds
			: input.segmentSeconds;
	const suffix = input.query ? `?${input.query}` : "";
	if (input.singleFile) {
		const target = Math.max(1, Math.ceil(totalDuration));
		return [
			"#EXTM3U",
			"#EXT-X-VERSION:3",
			`#EXT-X-TARGETDURATION:${target}`,
			"#EXT-X-MEDIA-SEQUENCE:0",
			"#EXT-X-PLAYLIST-TYPE:VOD",
			`#EXTINF:${totalDuration.toFixed(3)},`,
			`${input.trackPath}/0.vtt${suffix}`,
			"#EXT-X-ENDLIST",
			"",
		].join("\n");
	}
	const count = Math.max(1, Math.ceil(totalDuration / input.segmentSeconds));
	const lines = [
		"#EXTM3U",
		"#EXT-X-VERSION:3",
		`#EXT-X-TARGETDURATION:${input.segmentSeconds}`,
		"#EXT-X-MEDIA-SEQUENCE:0",
		"#EXT-X-PLAYLIST-TYPE:VOD",
	];
	for (let i = 0; i < count; i += 1) {
		const remaining = totalDuration - i * input.segmentSeconds;
		const segDuration =
			i === count - 1
				? Math.max(0.1, Math.min(input.segmentSeconds, remaining))
				: input.segmentSeconds;
		lines.push(`#EXTINF:${segDuration.toFixed(3)},`);
		lines.push(`${input.trackPath}/${i}.vtt${suffix}`);
	}
	lines.push("#EXT-X-ENDLIST");
	return `${lines.join("\n")}\n`;
}
