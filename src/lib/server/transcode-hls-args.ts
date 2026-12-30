import path from "node:path";
import {
	formatFfmpegHeaders,
	type TranscodeSessionEntry,
} from "./transcode.ts";

export const HLS_SEGMENT_SECONDS = 4;
export const HLS_TARGET_DURATION_SECONDS = 6;
export const COPY_EVENT_MAX_START_SECONDS = 16;
const MAX_EMBEDDED_SUBTITLE_STREAMS = 16;

export type HlsMode = "fmp4" | "ts";

/** Decide whether a session starts in copy-first `fmp4` EVENT mode or `ts` 2s VOD mode. */
export function resolveHlsMode(
	session: Pick<TranscodeSessionEntry, "info">,
	startAtSeconds: number,
	requestedMode?: string | null,
): HlsMode {
	if (requestedMode === "ts") {
		return "ts";
	}
	if (
		session.info.canCopyVideo &&
		startAtSeconds <= COPY_EVENT_MAX_START_SECONDS
	) {
		return "fmp4";
	}
	return requestedMode === "fmp4" && session.info.canCopyVideo ? "fmp4" : "ts";
}

/** Build a deterministic VOD M3U8 playlist with `HLS_SEGMENT_SECONDS` segments for `durationSeconds`. */
export function buildHlsPlaylist(
	durationSeconds: number,
	audioIndex: number,
): string {
	const totalDuration =
		Number.isFinite(durationSeconds) && durationSeconds > 0
			? durationSeconds
			: HLS_SEGMENT_SECONDS;
	const count = Math.max(1, Math.ceil(totalDuration / HLS_SEGMENT_SECONDS));
	const lines = [
		"#EXTM3U",
		"#EXT-X-VERSION:3",
		`#EXT-X-TARGETDURATION:${HLS_TARGET_DURATION_SECONDS}`,
		"#EXT-X-MEDIA-SEQUENCE:0",
		"#EXT-X-PLAYLIST-TYPE:VOD",
	];
	for (let i = 0; i < count; i += 1) {
		const remaining = totalDuration - i * HLS_SEGMENT_SECONDS;
		const segDuration =
			i === count - 1
				? Math.max(0.1, Math.min(HLS_SEGMENT_SECONDS, remaining))
				: HLS_SEGMENT_SECONDS;
		lines.push(`#EXTINF:${segDuration.toFixed(3)},`);
		lines.push(`seg/${i}.ts?audio=${audioIndex}`);
	}
	lines.push("#EXT-X-ENDLIST");
	return `${lines.join("\n")}\n`;
}

/** Rewrite ffmpeg's `live.m3u8` paths to `/seg/<file>?audio=...` for fMP4 EVENT mode. */
export function rewriteFmp4Playlist(
	rawM3u8: string,
	audioIndex: number,
): string {
	return rawM3u8
		.replace('URI="init.mp4"', `URI="seg/init.mp4?audio=${audioIndex}"`)
		.replace(/^seg_(\d+)\.m4s$/gm, `seg/$1.m4s?audio=${audioIndex}`);
}

function appendSubtitleOutputs(
	args: string[],
	subtitleTracks: NonNullable<TranscodeSessionEntry["info"]["subtitleTracks"]>,
	outputDir: string,
): void {
	for (const sub of subtitleTracks) {
		args.push(
			"-map",
			`0:${sub.streamIndex}`,
			"-c:s",
			"webvtt",
			"-flush_packets",
			"1",
			"-f",
			"webvtt",
			path.join(outputDir, `sub_${sub.id}.vtt`),
		);
	}
}

function buildInputArgs(
	url: string,
	headers: Record<string, string> | undefined,
	startSeconds: number,
): string[] {
	const args = ["-hide_banner", "-loglevel", "error"];
	const headerString = formatFfmpegHeaders(headers);
	if (headerString) {
		args.push("-headers", headerString);
	}
	args.push(
		"-reconnect",
		"1",
		"-reconnect_streamed",
		"1",
		"-reconnect_delay_max",
		"5",
	);
	if (startSeconds > 0) {
		args.push("-ss", startSeconds.toFixed(3));
	}
	args.push("-i", url);
	return args;
}

