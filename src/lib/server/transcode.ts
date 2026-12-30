import { type ChildProcessByStdio, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import type { Readable } from "node:stream";
import type { HostFfmpegSettings } from "#lib/admin/admin-data.js";
import { safeRequestHeaders } from "#lib/core/request-headers.js";
import { audioTrackLabel, transmuxMime } from "#lib/player/transmux.js";
import { pumpHostTranscodeStream } from "./host-ffmpeg.ts";
import { pinnedFetch, safeFetch } from "./safe-fetch.ts";
import { cleanupHlsSession } from "./transcode-hls.ts";
import {
	type AddonSubtitleEntry,
	extractProbeSubtitles,
	type FfprobeResult,
	type FfprobeStream,
	type TranscodeSubtitleTrack,
} from "./transcode-hls-subtitles.ts";
import { formatFfmpegHeaders, runFfprobe } from "./transcode-probe.ts";

export type {
	AddonSubtitleEntry,
	FfprobeResult,
	FfprobeStream,
	TranscodeSubtitleTrack,
};

let cachedFfmpegAvailable: boolean | null = null;

/** Returns true when both `ffmpeg` and `ffprobe` are executable on `PATH` (cached). */
export function probeFfmpegBinaries(force = false): boolean {
	if (!force && cachedFfmpegAvailable !== null) {
		return cachedFfmpegAvailable;
	}
	for (const binary of ["ffmpeg", "ffprobe"] as const) {
		const result = spawnSync(binary, ["-version"], {
			stdio: "ignore",
			timeout: 3000,
		});
		if (result.error || result.status !== 0) {
			cachedFfmpegAvailable = false;
			return false;
		}
	}
	cachedFfmpegAvailable = true;
	return true;
}

/**
 * Server-side transcoding requires explicit opt-in via /admin Settings
 * and working `ffmpeg`/`ffprobe` binaries on the host.
 */
export function resolveServerTranscodeEnabled(
	settingEnabled: boolean,
	logger?: { warn: (message: string) => void },
	hasBinaries: () => boolean = probeFfmpegBinaries,
): boolean {
	if (!settingEnabled) {
		return false;
	}
	if (!hasBinaries()) {
		logger?.warn(
			"Server-side transcoding is enabled in /admin, but ffmpeg/ffprobe were not found on PATH; keeping it disabled.",
		);
		return false;
	}
	return true;
}

const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_SESSIONS = 32;
const COPYABLE_H264_PIX_FMTS = new Set(["yuv420p", "yuvj420p"]);
const COPYABLE_HEVC_PIX_FMTS = new Set(["yuv420p", "yuvj420p", "yuv420p10le"]);

export interface TranscodeAudioTrack {
	id: number;
	streamIndex: number;
	label: string;
	language: string;
	original: boolean;
	codec: string;
	channels: number;
	copy: boolean;
}

export interface TranscodeProbeInfo {
	duration: number;
	videoStreamIndex: number;
	canCopyVideo: boolean;
	videoCodec: string;
	mime: string;
	audioTracks: TranscodeAudioTrack[];
	subtitleTracks?: TranscodeSubtitleTrack[];
}

export interface TranscodeSessionEntry {
	id: string;
	accountKey: string;
	url: string;
	headers?: Record<string, string>;
	info: TranscodeProbeInfo;
	createdAt: number;
	lastUsedAt: number;
	activeProcesses: Set<ChildProcessByStdio<null, Readable, Readable>>;
	addonSubtitles?: Map<string, AddonSubtitleEntry>;
	hostFfmpeg?: HostFfmpegSettings | null;
	initialStartAt?: number;
	hlsMode?: "fmp4" | "ts";
}

/** Build an `avc1.PPCCLL` codec string from ffprobe H.264 profile & level. */
export function avcCodecString(
	profile: string | undefined,
	level: number | undefined,
): string {
	const normalized = (profile ?? "").toLowerCase();
	let prefix = "6400";
	if (normalized.includes("constrained baseline")) {
		prefix = "42e0";
	} else if (normalized.includes("baseline")) {
		prefix = "42c0";
	} else if (normalized.includes("main")) {
		prefix = "4d40";
	}
	const levelNum =
		typeof level === "number" && Number.isFinite(level) && level > 0
			? Math.min(255, Math.round(level))
			: 40;
	const levelHex = levelNum.toString(16).padStart(2, "0");
	return `avc1.${prefix}${levelHex}`;
}

/** Build an `hvc1.<profile>.<compat>.L<level>.B0` codec string from ffprobe HEVC profile & level. */
export function hevcCodecString(
	profile: string | undefined,
	level: number | undefined,
): string {
	const normalized = (profile ?? "").toLowerCase();
	const isMain10 =
		normalized.includes("main 10") || normalized.includes("main10");
	const profileIdc = isMain10 ? "2.4" : "1.6";
	const levelNum =
		typeof level === "number" && Number.isFinite(level) && level > 0
			? Math.round(level)
			: 120;
	return `hvc1.${profileIdc}.L${levelNum}.B0`;
}

export { formatFfmpegHeaders };

/** Derive video copy/transcode plan, MSE MIME type, and audio tracks from ffprobe JSON. */
export function buildProbeInfo(
	probe: FfprobeResult,
	options: {
		forceVideoTranscode?: boolean;
		forceAudioTranscode?: boolean;
		trackFallback?: (number: number) => string;
	} = {},
): TranscodeProbeInfo | null {
	const streams = probe.streams ?? [];
	const video = streams.find(
		(stream) =>
			stream.codec_type === "video" && stream.disposition?.attached_pic !== 1,
	);
	if (!video) {
		return null;
	}

	const canCopyH264 =
		!options.forceVideoTranscode &&
		video.codec_name === "h264" &&
		(!video.pix_fmt || COPYABLE_H264_PIX_FMTS.has(video.pix_fmt));
	const canCopyHevc =
		!options.forceVideoTranscode &&
		video.codec_name === "hevc" &&
		(!video.pix_fmt || COPYABLE_HEVC_PIX_FMTS.has(video.pix_fmt));
	const canCopyVideo = canCopyH264 || canCopyHevc;

	const videoCodec = canCopyH264
		? avcCodecString(video.profile, video.level)
		: canCopyHevc
			? hevcCodecString(video.profile, video.level)
			: "avc1.640029";

	const audioStreams = streams.filter(
		(stream) => stream.codec_type === "audio",
	);
	const audioTracks: TranscodeAudioTrack[] = audioStreams.map(
		(stream, index) => {
			const codec = (stream.codec_name ?? "").toLowerCase();
			const channels = stream.channels ?? 2;
			const language = stream.tags?.language ?? stream.tags?.LANGUAGE ?? "und";
			const title = stream.tags?.title ?? stream.tags?.TITLE ?? null;
			const fallback = options.trackFallback
				? options.trackFallback(index + 1)
				: `Track ${index + 1}`;
			const copy =
				!options.forceAudioTranscode && codec === "aac" && channels <= 2;
			return {
				id: index,
				streamIndex: stream.index,
				label: audioTrackLabel(
					{ name: title, languageCode: language },
					fallback,
				),
				language: language === "und" ? "" : language,
				original: stream.disposition?.original === 1,
				codec,
				channels,
				copy,
			};
		},
	);

	const subtitleTracks = extractProbeSubtitles(streams);

	const mime =
		audioTracks.length > 0
			? transmuxMime(videoCodec, "mp4a.40.2")
			: `video/mp4; codecs="${videoCodec}"`;

	const rawDuration = Number(probe.format?.duration);
	const duration =
		Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;

	return {
		duration,
		videoStreamIndex: video.index,
		canCopyVideo,
		videoCodec,
		mime,
		audioTracks,
		subtitleTracks,
	};
}

/** Build the `ffmpeg` CLI arguments for a fragmented MP4 stream starting at `start` seconds. */
export function buildFfmpegArgs(input: {
	url: string;
	headers?: Record<string, string>;
	info: TranscodeProbeInfo;
	audioIndex: number;
	start: number;
}): string[] {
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
	if (input.start > 0) {
		args.push("-ss", input.start.toFixed(3));
	}
	args.push("-i", input.url);
	args.push("-map", `0:${input.info.videoStreamIndex}`);

	const audio =
		input.info.audioTracks[input.audioIndex] ?? input.info.audioTracks[0];
	if (audio) {
		args.push("-map", `0:${audio.streamIndex}`);
	}

	if (input.info.canCopyVideo) {
		args.push("-c:v", "copy");
		if (input.info.videoCodec.startsWith("hvc1.")) {
			args.push("-tag:v", "hvc1");
		}
	} else {
		args.push(
			"-vf",
			"scale=min(1920\\,iw):-2",
			"-c:v",
			"libx264",
			"-preset",
			"veryfast",
			"-crf",
			"21",
			"-pix_fmt",
			"yuv420p",
			"-profile:v",
			"high",
			"-level",
			"4.1",
			"-g",
			"48",
			"-sc_threshold",
			"0",
			"-threads",
			"4",
		);
	}

	if (audio) {
		if (audio.copy) {
			args.push("-c:a", "copy");
		} else {
			args.push("-c:a", "aac", "-ac", "2", "-b:a", "192k");
		}
	}

	args.push(
		"-sn",
		"-dn",
		"-f",
		"mp4",
		"-movflags",
		"frag_keyframe+empty_moov+default_base_moof",
		"-frag_duration",
		"1000000",
		"pipe:1",
	);
	return args;
}

class TranscodeStore {
	readonly #sessions = new Map<string, TranscodeSessionEntry>();

	prune(now = Date.now()): void {
		for (const [id, entry] of this.#sessions) {
			if (now - entry.lastUsedAt > SESSION_TTL_MS) {
				this.delete(id);
			}
		}
		while (this.#sessions.size >= MAX_SESSIONS) {
			const oldest = [...this.#sessions.values()].sort(
				(a, b) => a.lastUsedAt - b.lastUsedAt,
			)[0];
			if (!oldest) {
				break;
			}
			this.delete(oldest.id);
		}
	}

	async create(input: {
		accountKey: string;
		url: string;
		headers?: unknown;
		forceVideoTranscode?: boolean;
		forceAudioTranscode?: boolean;
		trackFallback?: (number: number) => string;
		hostFfmpeg?: HostFfmpegSettings | null;
		initialStartAt?: number;
		signal?: AbortSignal;
	}): Promise<TranscodeSessionEntry> {
		this.prune();
		const headers = safeRequestHeaders(input.headers);
		// Re-checks SSRF rules on the source URL and every redirect hop.
		const probeResp = await safeFetch(
			input.url,
			pinnedFetch,
			{
				method: "GET",
				headers: { ...headers, range: "bytes=0-0" },
				signal: input.signal,
			},
			{ allowHttp: true },
		);
		await probeResp.body?.cancel().catch(() => undefined);
		if (!probeResp.ok && probeResp.status !== 416) {
			throw new Error(`Upstream returned ${probeResp.status}`);
		}

		const probe = await runFfprobe(input.url, headers, input.signal);
		const info = buildProbeInfo(probe, {
			forceVideoTranscode: input.forceVideoTranscode,
			forceAudioTranscode: input.forceAudioTranscode,
			trackFallback: input.trackFallback,
		});
		if (!info) {
			throw new Error("Source has no playable video stream");
		}

		const id = crypto.randomUUID();
		const now = Date.now();
		const entry: TranscodeSessionEntry = {
			id,
			accountKey: input.accountKey,
			url: input.url,
			headers,
			info,
			createdAt: now,
			lastUsedAt: now,
			activeProcesses: new Set(),
			addonSubtitles: new Map(),
			hostFfmpeg: input.hostFfmpeg ?? null,
			initialStartAt: input.initialStartAt ?? 0,
		};
		this.#sessions.set(id, entry);
		return entry;
	}

	get(id: string, accountKey: string): TranscodeSessionEntry | null {
		const entry = this.#sessions.get(id);
		if (!entry || entry.accountKey !== accountKey) {
			return null;
		}
		entry.lastUsedAt = Date.now();
		return entry;
	}

	delete(id: string, accountKey?: string): boolean {
		const entry = this.#sessions.get(id);
		if (
			!entry ||
			(accountKey !== undefined && entry.accountKey !== accountKey)
		) {
			return false;
		}
		for (const proc of entry.activeProcesses) {
			try {
				proc.kill("SIGKILL");
			} catch {
				// already exited
			}
		}
		entry.activeProcesses.clear();
		cleanupHlsSession(id);
		this.#sessions.delete(id);
		return true;
	}
}

export const transcodeStore = new TranscodeStore();

function killProcesses(
	processes: Iterable<ChildProcessByStdio<null, Readable, Readable>>,
): void {
	for (const proc of processes) {
		try {
			proc.kill("SIGKILL");
		} catch {
			// already exited
		}
	}
}

function failStreamController(
	controller: ReadableStreamDefaultController<Uint8Array>,
	err: Error,
	cleanup: () => void,
	onError?: (message: string) => void,
): void {
	onError?.(err.message);
	cleanup();
	try {
		controller.error(err);
	} catch {
		// already closed
	}
}

function closeStreamController(
	controller: ReadableStreamDefaultController<Uint8Array>,
): void {
	try {
		controller.close();
	} catch {
		// already closed
	}
}

function exitFailureMessage(
	stderr: Buffer[],
	code: number | null,
	signal: NodeJS.Signals | null,
): string {
	const detail = Buffer.concat(stderr).toString("utf8").trim();
	return detail || `ffmpeg exited with ${signal ?? `code ${code}`}`;
}

/** Spawn FFmpeg and expose its fragmented MP4 stdout as a backpressure-aware Web ReadableStream. */
export function openTranscodeStream(
	session: TranscodeSessionEntry,
	options: {
		start: number;
		audioIndex: number;
		signal?: AbortSignal;
		onError?: (message: string) => void;
	},
): ReadableStream<Uint8Array> {
	const args = buildFfmpegArgs({
		url: session.url,
		headers: session.headers,
		info: session.info,
		audioIndex: options.audioIndex,
		start: Math.max(0, options.start),
	});
	let child: ChildProcessByStdio<null, Readable, Readable> | null = null;
	let cleaned = false;
	const cleanup = () => {
		if (cleaned) {
			return;
		}
		cleaned = true;
		options.signal?.removeEventListener("abort", cleanup);
		if (child) {
			session.activeProcesses.delete(child);
			killProcesses([child]);
		}
	};

	return new ReadableStream<Uint8Array>({
		start(controller) {
			killProcesses(session.activeProcesses);
			session.activeProcesses.clear();
			const runLocal = () => {
				if (cleaned) {
					return;
				}
				child = attachLocalFfmpegStream({
					session,
					args,
					controller,
					cleanup: () => {
						cleaned = true;
						cleanup();
					},
					onError: options.onError,
				});
				options.signal?.addEventListener("abort", cleanup, { once: true });
			};
			if (session.hostFfmpeg?.enabled && !session.info.canCopyVideo) {
				void pumpHostTranscodeStream({
					settings: session.hostFfmpeg,
					canCopyVideo: session.info.canCopyVideo,
					args,
					signal: options.signal,
					controller,
					isCleaned: () => cleaned,
				}).then((handled) => {
					if (!handled) {
						runLocal();
					}
				});
				return;
			}
			runLocal();
		},
		pull() {
			child?.stdout.resume();
		},
		cancel: cleanup,
	});
}

function attachLocalFfmpegStream(input: {
	session: TranscodeSessionEntry;
	args: string[];
	controller: ReadableStreamDefaultController<Uint8Array>;
	cleanup: () => void;
	onError?: (message: string) => void;
}): ChildProcessByStdio<null, Readable, Readable> {
	const child = spawn("ffmpeg", input.args, {
		stdio: ["ignore", "pipe", "pipe"],
	});
	input.session.activeProcesses.add(child);
	const stderr: Buffer[] = [];
	let stdoutEnded = false;
	let exitStatus: {
		code: number | null;
		signal: NodeJS.Signals | null;
	} | null = null;
	const finish = () => {
		if (!exitStatus) {
			return;
		}
		if (exitStatus.code !== 0 || exitStatus.signal !== null) {
			const msg = exitFailureMessage(
				stderr,
				exitStatus.code,
				exitStatus.signal,
			);
			failStreamController(
				input.controller,
				new Error(msg),
				input.cleanup,
				input.onError,
			);
			return;
		}
		if (!stdoutEnded) {
			return;
		}
		input.cleanup();
		closeStreamController(input.controller);
	};
	child.stderr.on("data", (chunk: Buffer) => {
		if (stderr.length < 16) {
			stderr.push(chunk);
		}
	});
	child.stdout.on("data", (chunk: Buffer) => {
		try {
			input.controller.enqueue(new Uint8Array(chunk));
			if (
				input.controller.desiredSize !== null &&
				input.controller.desiredSize <= 0
			) {
				child.stdout.pause();
			}
		} catch {
			input.cleanup();
		}
	});
	child.stdout.on("end", () => {
		stdoutEnded = true;
		finish();
	});
	child.on("error", (err) => {
		failStreamController(input.controller, err, input.cleanup, input.onError);
	});
	child.on("close", (code, signal) => {
		input.session.activeProcesses.delete(child);
		exitStatus = { code, signal };
		finish();
	});
	return child;
}
