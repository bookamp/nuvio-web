import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	formatFfmpegHeaders,
	type TranscodeSessionEntry,
} from "./transcode.ts";

export const HLS_SEGMENT_SECONDS = 4;
const SEGMENT_WAIT_TIMEOUT_MS = 25_000;
const SEGMENT_POLL_MS = 100;
const SEQUENTIAL_LOOKAHEAD_SEGMENTS = 6;
const KEEP_BEHIND_SEGMENTS = 12;

interface HlsRunner {
	dir: string;
	audioIndex: number;
	startSegment: number;
	highestRequested: number;
	process: ChildProcess | null;
	exited: boolean;
	exitError: string | null;
}

const hlsRunners = new Map<string, HlsRunner>();

function hlsRootDir(sessionId: string): string {
	return path.join(os.tmpdir(), "nuvio-transcode-hls", sessionId);
}

function killRunner(runner: HlsRunner | undefined): void {
	if (!runner?.process) {
		return;
	}
	try {
		runner.process.kill("SIGKILL");
	} catch {
		// already exited
	}
	runner.process = null;
}

/** Remove all temporary HLS segment files and kill any active HLS ffmpeg writer for a session. */
export function cleanupHlsSession(sessionId: string): void {
	const runner = hlsRunners.get(sessionId);
	killRunner(runner);
	hlsRunners.delete(sessionId);
	fs.rmSync(hlsRootDir(sessionId), { recursive: true, force: true });
}

/** Build a deterministic VOD M3U8 playlist with 4s segments for `durationSeconds`. */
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
		`#EXT-X-TARGETDURATION:${HLS_SEGMENT_SECONDS}`,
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
	const args = ["-hide_banner", "-loglevel", "error"];
	const headerString = formatFfmpegHeaders(input.headers);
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
	args.push("-i", input.url);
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
		"-c:v",
		"libx264",
		"-preset",
		"superfast",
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

	args.push(
		"-sn",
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
	return args;
}

function segmentPath(dir: string, index: number): string {
	return path.join(dir, `seg_${index}.ts`);
}

function startRunner(
	session: TranscodeSessionEntry,
	audioIndex: number,
	startSegment: number,
	onError?: (message: string) => void,
): HlsRunner {
	cleanupHlsSession(session.id);
	const dir = hlsRootDir(session.id);
	fs.mkdirSync(dir, { recursive: true });

	const args = buildHlsFfmpegArgs({
		url: session.url,
		headers: session.headers,
		session,
		audioIndex,
		startSegment,
		outputDir: dir,
	});

	const runner: HlsRunner = {
		dir,
		audioIndex,
		startSegment,
		highestRequested: startSegment,
		process: null,
		exited: false,
		exitError: null,
	};

	const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
	runner.process = child;
	const stderr: Buffer[] = [];
	child.stderr.on("data", (chunk: Buffer) => {
		if (stderr.length < 16) {
			stderr.push(chunk);
		}
	});
	child.on("error", (err) => {
		runner.exited = true;
		runner.exitError = err.message;
		onError?.(err.message);
	});
	child.on("close", (code, signal) => {
		runner.exited = true;
		runner.process = null;
		if (code !== 0 || signal !== null) {
			const detail = Buffer.concat(stderr).toString("utf8").trim();
			const message =
				detail || `ffmpeg exited with ${signal ?? `code ${code}`}`;
			runner.exitError = message;
			onError?.(message);
		}
	});

	hlsRunners.set(session.id, runner);
	return runner;
}

function pruneOldSegments(runner: HlsRunner, currentIndex: number): void {
	const cutoff = currentIndex - KEEP_BEHIND_SEGMENTS;
	if (cutoff <= runner.startSegment) {
		return;
	}
	for (let i = runner.startSegment; i < cutoff; i += 1) {
		fs.rmSync(segmentPath(runner.dir, i), { force: true });
	}
}

async function waitForSegmentFile(
	runner: HlsRunner,
	segmentIndex: number,
	signal?: AbortSignal,
): Promise<Buffer> {
	const file = segmentPath(runner.dir, segmentIndex);
	const deadline = Date.now() + SEGMENT_WAIT_TIMEOUT_MS;

	while (Date.now() < deadline) {
		if (signal?.aborted) {
			throw new Error("HLS segment request aborted");
		}
		if (fs.existsSync(file)) {
			return fsp.readFile(file);
		}
		if (runner.exited) {
			throw new Error(
				runner.exitError ?? `HLS segment ${segmentIndex} unavailable`,
			);
		}
		// biome-ignore lint/performance/noAwaitInLoops: polling atomic temp_file rename until segment completes
		await new Promise((resolve) => setTimeout(resolve, SEGMENT_POLL_MS));
	}
	throw new Error(`Timed out waiting for HLS segment ${segmentIndex}`);
}

/** Return the MPEG-TS bytes for `segmentIndex`, starting or reusing the session's HLS ffmpeg writer. */
export async function readHlsSegment(
	session: TranscodeSessionEntry,
	options: {
		audioIndex: number;
		segmentIndex: number;
		signal?: AbortSignal;
		onError?: (message: string) => void;
	},
): Promise<Buffer> {
	const existing = hlsRunners.get(session.id);
	const reusable =
		existing &&
		existing.audioIndex === options.audioIndex &&
		options.segmentIndex >= existing.startSegment &&
		(fs.existsSync(segmentPath(existing.dir, options.segmentIndex)) ||
			(!existing.exited &&
				options.segmentIndex <=
					existing.highestRequested + SEQUENTIAL_LOOKAHEAD_SEGMENTS));

	const runner = reusable
		? existing
		: startRunner(
				session,
				options.audioIndex,
				options.segmentIndex,
				options.onError,
			);
	runner.highestRequested = Math.max(
		runner.highestRequested,
		options.segmentIndex,
	);
	const data = await waitForSegmentFile(
		runner,
		options.segmentIndex,
		options.signal,
	);
	pruneOldSegments(runner, options.segmentIndex);
	return data;
}
