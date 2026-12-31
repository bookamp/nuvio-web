import { afterEach, describe, expect, it, vi } from "vitest";
import {
	openHostTranscodeStream,
	pollHostHlsStatus,
	probeHostFfmpeg,
	pumpHostTranscodeStream,
	startHostHlsJob,
	stopHostHlsJob,
	toVideoToolboxArgs,
} from "./host-ffmpeg.ts";

describe("toVideoToolboxArgs", () => {
	it("rewrites libx264 args into h264_videotoolbox args with hwaccel and strips software flags", () => {
		const input = [
			"-hide_banner",
			"-loglevel",
			"error",
			"-ss",
			"120.000",
			"-i",
			"https://cdn.example/4k.mkv",
			"-map",
			"0:0",
			"-map",
			"0:1",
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
			"-sc_threshold",
			"0",
			"-threads",
			"4",
			"-f",
			"hls",
			"/tmp/live.m3u8",
		];

		const out = toVideoToolboxArgs(input);
		expect(out).toContain("-hwaccel");
		expect(out).toContain("videotoolbox");
		expect(out.indexOf("-hwaccel")).toBeLessThan(out.indexOf("-i"));
		expect(out).toContain("h264_videotoolbox");
		expect(out).toContain("8M");
		expect(out).toContain("scale=min(1920\\,iw):-2,format=yuv420p");
		expect(out).not.toContain("libx264");
		expect(out).not.toContain("-preset");
		expect(out).not.toContain("-crf");
		expect(out).not.toContain("-sws_flags");
		expect(out).not.toContain("-sc_threshold");
		expect(out).not.toContain("-threads");
	});

	it("returns args untouched when already copying video", () => {
		const copyArgs = ["-i", "https://cdn.example/movie.mkv", "-c:v", "copy"];
		expect(toVideoToolboxArgs(copyArgs)).toEqual(copyArgs);
	});
});

describe("probeHostFfmpeg", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("reports videotoolbox health when the host runner responds ok", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify({ ok: true, videotoolbox: true }), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
			),
		);
		expect(
			await probeHostFfmpeg({
				url: "http://host.docker.internal:8787/",
				token: "abc",
			}),
		).toEqual({ ok: true, videotoolbox: true });
	});

	it("reports failure when URL is empty or runner errors", async () => {
		expect(await probeHostFfmpeg({ url: "", token: "" })).toEqual({
			ok: false,
			error: "Host runner URL is empty",
		});

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("nope", { status: 503 })),
		);
		expect(
			await probeHostFfmpeg({ url: "http://host:8787", token: "" }),
		).toEqual({ ok: false, error: "HTTP 503" });

		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify({ ok: false }), { status: 200 }),
			),
		);
		expect(
			await probeHostFfmpeg({ url: "http://host:8787", token: "" }),
		).toEqual({ ok: false, error: "ffmpeg binary missing on host" });

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("ECONNREFUSED");
			}),
		);
		expect(
			await probeHostFfmpeg({ url: "http://host:8787", token: "" }),
		).toEqual({ ok: false, error: "ECONNREFUSED" });

		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.reject("string error")),
		);
		expect(
			await probeHostFfmpeg({ url: "http://host:8787", token: "" }),
		).toEqual({ ok: false, error: "string error" });
	});
});

