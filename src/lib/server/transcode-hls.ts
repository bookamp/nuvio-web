import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HostFfmpegSettings } from "#lib/admin/admin-data.js";
import {
	pollHostHlsStatus,
	startHostHlsJob,
	stopHostHlsJob,
	toVideoToolboxArgs,
} from "./host-ffmpeg.ts";
import type { TranscodeSessionEntry } from "./transcode.ts";
import {
	buildHlsFfmpegArgs,
	buildHlsFmp4Args,
	buildHlsPlaylist,
	COPY_EVENT_MAX_START_SECONDS,
	HLS_SEGMENT_SECONDS,
	type HlsMode,
	resolveHlsMode,
	rewriteFmp4Playlist,
} from "./transcode-hls-args.ts";
import {
	HLS_MPEGTS_START_PTS,
	sliceWebVttWindow,
} from "./transcode-hls-subtitles.ts";

export {
	buildHlsFfmpegArgs,
	buildHlsFmp4Args,
	buildHlsPlaylist,
	COPY_EVENT_MAX_START_SECONDS,
	HLS_SEGMENT_SECONDS,
	type HlsMode,
	resolveHlsMode,
	rewriteFmp4Playlist,
};

const SEGMENT_WAIT_TIMEOUT_MS = 25_000;
const SEGMENT_POLL_MS = 100;
const HOST_STATUS_POLL_MS = 500;
const SEQUENTIAL_LOOKAHEAD_SEGMENTS = 8;
const KEEP_BEHIND_SEGMENTS = 24;

interface HlsRunner {
	dir: string;
	mode: HlsMode;
	audioIndex: number;
	startSegment: number;
	highestRequested: number;
	process: ChildProcess | null;
	hostFfmpeg: HostFfmpegSettings | null;
	killed: boolean;
	exited: boolean;
	exitError: string | null;
}

const hlsRunners = new Map<string, HlsRunner>();
const pendingStarts = new Map<string, Promise<HlsRunner>>();

function hlsRootDir(sessionId: string): string {
	return path.join(os.tmpdir(), "nuvio-transcode-hls", sessionId);
}

function stopRunnerProcess(runner: HlsRunner | undefined): void {
	if (!runner) {
		return;
	}
	runner.killed = true;
	if (runner.process) {
		try {
			runner.process.kill("SIGKILL");
		} catch {
			// already exited
		}
		runner.process = null;
	}
}

/** Remove all temporary HLS segment files and kill any active HLS ffmpeg writer for a session. */
export function cleanupHlsSession(sessionId: string): void {
	const runner = hlsRunners.get(sessionId);
	stopRunnerProcess(runner);
	if (runner?.hostFfmpeg) {
		void stopHostHlsJob(runner.hostFfmpeg, sessionId);
		runner.hostFfmpeg = null;
	}
	hlsRunners.delete(sessionId);
	pendingStarts.delete(sessionId);
	fs.rmSync(hlsRootDir(sessionId), { recursive: true, force: true });
}

function segmentPath(dir: string, index: number): string {
	return path.join(dir, `seg_${index}.ts`);
}

function spawnLocalRunner(
	runner: HlsRunner,
	args: string[],
	onError?: (message: string) => void,
): void {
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
		if ((code !== 0 || signal !== null) && !runner.killed) {
			const detail = Buffer.concat(stderr).toString("utf8").trim();
			const message =
				detail || `ffmpeg exited with ${signal ?? `code ${code}`}`;
			runner.exitError = message;
			onError?.(message);
		}
	});
}

export function getActiveHlsMode(session: TranscodeSessionEntry): HlsMode {
	return hlsRunners.get(session.id)?.mode ?? resolveHlsMode(session, 0);
}

function isRunnerReusable(
	existing: HlsRunner | undefined,
	mode: HlsMode,
	audioIndex: number,
	segmentIndex: number,
): existing is HlsRunner {
	if (
		!existing ||
		existing.mode !== mode ||
		existing.audioIndex !== audioIndex
	) {
		return false;
	}
	if (mode === "fmp4") {
		return (
			!existing.exited || fs.existsSync(path.join(existing.dir, "live.m3u8"))
		);
	}
	return (
		segmentIndex >= existing.startSegment &&
		(fs.existsSync(segmentPath(existing.dir, segmentIndex)) ||
			(!existing.exited &&
				segmentIndex <=
					existing.highestRequested + SEQUENTIAL_LOOKAHEAD_SEGMENTS))
	);
}

