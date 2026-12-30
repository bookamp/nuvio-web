import { describe, expect, it } from "vitest";
import {
	isServerOrBlobSrc,
	shouldRecoverStalledNativeLoad,
} from "./load-lifecycle.svelte.ts";

describe("load-lifecycle HLS & stall helpers", () => {
	it("recognizes blob MSE and server transcode URLs", () => {
		expect(isServerOrBlobSrc("blob:https://nuvio.example/123")).toBe(true);
		expect(
			isServerOrBlobSrc("/api/player/transcode/abc-123/playlist.m3u8?audio=0"),
		).toBe(true);
		expect(isServerOrBlobSrc("https://cdn.example/movie.mkv")).toBe(false);
	});

	it("triggers stall recovery only for direct native streams at HAVE_NOTHING", () => {
		expect(
			shouldRecoverStalledNativeLoad({
				src: "https://cdn.example/stream/123",
				loading: true,
				elementSrc: "https://cdn.example/stream/123",
				readyState: 0,
			}),
		).toBe(true);
		expect(
			shouldRecoverStalledNativeLoad({
				src: "https://cdn.example/stream/123",
				loading: true,
				elementSrc: "/api/player/transcode/abc/playlist.m3u8?audio=0",
				readyState: 0,
			}),
		).toBe(false);
		expect(
			shouldRecoverStalledNativeLoad({
				src: "https://cdn.example/stream/123",
				loading: true,
				elementSrc: "blob:https://nuvio.example/123",
				readyState: 0,
			}),
		).toBe(false);
		expect(
			shouldRecoverStalledNativeLoad({
				src: "https://cdn.example/stream/master.m3u8",
				loading: true,
				elementSrc: "https://cdn.example/stream/master.m3u8",
				readyState: 0,
			}),
		).toBe(false);
		expect(
			shouldRecoverStalledNativeLoad({
				src: "https://cdn.example/stream/123",
				loading: true,
				elementSrc: "https://cdn.example/stream/123",
				readyState: 1,
			}),
		).toBe(false);
	});
});
