import { spawn } from "node:child_process";
import type { FfprobeResult } from "./transcode-hls-subtitles.ts";

const PROBE_TIMEOUT_MS = 15_000;

/** Format sanitized HTTP headers for FFmpeg's `-headers` option. */
export function formatFfmpegHeaders(
	headers: Record<string, string> | undefined,
): string | null {
	if (!headers) {
		return null;
	}
	const lines = Object.entries(headers).map(
		([name, value]) => `${name}: ${value}\r\n`,
	);
	return lines.length > 0 ? lines.join("") : null;
}

/** Probe media streams and container duration using `ffprobe`. */
export function runFfprobe(
	url: string,
	headers: Record<string, string> | undefined,
	signal?: AbortSignal,
): Promise<FfprobeResult> {
	return new Promise((resolve, reject) => {
		const args = [
			"-v",
			"quiet",
			"-print_format",
			"json",
			"-show_format",
			"-show_streams",
		];
		const headerString = formatFfmpegHeaders(headers);
		if (headerString) {
			args.push("-headers", headerString);
		}
		args.push(url);

		const child = spawn("ffprobe", args, {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let settled = false;

		const finish = (fn: () => void) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timeout);
			signal?.removeEventListener("abort", onAbort);
			fn();
		};

		const killChild = () => {
			try {
				child.kill("SIGKILL");
			} catch {
				// already exited
			}
		};

		const onAbort = () => {
			killChild();
			finish(() => reject(new Error("ffprobe aborted")));
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		const timeout = setTimeout(() => {
			killChild();
			finish(() => reject(new Error("ffprobe timed out")));
		}, PROBE_TIMEOUT_MS);

		child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
		child.on("error", (err) => finish(() => reject(err)));
		child.on("close", (code) => {
			if (code !== 0) {
				const msg = Buffer.concat(stderr).toString("utf8").trim();
				finish(() =>
					reject(new Error(msg || `ffprobe exited with code ${code}`)),
				);
				return;
			}
			try {
				const parsed = JSON.parse(
					Buffer.concat(stdout).toString("utf8"),
				) as FfprobeResult;
				finish(() => resolve(parsed));
			} catch (err) {
				finish(() => reject(err));
			}
		});
	});
}
