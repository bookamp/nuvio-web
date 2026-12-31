import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	getActiveHlsMode: vi.fn(),
	buildHlsSubtitlePlaylist: vi.fn(),
}));

vi.mock("@sveltejs/kit", () => ({
	error: (status: number, message: string) => {
		throw Object.assign(new Error(message), { status });
	},
}));

vi.mock("#lib/server/transcode.js", () => ({
	transcodeStore: {
		get: mocks.get,
	},
}));

vi.mock("#lib/server/transcode-hls.js", () => ({
	HLS_SEGMENT_SECONDS: 4,
	getActiveHlsMode: mocks.getActiveHlsMode,
}));

vi.mock("#lib/server/transcode-hls-subtitles.js", () => ({
	buildHlsSubtitlePlaylist: mocks.buildHlsSubtitlePlaylist,
}));

import { Container, SERVER_TRANSCODE } from "#lib/services/index.js";
import { GET } from "./+server.ts";

function makeLocals(
	enabled: boolean,
	session: { accountKey: string } | null = { accountKey: "acct-1" },
) {
	return {
		services: new Container("test").provide(SERVER_TRANSCODE, enabled),
		session,
	};
}

describe("GET /api/player/transcode/[id]/sub/[track]", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("validates feature flag, auth, session, and invalid track names", () => {
		expect(() =>
			GET({
				params: { id: "s1", track: "addon-0.m3u8" },
				url: new URL("http://localhost/sub/addon-0.m3u8"),
				locals: makeLocals(false),
			} as never),
		).toThrow(expect.objectContaining({ status: 404 }));

		expect(() =>
			GET({
				params: { id: "s1", track: "addon-0.m3u8" },
				url: new URL("http://localhost/sub/addon-0.m3u8"),
				locals: makeLocals(true, null),
			} as never),
		).toThrow(expect.objectContaining({ status: 401 }));

		mocks.get.mockReturnValueOnce(null);
		expect(() =>
			GET({
				params: { id: "missing", track: "addon-0.m3u8" },
				url: new URL("http://localhost/sub/addon-0.m3u8"),
				locals: makeLocals(true),
			} as never),
		).toThrow(expect.objectContaining({ status: 404 }));

		mocks.get.mockReturnValueOnce({ id: "s1", info: {} });
		expect(() =>
			GET({
				params: { id: "s1", track: "weird.txt" },
				url: new URL("http://localhost/sub/weird.txt"),
				locals: makeLocals(true),
			} as never),
		).toThrow(expect.objectContaining({ status: 400 }));
	});

	it("serves addon and embedded subtitle playlists or returns 404 when absent", async () => {
		const session = {
			id: "s1",
			info: {
				duration: 120,
				subtitleTracks: [{ id: 2, label: "French" }],
			},
			addonSubtitles: new Map([["0", { id: "0" }]]),
		};

		mocks.get.mockReturnValueOnce(session);
		expect(() =>
			GET({
				params: { id: "s1", track: "addon-9.m3u8" },
				url: new URL("http://localhost/sub/addon-9.m3u8"),
				locals: makeLocals(true),
			} as never),
		).toThrow(expect.objectContaining({ status: 404 }));

		mocks.get.mockReturnValueOnce(session);
		mocks.buildHlsSubtitlePlaylist.mockReturnValueOnce("#EXTM3U\naddon");
		const addonRes = await GET({
			params: { id: "s1", track: "addon-0.m3u8" },
			url: new URL("http://localhost/sub/addon-0.m3u8"),
			locals: makeLocals(true),
		} as never);
		expect(await addonRes.text()).toBe("#EXTM3U\naddon");
		expect(mocks.buildHlsSubtitlePlaylist).toHaveBeenCalledWith({
			durationSeconds: 120,
			segmentSeconds: 4,
			trackPath: "addon-0",
			singleFile: true,
		});

		mocks.get.mockReturnValueOnce(session);
		expect(() =>
			GET({
				params: { id: "s1", track: "emb-9.m3u8" },
				url: new URL("http://localhost/sub/emb-9.m3u8"),
				locals: makeLocals(true),
			} as never),
		).toThrow(expect.objectContaining({ status: 404 }));

		mocks.get.mockReturnValueOnce(session);
		mocks.getActiveHlsMode.mockReturnValueOnce("fmp4");
		mocks.buildHlsSubtitlePlaylist.mockReturnValueOnce("#EXTM3U\nemb");
		const embRes = await GET({
			params: { id: "s1", track: "emb-2.m3u8" },
			url: new URL("http://localhost/sub/emb-2.m3u8?audio=bad"),
			locals: makeLocals(true),
		} as never);
		expect(await embRes.text()).toBe("#EXTM3U\nemb");
		expect(mocks.buildHlsSubtitlePlaylist).toHaveBeenLastCalledWith({
			durationSeconds: 120,
			segmentSeconds: 4,
			trackPath: "emb-2",
			singleFile: false,
			query: "audio=0&mode=fmp4",
		});
	});
});
