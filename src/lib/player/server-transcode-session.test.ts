import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareServerTranscode } from "./server-transcode-session.ts";

vi.mock("#lib/i18n/index.js", () => ({
	m: {
		player_error_stream: () => "Stream error",
	},
}));

describe("prepareServerTranscode", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("returns null without probing when neither MediaSource nor ManagedMediaSource exists", async () => {
		vi.stubGlobal("MediaSource", undefined);
		vi.stubGlobal("ManagedMediaSource", undefined);
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);

		const session = await prepareServerTranscode(
			"https://cdn.example/movie.mkv",
			{ languages: ["eng"], track: null },
		);

		expect(session).toBeNull();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("probes server transcode and attaches via ManagedMediaSource on iOS", async () => {
		const addEventListener = vi.fn();
		class FakeManagedMediaSource {
			static isTypeSupported = vi.fn(() => true);
			addEventListener = addEventListener;
		}
		vi.stubGlobal("MediaSource", undefined);
		vi.stubGlobal("ManagedMediaSource", FakeManagedMediaSource);
		vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:ios-transcode");
		vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

		const fetchMock = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						sessionId: "sess-1",
						duration: 120,
						mime: 'video/mp4; codecs="avc1.640029, mp4a.40.2"',
						videoCodec: "avc1.640029",
						canCopyVideo: false,
						audioTracks: [
							{
								id: 0,
								label: "English",
								language: "eng",
								original: true,
								copy: false,
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		);
		vi.stubGlobal("fetch", fetchMock);

		const session = await prepareServerTranscode(
			"https://cdn.example/movie.mkv",
			{ languages: ["eng"], track: null },
		);

		expect(session).not.toBeNull();
		expect(fetchMock).toHaveBeenCalledWith(
			"/api/player/transcode",
			expect.objectContaining({ method: "POST" }),
		);

		const el = {
			disableRemotePlayback: false,
			src: "",
			removeEventListener: vi.fn(),
			removeAttribute: vi.fn(),
			load: vi.fn(),
		} as unknown as HTMLVideoElement;

		const teardown = session?.attach(el, 0, vi.fn());
		expect(el.disableRemotePlayback).toBe(true);
		expect(el.src).toBe("blob:ios-transcode");
		expect(addEventListener).toHaveBeenCalledWith(
			"sourceopen",
			expect.any(Function),
			{ once: true },
		);

		teardown?.();
		expect(el.disableRemotePlayback).toBe(false);
		expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:ios-transcode");
	});
});