async function startRunner(input: {
	session: TranscodeSessionEntry;
	mode: HlsMode;
	audioIndex: number;
	startSegment: number;
	onError?: (message: string) => void;
}): Promise<HlsRunner> {
	const { session, mode, audioIndex, startSegment, onError } = input;
	const previous = hlsRunners.get(session.id);
	stopRunnerProcess(previous);

	const rootDir = hlsRootDir(session.id);
	fs.mkdirSync(rootDir, { recursive: true, mode: 0o777 });
	fs.chmodSync(rootDir, 0o777);
	const dir = path.join(rootDir, crypto.randomUUID().slice(0, 8));
	fs.mkdirSync(dir, { recursive: true, mode: 0o777 });
	fs.chmodSync(dir, 0o777);

	const effectiveStart = mode === "fmp4" ? 0 : startSegment;
	const args =
		mode === "fmp4"
			? buildHlsFmp4Args({
					url: session.url,
					headers: session.headers,
					session,
					audioIndex,
					outputDir: dir,
				})
			: buildHlsFfmpegArgs({
					url: session.url,
					headers: session.headers,
					session,
					audioIndex,
					startSegment: effectiveStart,
					outputDir: dir,
				});

	const runner: HlsRunner = {
		dir,
		mode,
		audioIndex,
		startSegment: effectiveStart,
		highestRequested: effectiveStart,
		process: null,
		hostFfmpeg: null,
		killed: false,
		exited: false,
		exitError: null,
	};
	hlsRunners.set(session.id, runner);

	if (
		mode === "ts" &&
		session.hostFfmpeg?.enabled &&
		args.includes("libx264")
	) {
		const started = await startHostHlsJob(
			session.hostFfmpeg,
			session.id,
			toVideoToolboxArgs(args),
		);
		if (started) {
			runner.hostFfmpeg = session.hostFfmpeg;
			if (previous?.dir) {
				fs.rmSync(previous.dir, { recursive: true, force: true });
			}
			return runner;
		}
	}

	spawnLocalRunner(runner, args, onError);
	if (previous?.dir) {
		fs.rmSync(previous.dir, { recursive: true, force: true });
	}
	return runner;
}

function pruneOldSegments(runner: HlsRunner, currentIndex: number): void {
	if (runner.mode === "fmp4") {
		return;
	}
	const cutoff = currentIndex - KEEP_BEHIND_SEGMENTS;
	if (cutoff <= runner.startSegment) {
		return;
	}
	for (let i = runner.startSegment; i < cutoff; i += 1) {
		fs.rmSync(segmentPath(runner.dir, i), { force: true });
	}
}

async function checkHostStatusIfDue(
	sessionId: string,
	runner: HlsRunner,
	lastCheck: number,
): Promise<number> {
	if (
		runner.killed ||
		!runner.hostFfmpeg ||
		Date.now() - lastCheck < HOST_STATUS_POLL_MS
	) {
		return lastCheck;
	}
	const status = await pollHostHlsStatus(runner.hostFfmpeg, sessionId);
	if (status?.exited && !runner.killed) {
		runner.exited = true;
		runner.exitError = status.exitError;
	}
	return Date.now();
}

async function waitForFile(input: {
	sessionId: string;
	runner: HlsRunner;
	file: string;
	label: string;
	signal?: AbortSignal;
}): Promise<Buffer> {
	const deadline = Date.now() + SEGMENT_WAIT_TIMEOUT_MS;
	let lastHostPoll = 0;

	while (Date.now() < deadline) {
		if (input.signal?.aborted) {
			throw new Error("HLS segment request aborted");
		}
		if (input.runner.killed) {
			throw new Error("HLS runner replaced");
		}
		if (fs.existsSync(input.file)) {
			return fsp.readFile(input.file);
		}
		// biome-ignore lint/performance/noAwaitInLoops: polling host runner status until segment appears
		lastHostPoll = await checkHostStatusIfDue(
			input.sessionId,
			input.runner,
			lastHostPoll,
		);
		if (input.runner.exited) {
			throw new Error(input.runner.exitError ?? `${input.label} unavailable`);
		}
		await new Promise((resolve) => setTimeout(resolve, SEGMENT_POLL_MS));
	}
	throw new Error(`Timed out waiting for ${input.label}`);
}

