import type { HostFfmpegSettings } from "#lib/admin/admin-data.js";

export type HostFfmpegHealth =
	| { ok: true; videotoolbox: boolean }
	| { ok: false; error: string };

const HEALTH_TIMEOUT_MS = 2500;
const CONTROL_TIMEOUT_MS = 5000;

function trimSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

function authHeaders(token: string): Record<string, string> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
	};
	if (token) {
		headers.authorization = `Bearer ${token}`;
	}
	return headers;
}

/** Check whether the configured host ffmpeg runner is reachable and has VideoToolbox. */
export async function probeHostFfmpeg(
	settings: Pick<HostFfmpegSettings, "url" | "token">,
): Promise<HostFfmpegHealth> {
	const base = trimSlash(settings.url);
	if (!base) {
		return { ok: false, error: "Host runner URL is empty" };
	}
	try {
		const response = await fetch(`${base}/health`, {
			headers: settings.token
				? { authorization: `Bearer ${settings.token}` }
				: undefined,
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
		});
		if (!response.ok) {
			return { ok: false, error: `HTTP ${response.status}` };
		}
		const payload = (await response.json()) as {
			ok?: unknown;
			videotoolbox?: unknown;
		};
		if (payload.ok !== true) {
			return { ok: false, error: "ffmpeg binary missing on host" };
		}
		return { ok: true, videotoolbox: payload.videotoolbox === true };
	} catch (cause) {
		return {
			ok: false,
			error: cause instanceof Error ? cause.message : String(cause),
		};
	}
}

const STRIP_PAIR_FLAGS = new Set([
	"-preset",
	"-crf",
	"-sws_flags",
	"-sc_threshold",
	"-threads",
]);

function withYuv420p(filter: string): string {
	return filter.includes("format=") ? filter : `${filter},format=yuv420p`;
}

function appendRewrittenArg(
	out: string[],
	arg: string,
	next: string | undefined,
): number {
	if (STRIP_PAIR_FLAGS.has(arg) && next !== undefined) {
		return 1;
	}
	if (arg === "-vf" && next !== undefined) {
		out.push("-vf", withYuv420p(next));
		return 1;
	}
	if (arg === "-c:v" && next === "libx264") {
		out.push(
			"-c:v",
			"h264_videotoolbox",
			"-b:v",
			"8M",
			"-maxrate",
			"12M",
			"-bufsize",
			"16M",
		);
		return 1;
	}
	out.push(arg);
	return 0;
}

/** Rewrite software `libx264` args to Apple Silicon `h264_videotoolbox` args. */
export function toVideoToolboxArgs(args: string[]): string[] {
	if (!args.includes("libx264")) {
		return args;
	}
	const out: string[] = [];
	let insertedHwaccel = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (!insertedHwaccel && arg === "-i") {
			out.push("-hwaccel", "videotoolbox", "-i");
			insertedHwaccel = true;
			continue;
		}
		i += appendRewrittenArg(out, arg, args[i + 1]);
	}
	return out;
}

export async function startHostHlsJob(
	settings: HostFfmpegSettings,
	jobId: string,
	args: string[],
): Promise<boolean> {
	const base = trimSlash(settings.url);
	if (!(settings.enabled && base)) {
		return false;
	}
	try {
		const response = await fetch(`${base}/hls/start`, {
			method: "POST",
			headers: authHeaders(settings.token),
			body: JSON.stringify({ jobId, args }),
			signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
		});
		return response.ok;
	} catch {
		return false;
	}
}

export async function pollHostHlsStatus(
	settings: HostFfmpegSettings,
	jobId: string,
): Promise<{
	exited: boolean;
	exitError: string | null;
} | null> {
	const base = trimSlash(settings.url);
	if (!(settings.enabled && base)) {
		return null;
	}
	try {
		const response = await fetch(
			`${base}/hls/status/${encodeURIComponent(jobId)}`,
			{
				headers: authHeaders(settings.token),
				signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
			},
		);
		if (!response.ok) {
			return null;
		}
		const payload = (await response.json()) as {
			exited?: unknown;
			exitError?: unknown;
		};
		return {
			exited: payload.exited === true,
			exitError:
				typeof payload.exitError === "string" ? payload.exitError : null,
		};
	} catch {
		return null;
	}
}

export async function stopHostHlsJob(
	settings: HostFfmpegSettings,
	jobId: string,
): Promise<void> {
	const base = trimSlash(settings.url);
	if (!(settings.enabled && base)) {
		return;
	}
	await fetch(`${base}/hls/${encodeURIComponent(jobId)}`, {
		method: "DELETE",
		headers: authHeaders(settings.token),
		signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
	}).catch(() => undefined);
}

/** Open an fMP4 stdout stream from the external host ffmpeg runner, or return null to fall back locally. */
export async function openHostTranscodeStream(
	settings: HostFfmpegSettings,
	args: string[],
	signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array> | null> {
	const base = trimSlash(settings.url);
	if (!(settings.enabled && base)) {
		return null;
	}
	const controller = new AbortController();
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const response = await fetch(`${base}/stream`, {
			method: "POST",
			headers: authHeaders(settings.token),
			body: JSON.stringify({ args }),
			signal: controller.signal,
		});
		if (!(response.ok && response.body)) {
			signal?.removeEventListener("abort", onAbort);
			return null;
		}
		const body = response.body;
		return new ReadableStream<Uint8Array>({
			async start(ctrl) {
				const reader = body.getReader();
				try {
					while (true) {
						// biome-ignore lint/performance/noAwaitInLoops: sequential backpressure-paced HTTP stream relay
						const { done, value } = await reader.read();
						if (done) {
							ctrl.close();
							break;
						}
						ctrl.enqueue(value);
					}
				} catch (err) {
					ctrl.error(err);
				} finally {
					signal?.removeEventListener("abort", onAbort);
				}
			},
			cancel() {
				signal?.removeEventListener("abort", onAbort);
				controller.abort();
				void body.cancel().catch(() => undefined);
			},
		});
	} catch {
		signal?.removeEventListener("abort", onAbort);
		return null;
	}
}

/** Stream from external host runner with VideoToolbox; returns true if handled cleanly. */
export async function pumpHostTranscodeStream(input: {
	settings: HostFfmpegSettings | null | undefined;
	canCopyVideo: boolean;
	args: string[];
	signal: AbortSignal | undefined;
	controller: ReadableStreamDefaultController<Uint8Array>;
	isCleaned: () => boolean;
}): Promise<boolean> {
	if (!(input.settings?.enabled && !input.canCopyVideo)) {
		return false;
	}
	const remote = await openHostTranscodeStream(
		input.settings,
		toVideoToolboxArgs(input.args),
		input.signal,
	);
	if (!remote) {
		return false;
	}
	const reader = remote.getReader();
	try {
		while (!input.isCleaned()) {
			// biome-ignore lint/performance/noAwaitInLoops: sequential backpressure-paced HTTP stream relay
			const { done, value } = await reader.read();
			if (done) {
				if (!input.isCleaned()) {
					input.controller.close();
				}
				return true;
			}
			input.controller.enqueue(value);
		}
		return true;
	} catch {
		return false;
	} finally {
		void reader.cancel().catch(() => undefined);
	}
}
