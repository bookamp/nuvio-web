import { afterEach, describe, expect, it, vi } from "vitest";
import {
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

		teardown?.();
	});
});