async function ensureRunner(
	session: TranscodeSessionEntry,
	options: {
		mode: HlsMode;
		audioIndex: number;
		segmentIndex: number;
		onError?: (message: string) => void;
		onStart?: (info: {
			mode: HlsMode;
			startSegment: number;
			audioIndex: number;
			host: boolean;
		}) => void;
	},
): Promise<HlsRunner> {
	await pendingStarts.get(session.id)?.catch(() => undefined);
	const existing = hlsRunners.get(session.id);
	if (
		isRunnerReusable(
			existing,
			options.mode,
			options.audioIndex,
			options.segmentIndex,
		)
	) {
		existing.highestRequested = Math.max(
			existing.highestRequested,
			options.segmentIndex,
		);
		return existing;
	}

	const startPromise = startRunner({
		session,
		mode: options.mode,
		audioIndex: options.audioIndex,
		startSegment: options.segmentIndex,
		onError: options.onError,
	});
	pendingStarts.set(session.id, startPromise);
	try {
		const runner = await startPromise;
		options.onStart?.({
			mode: runner.mode,
			startSegment: runner.startSegment,
			audioIndex: options.audioIndex,
			host: Boolean(runner.hostFfmpeg),
		});
		runner.highestRequested = Math.max(
			runner.highestRequested,
			options.segmentIndex,
		);
		return runner;
	} finally {
		if (pendingStarts.get(session.id) === startPromise) {
			pendingStarts.delete(session.id);
		}
	}
}

/** Pre-warm an HLS runner immediately after probe completes. */
export async function prewarmHlsSession(
	session: TranscodeSessionEntry,
	options: {
		audioIndex: number;
		startAtSeconds: number;
		onStart?: (info: {
			mode: HlsMode;
			startSegment: number;
			audioIndex: number;
			host: boolean;
		}) => void;
	},
): Promise<HlsMode> {
	const startSegment = Math.max(
		0,
		Math.floor(options.startAtSeconds / HLS_SEGMENT_SECONDS),
	);
	const mode = resolveHlsMode(session, options.startAtSeconds);
	await ensureRunner(session, {
		mode,
		audioIndex: options.audioIndex,
		segmentIndex: mode === "fmp4" ? 0 : startSegment,
		onStart: options.onStart,
	});
	return mode;
}

/** Read the dynamic fMP4 EVENT playlist, waiting for the first segment (`seg_0.m4s`) to be ready. */
export async function readHlsEventPlaylist(
	session: TranscodeSessionEntry,
	options: {
		audioIndex: number;
		signal?: AbortSignal;
		onError?: (message: string) => void;
		onStart?: (info: {
			mode: HlsMode;
			startSegment: number;
			audioIndex: number;
			host: boolean;
		}) => void;
	},
): Promise<string> {
	const runner = await ensureRunner(session, {
		mode: "fmp4",
		audioIndex: options.audioIndex,
		segmentIndex: 0,
		onError: options.onError,
		onStart: options.onStart,
	});
	const m3u8File = path.join(runner.dir, "live.m3u8");
	const deadline = Date.now() + SEGMENT_WAIT_TIMEOUT_MS;
	let lastHostPoll = 0;

	while (Date.now() < deadline) {
		if (options.signal?.aborted) {
			throw new Error("HLS playlist request aborted");
		}
		if (runner.killed) {
			throw new Error("HLS runner replaced");
		}
		if (fs.existsSync(m3u8File)) {
			// biome-ignore lint/performance/noAwaitInLoops: polling until first fMP4 segment commits
			const content = await fsp.readFile(m3u8File, "utf8");
			if (content.includes("seg_0.m4s")) {
				return rewriteFmp4Playlist(content, options.audioIndex);
			}
		}
		lastHostPoll = await checkHostStatusIfDue(session.id, runner, lastHostPoll);
		if (runner.exited) {
			throw new Error(runner.exitError ?? "HLS fMP4 playlist unavailable");
		}
		await new Promise((resolve) => setTimeout(resolve, SEGMENT_POLL_MS));
	}
	throw new Error("Timed out waiting for fMP4 HLS playlist");
}

/** Return bytes for `init.mp4` or `seg_<index>.m4s` from the active fMP4 runner. */
export async function readHlsFmp4Segment(
	session: TranscodeSessionEntry,
	options: {
		filename: string;
		audioIndex: number;
		segmentIndex: number;
		signal?: AbortSignal;
		onError?: (message: string) => void;
	},
): Promise<Buffer> {
	const runner = await ensureRunner(session, {
		mode: "fmp4",
		audioIndex: options.audioIndex,
		segmentIndex: options.segmentIndex,
		onError: options.onError,
	});
	return waitForFile({
		sessionId: session.id,
		runner,
		file: path.join(runner.dir, options.filename),
		label: `fMP4 ${options.filename}`,
		signal: options.signal,
	});
}