/** Build ffmpeg CLI arguments for 1080p H.264 + stereo AAC MPEG-TS HLS segments starting at `startSegment`. */
export function buildHlsFfmpegArgs(input: {
	url: string;
	headers?: Record<string, string>;
	session: TranscodeSessionEntry;
	audioIndex: number;
	startSegment: number;
	outputDir: string;
}): string[] {
	const startSeconds = Math.max(0, input.startSegment * HLS_SEGMENT_SECONDS);
	const args = buildInputArgs(input.url, input.headers, startSeconds);
	args.push("-map", `0:${input.session.info.videoStreamIndex}`);

	const audio =
		input.session.info.audioTracks[input.audioIndex] ??
		input.session.info.audioTracks[0];
	if (audio) {
		args.push("-map", `0:${audio.streamIndex}`);
	}

	args.push(
		"-vf",
		"scale=min(1920\\,iw):-2",
		"-sws_flags",
		"fast_bilinear",
		"-c:v",
		"libx264",
		"-preset",
		"ultrafast",
		"-crf",
		"22",
		"-pix_fmt",
		"yuv420p",
		"-profile:v",
		"high",
		"-level",
		"4.1",
		"-force_key_frames",
		`expr:gte(t,n_forced*${HLS_SEGMENT_SECONDS})`,
		"-sc_threshold",
		"0",
		"-threads",
		"4",
	);

	if (audio) {
		args.push("-c:a", "aac", "-ac", "2", "-b:a", "192k");
	}
	if (startSeconds > 0) {
		args.push("-output_ts_offset", startSeconds.toFixed(3));
	}

	const subtitleTracks = (input.session.info.subtitleTracks ?? []).slice(
		0,
		MAX_EMBEDDED_SUBTITLE_STREAMS,
	);
	if (subtitleTracks.length === 0) {
		args.push("-sn");
	}
	args.push(
		"-dn",
		"-f",
		"hls",
		"-hls_time",
		String(HLS_SEGMENT_SECONDS),
		"-hls_list_size",
		"0",
		"-start_number",
		String(input.startSegment),
		"-hls_flags",
		"temp_file+independent_segments",
		"-hls_segment_filename",
		path.join(input.outputDir, "seg_%d.ts"),
		path.join(input.outputDir, "live.m3u8"),
	);
	appendSubtitleOutputs(args, subtitleTracks, input.outputDir);
	return args;
}

/** Build ffmpeg CLI arguments for copy-first fMP4 EVENT HLS (`-c:v copy`). */
export function buildHlsFmp4Args(input: {
	url: string;
	headers?: Record<string, string>;
	session: TranscodeSessionEntry;
	audioIndex: number;
	outputDir: string;
}): string[] {
	const args = buildInputArgs(input.url, input.headers, 0);
	args.push("-map", `0:${input.session.info.videoStreamIndex}`);

	const audio =
		input.session.info.audioTracks[input.audioIndex] ??
		input.session.info.audioTracks[0];
	if (audio) {
		args.push("-map", `0:${audio.streamIndex}`);
	}

	args.push("-c:v", "copy");
	if (input.session.info.videoCodec.startsWith("hvc1")) {
		args.push("-tag:v", "hvc1");
	}
	if (audio) {
		if (audio.copy) {
			args.push("-c:a", "copy");
		} else {
			args.push("-c:a", "aac", "-ac", "2", "-b:a", "192k");
		}
	}

	const subtitleTracks = (input.session.info.subtitleTracks ?? []).slice(
		0,
		MAX_EMBEDDED_SUBTITLE_STREAMS,
	);
	if (subtitleTracks.length === 0) {
		args.push("-sn");
	}
	args.push(
		"-dn",
		"-f",
		"hls",
		"-hls_time",
		String(HLS_SEGMENT_SECONDS),
		"-hls_playlist_type",
		"event",
		"-hls_segment_type",
		"fmp4",
		"-hls_fmp4_init_filename",
		"init.mp4",
		"-hls_flags",
		"temp_file+independent_segments",
		"-hls_segment_filename",
		path.join(input.outputDir, "seg_%d.m4s"),
		path.join(input.outputDir, "live.m3u8"),
	);
	appendSubtitleOutputs(args, subtitleTracks, input.outputDir);
	return args;
}