describe("host runner HLS and stream controls", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const enabled = { enabled: true, url: "http://host:8787/", token: "tok" };
	const disabled = { enabled: false, url: "http://host:8787", token: "" };

	it("starts, polls, and stops host HLS jobs across success and error paths", async () => {
		expect(await startHostHlsJob(disabled, "job-1", [])).toBe(false);
		expect(await pollHostHlsStatus(disabled, "job-1")).toBeNull();
		await stopHostHlsJob(disabled, "job-1");

		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const u = String(input);
				if (u.endsWith("/hls/start")) {
					return new Response(null, { status: 200 });
				}
				if (u.includes("/hls/status/")) {
					return new Response(
						JSON.stringify({ exited: true, exitError: "crashed" }),
						{ status: 200 },
					);
				}
				return new Response(null, { status: 204 });
			}),
		);

		expect(await startHostHlsJob(enabled, "job-1", ["-i", "x"])).toBe(true);
		expect(await pollHostHlsStatus(enabled, "job-1")).toEqual({
			exited: true,
			exitError: "crashed",
		});
		await stopHostHlsJob(enabled, "job-1");

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 500 })),
		);
		expect(await startHostHlsJob(enabled, "job-1", [])).toBe(false);
		expect(await pollHostHlsStatus(enabled, "job-1")).toBeNull();

		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify({ exited: false, exitError: 123 }), {
						status: 200,
					}),
			),
		);
		expect(await pollHostHlsStatus(enabled, "job-1")).toEqual({
			exited: false,
			exitError: null,
		});

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("network down");
			}),
		);
		expect(await startHostHlsJob(enabled, "job-1", [])).toBe(false);
		expect(await pollHostHlsStatus(enabled, "job-1")).toBeNull();
		await expect(stopHostHlsJob(enabled, "job-1")).resolves.toBeUndefined();
	});

	it("relays host stream chunks, handles cancellation, and falls back on error", async () => {
		expect(await openHostTranscodeStream(disabled, [])).toBeNull();

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 502 })),
		);
		expect(await openHostTranscodeStream(enabled, ["-i", "x"])).toBeNull();

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("boom");
			}),
		);
		expect(await openHostTranscodeStream(enabled, ["-i", "x"])).toBeNull();

		const abortCtrl = new AbortController();
		let fetchSignal: AbortSignal | undefined;
		const body = new ReadableStream<Uint8Array>({
			start(ctrl) {
				ctrl.enqueue(new Uint8Array([1, 2, 3]));
			},
			pull(ctrl) {
				ctrl.error(new Error("read failed"));
			},
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
				fetchSignal = init?.signal ?? undefined;
				return new Response(body, { status: 200 });
			}),
		);
		const stream = await openHostTranscodeStream(
			enabled,
			["-i", "x"],
			abortCtrl.signal,
		);
		expect(stream).not.toBeNull();
		abortCtrl.abort();
		expect(fetchSignal?.aborted).toBe(true);
		const reader = stream?.getReader();
		expect((await reader?.read())?.value).toEqual(new Uint8Array([1, 2, 3]));
		await expect(reader?.read()).rejects.toThrow("read failed");

		const cancelStreamBody = new ReadableStream<Uint8Array>({
			start(ctrl) {
				ctrl.enqueue(new Uint8Array([9]));
			},
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(cancelStreamBody, { status: 200 })),
		);
		const cancellable = await openHostTranscodeStream(enabled, ["-i", "y"]);
		await cancellable?.cancel();
	});

	it("pumps host transcode stream into controller and signals fallback on failure", async () => {
		const chunks: Uint8Array[] = [];
		let closed = false;
		const controller = {
			enqueue: (v: Uint8Array) => chunks.push(v),
			close: () => {
				closed = true;
			},
		} as unknown as ReadableStreamDefaultController<Uint8Array>;

		expect(
			await pumpHostTranscodeStream({
				settings: enabled,
				canCopyVideo: true,
				args: ["-i", "a"],
				signal: undefined,
				controller,
				isCleaned: () => false,
			}),
		).toBe(false);

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 500 })),
		);
		expect(
			await pumpHostTranscodeStream({
				settings: enabled,
				canCopyVideo: false,
				args: ["-i", "a", "-c:v", "libx264"],
				signal: undefined,
				controller,
				isCleaned: () => false,
			}),
		).toBe(false);

		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						new ReadableStream({
							start(ctrl) {
								ctrl.enqueue(new Uint8Array([4, 5]));
								ctrl.close();
							},
						}),
						{ status: 200 },
					),
			),
		);
		expect(
			await pumpHostTranscodeStream({
				settings: enabled,
				canCopyVideo: false,
				args: ["-i", "a", "-c:v", "libx264"],
				signal: undefined,
				controller,
				isCleaned: () => false,
			}),
		).toBe(true);
		expect(chunks).toEqual([new Uint8Array([4, 5])]);
		expect(closed).toBe(true);

		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						new ReadableStream({
							pull(ctrl) {
								ctrl.error(new Error("stream broke"));
							},
						}),
						{ status: 200 },
					),
			),
		);
		expect(
			await pumpHostTranscodeStream({
				settings: enabled,
				canCopyVideo: false,
				args: ["-i", "a", "-c:v", "libx264"],
				signal: undefined,
				controller,
				isCleaned: () => false,
			}),
		).toBe(false);
	});
});
