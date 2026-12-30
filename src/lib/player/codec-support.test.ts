import { afterEach, describe, expect, it, vi } from "vitest";
import {
	browserCanOpenContainer,
	browserCanPlayCodec,
	browserDecodesDolby,
	codecMimeProbe,
} from "./codec-support.ts";

describe("codecMimeProbe", () => {
	it("maps the codecs we probe", () => {
		expect(codecMimeProbe("HEVC")).toContain("hvc1");
		expect(codecMimeProbe("AV1")).toContain("av01");
		expect(codecMimeProbe("H.264")).toContain("avc1");
	});

	it("returns null for an unrecognised label", () => {
		expect(codecMimeProbe(null)).toBeNull();
		expect(codecMimeProbe("VP9")).toBeNull();
	});
});

describe("browserCanPlayCodec", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("is unknown when the label isn't one we probe", () => {
		expect(browserCanPlayCodec(null)).toBe("unknown");
		expect(browserCanPlayCodec("VP9")).toBe("unknown");
	});

	it("is unsupported for Xvid regardless of APIs", () => {
		expect(browserCanPlayCodec("Xvid")).toBe("unsupported");
	});

	it("defers to MediaSource.isTypeSupported when present", () => {
		vi.stubGlobal("MediaSource", {
			isTypeSupported: (type: string) => type.includes("avc1"),
		});
		expect(browserCanPlayCodec("H.264")).toBe("supported");
		expect(browserCanPlayCodec("HEVC")).toBe("unsupported");
	});

	it("falls back to ManagedMediaSource.isTypeSupported when MediaSource is absent", () => {
		vi.stubGlobal("MediaSource", undefined);
		vi.stubGlobal("ManagedMediaSource", {
			isTypeSupported: (type: string) => type.includes("hvc1"),
		});
		expect(browserCanPlayCodec("HEVC")).toBe("supported");
		expect(browserCanPlayCodec("AV1")).toBe("unsupported");
	});

	it("is unknown when neither probe API exists", () => {
		vi.stubGlobal("MediaSource", undefined);
		vi.stubGlobal("ManagedMediaSource", undefined);
		vi.stubGlobal("document", undefined);
		expect(browserCanPlayCodec("HEVC")).toBe("unknown");
	});
});

describe("browserDecodesDolby", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("is false without a DOM (server rendering), not a throw", () => {
		expect(browserDecodesDolby()).toBe(false);
	});

	it("asks the video element about AC-3 and E-AC-3", () => {
		vi.stubGlobal("document", {
			createElement: () => ({
				canPlayType: (type: string) =>
					type.includes("ec-3") ? "probably" : "",
			}),
		});
		expect(browserDecodesDolby()).toBe(true);
	});
});

describe("browserCanOpenContainer", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("returns unsupported for mkv when WebKit/Safari cannot open Matroska", () => {
		vi.stubGlobal("document", {
			createElement: () => ({
				canPlayType: () => "",
			}),
		});
		expect(
			browserCanOpenContainer(
				"https://cdn.example/resolve/torbox/movie.2026.x265.mkv?token=abc",
			),
		).toBe("unsupported");
	});

	it("returns supported when the browser reports support for Matroska", () => {
		vi.stubGlobal("document", {
			createElement: () => ({
				canPlayType: (type: string) =>
					type === "video/x-matroska" ? "maybe" : "",
			}),
		});
		expect(browserCanOpenContainer("https://cdn.example/movie.MKV")).toBe(
			"supported",
		);
	});

	it("returns unknown for mp4, extensionless URLs, or missing DOM", () => {
		expect(browserCanOpenContainer("https://cdn.example/movie.mkv")).toBe(
			"unknown",
		);
		vi.stubGlobal("document", {
			createElement: () => ({
				canPlayType: () => "",
			}),
		});
		expect(browserCanOpenContainer("https://cdn.example/movie.mp4")).toBe(
			"unknown",
		);
		expect(browserCanOpenContainer("https://cdn.example/stream/12345")).toBe(
			"unknown",
		);
	});
});