/** Return the MPEG-TS bytes for `segmentIndex`, starting or reusing the session's HLS ffmpeg writer. */
export async function readHlsSegment(
	session: TranscodeSessionEntry,
	options: {
		audioIndex: number;
		segmentIndex: number;
		signal?: AbortSignal;
		onError?: (message: string) => void;
		onStart?: (info: {
			mode: HlsMode;
			startSegment: number;
			audioIndex: number;
			host: boolean;
		}) => void;
	},
): Promise<Buffer> {
	const runner = await ensureRunner(session, {
		mode: "ts",
		audioIndex: options.audioIndex,
		segmentIndex: options.segmentIndex,
		onError: options.onError,
		onStart: options.onStart,
	});
	const data = await waitForFile({
		sessionId: session.id,
		runner,
		file: segmentPath(runner.dir, options.segmentIndex),
		label: `HLS segment ${options.segmentIndex}`,
		signal: options.signal,
	});
	pruneOldSegments(runner, options.segmentIndex);
	return data;
}

function sumM3u8Duration(raw: string): number {
	let total = 0;
	for (const match of raw.matchAll(/#EXTINF:([0-9.]+)/g)) {
		total += Number(match[1]);
	}
	return total;
}

async function waitForFmp4Window(
	sessionId: string,
	runner: HlsRunner,
	windowEnd: number,
	signal?: AbortSignal,
): Promise<void> {
	const m3u8File = path.join(runner.dir, "live.m3u8");
	const deadline = Date.now() + SEGMENT_WAIT_TIMEOUT_MS;
	let lastHostPoll = 0;

	while (Date.now() < deadline) {
		if (signal?.aborted) {
			throw new Error("HLS subtitle request aborted");
		}
		if (runner.killed) {
			return;
		}
		if (fs.existsSync(m3u8File)) {
			// biome-ignore lint/performance/noAwaitInLoops: polling until fMP4 segment time covers subtitle window
			const content = await fsp.readFile(m3u8File, "utf8");
			if (
				content.includes("#EXT-X-ENDLIST") ||
				sumM3u8Duration(content) >= windowEnd
			) {
				return;
			}
		}
		lastHostPoll = await checkHostStatusIfDue(sessionId, runner, lastHostPoll);
		if (runner.exited) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, SEGMENT_POLL_MS));
	}
}

/** Return the WebVTT cues for embedded subtitle track `subtitleId` within `segmentIndex`. */
export async function readHlsEmbeddedSubtitleSegment(
	session: TranscodeSessionEntry,
	options: {
		subtitleId: number;
		mode: HlsMode;
		audioIndex: number;
		segmentIndex: number;
		signal?: AbortSignal;
		onError?: (message: string) => void;
		onStart?: (info: {
			mode: HlsMode;
			startSegment: number;
			audioIndex: number;
			host: boolean;
		}) => void;
	},
): Promise<string> {
	const runner = await ensureRunner(session, {
		mode: options.mode,
		audioIndex: options.audioIndex,
		segmentIndex: options.mode === "fmp4" ? 0 : options.segmentIndex,
		onError: options.onError,
		onStart: options.onStart,
	});
	const windowStart = options.segmentIndex * HLS_SEGMENT_SECONDS;
	const windowEnd = windowStart + HLS_SEGMENT_SECONDS;
	if (runner.mode === "fmp4") {
		await waitForFmp4Window(session.id, runner, windowEnd, options.signal);
	} else {
		await waitForFile({
			sessionId: session.id,
			runner,
			file: segmentPath(runner.dir, options.segmentIndex),
			label: `HLS segment ${options.segmentIndex}`,
			signal: options.signal,
		});
	}
	const vttFile = path.join(runner.dir, `sub_${options.subtitleId}.vtt`);
	const raw = fs.existsSync(vttFile) ? await fsp.readFile(vttFile, "utf8") : "";
	const baseOffset = runner.startSegment * HLS_SEGMENT_SECONDS;
	const ptsOffset = runner.mode === "fmp4" ? 0 : HLS_MPEGTS_START_PTS;
	return sliceWebVttWindow(
		raw,
		baseOffset,
		{ start: windowStart, end: windowEnd },
		ptsOffset,
	);
}
