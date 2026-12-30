import { describe, expect, it } from "vitest";
import { shouldRecoverStalledNativeLoad } from "./load-lifecycle.svelte.ts";

describe("shouldRecoverStalledNativeLoad", () => {
	it("returns true when a native non-blob stream stays loading at HAVE_NOTHING", () => {
		expect(
			shouldRecoverStalledNativeLoad({
				src: "https://cdn.example/stream/123",
				loading: true,
				elementSrc: "https://cdn.example/stream/123",
				readyState: 0,
			}),
		).toBe(true);
	});

	it("returns false for blob MSE sources, HLS streams, or once metadata has loaded", () => {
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
