import { afterEach, describe, expect, it, vi } from "vitest";
import {
	preferServerHls,
	prepareServerTranscode,
	ServerHlsSession,
} from "./server-transcode-session.ts";

vi.mock("#lib/i18n/index.js", () => ({
	m: {
		player_error_stream: () => "Stream error",
	},
}));

describe("ServerHlsSession for iOS browsers without MediaSource", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("returns ServerHlsSession when MediaSource is absent and native HLS is supported", async () => {
		vi.stubGlobal("MediaSource", undefined);
		vi.stubGlobal("document", {
			createElement: () => ({
				canPlayType: (type: string) =>
					type === "application/vnd.apple.mpegurl" ? "maybe" : "",
			}),
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({
							sessionId: "hls-1",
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
								{
									id: 1,
									label: "French",
									language: "fre",
									original: false,
									copy: false,
								},
							],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
			),
		);

		const session = await prepareServerTranscode(
			"https://cdn.example/movie.mkv",
			{ languages: ["fr"], track: null },
		);

		expect(session).toBeInstanceOf(ServerHlsSession);
		expect(session?.activeAudioTrack).toBe(1);
		expect(session?.converting).toBe(true);
		expect((session as ServerHlsSession).duration).toBe(120);

		const listeners = new Map<string, () => void>();
		const onAutoplayBlocked = vi.fn();
		const el = {
			src: "",
			currentTime: 0,
			load: vi.fn(),
			play: vi.fn(async () => {
				throw new DOMException("NotAllowed", "NotAllowedError");
			}),
			addEventListener: vi.fn((event: string, fn: () => void) => {
				listeners.set(event, fn);
			}),
			removeEventListener: vi.fn(),
			removeAttribute: vi.fn(),
		} as unknown as HTMLVideoElement;

		const teardown = session?.attach(el, 45, vi.fn(), onAutoplayBlocked);
		expect(el.src).toBe("/api/player/transcode/hls-1/playlist.m3u8?audio=1");

		listeners.get("loadedmetadata")?.();
		await Promise.resolve();
		await Promise.resolve();
		expect(el.currentTime).toBe(45);
		expect(onAutoplayBlocked).toHaveBeenCalledOnce();

		session?.selectAudioTrack(0);
		expect(el.src).toBe("/api/player/transcode/hls-1/playlist.m3u8?audio=0");

		expect(preferServerHls()).toBe(true);

		teardown?.();
	});

	it("returns false for preferServerHls when standard MediaSource exists", () => {
		vi.stubGlobal("MediaSource", class FakeMediaSource {});
		vi.stubGlobal("document", {
			createElement: () => ({
				canPlayType: () => "maybe",
			}),
		});
		expect(preferServerHls()).toBe(false);
	});

	it("uploads addon WebVTT and reloads playlist with ?sub= for iOS fullscreen", async () => {
		vi.stubGlobal("MediaSource", undefined);
		vi.stubGlobal("document", {
			createElement: () => ({
				canPlayType: (type: string) =>
					type === "application/vnd.apple.mpegurl" ? "maybe" : "",
			}),
		});
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/player/transcode") {
				return new Response(
					JSON.stringify({
						sessionId: "hls-sub-1",
						duration: 240,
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
				);
			}
			return new Response(JSON.stringify({ subId: "addon-0" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const session = (await prepareServerTranscode(
			"https://cdn.example/movie.mkv",
			{ languages: ["eng"], track: null },
		)) as ServerHlsSession;

		const el = {
			src: "",
			currentTime: 32,
			load: vi.fn(),
			play: vi.fn(async () => undefined),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			removeAttribute: vi.fn(),
		} as unknown as HTMLVideoElement;
		const teardown = session.attach(el, 0, vi.fn());

		const ok = await session.setAddonSubtitle({
			key: "sub-k1",
			label: "English (OpenSubtitles)",
			language: "en",
			vtt: "WEBVTT\n\n00:01.000 --> 00:03.000\nHi\n",
		});

		expect(ok).toBe(true);
		expect(session.isUploadedAddonLabel("English (OpenSubtitles)")).toBe(true);
		expect(el.src).toBe(
			"/api/player/transcode/hls-sub-1/playlist.m3u8?audio=0&sub=addon-0",
		);
		teardown();
	});

	it("switches from fmp4 EVENT mode to explicit ?mode=ts fallback on seek past buffered edge", async () => {
		vi.stubGlobal("MediaSource", undefined);
		vi.stubGlobal("document", {
			createElement: () => ({
				canPlayType: (type: string) =>
					type === "application/vnd.apple.mpegurl" ? "maybe" : "",
			}),
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({
							sessionId: "hls-fmp4-1",
							duration: 3600,
							mime: 'video/mp4; codecs="hvc1.2.4.L150.B0, mp4a.40.2"',
							videoCodec: "hvc1.2.4.L150.B0",
							canCopyVideo: true,
							audioTracks: [
								{
									id: 0,
									label: "English",
									language: "eng",
									original: true,
									copy: true,
								},
							],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
			),
		);

		const session = (await prepareServerTranscode(
			"https://cdn.example/4k.mkv",
			{ languages: ["eng"], track: null },
			{ startAt: 0 },
		)) as ServerHlsSession;

		const listeners = new Map<string, () => void>();
		const el = {
			src: "",
			currentTime: 0,
			seekable: { length: 1, end: () => 20 },
			load: vi.fn(),
			play: vi.fn(async () => undefined),
			addEventListener: vi.fn((event: string, fn: () => void) => {
				listeners.set(event, fn);
			}),
			removeEventListener: vi.fn(),
			removeAttribute: vi.fn(),
		} as unknown as HTMLVideoElement;

		const teardown = session.attach(el, 0, vi.fn());
		expect(el.src).toBe(
			"/api/player/transcode/hls-fmp4-1/playlist.m3u8?audio=0",
		);

		el.currentTime = 1200;
		listeners.get("seeking")?.();
		expect(el.src).toBe(
			"/api/player/transcode/hls-fmp4-1/playlist.m3u8?audio=0&mode=ts",
		);
		teardown();
	});
});
