import { afterEach, describe, expect, it, vi } from "vitest";
import { probeHostFfmpeg, toVideoToolboxArgs } from "./host-ffmpeg.ts";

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
	});
});
