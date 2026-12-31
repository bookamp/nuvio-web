import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	resolveHlsMode: vi.fn(),
	buildHlsMasterPlaylist: vi.fn(),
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
	resolveHlsMode: mocks.resolveHlsMode,
}));

vi.mock("#lib/server/transcode-hls-subtitles.js", () => ({
	buildHlsMasterPlaylist: mocks.buildHlsMasterPlaylist,
}));

import { Container, LOGGER, SERVER_TRANSCODE } from "#lib/services/index.js";
import { GET } from "./+server.ts";

function makeLocals(
	enabled: boolean,
	session: { accountKey: string } | null = { accountKey: "acct-1" },
) {
	const logger = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
	};
	return {
		services: new Container("test")
			.provide(SERVER_TRANSCODE, enabled)
			.provide(LOGGER, logger as never),
		session,
		logger,
	};
}

describe("GET /api/player/transcode/[id]/playlist.m3u8", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("returns 404 when disabled, 401 when unauthenticated, and 404 for missing session", () => {
		expect(() =>
			GET({
				params: { id: "s1" },
				url: new URL("http://localhost/api/player/transcode/s1/playlist.m3u8"),
				locals: makeLocals(false),
			} as never),
		).toThrow(expect.objectContaining({ status: 404 }));

		expect(() =>
			GET({
				params: { id: "s1" },
				url: new URL("http://localhost/api/player/transcode/s1/playlist.m3u8"),
				locals: makeLocals(true, null),
			} as never),
		).toThrow(expect.objectContaining({ status: 401 }));

		mocks.get.mockReturnValueOnce(null);
		expect(() =>
			GET({
				params: { id: "missing" },
				url: new URL(
					"http://localhost/api/player/transcode/missing/playlist.m3u8",
				),
				locals: makeLocals(true),
			} as never),
		).toThrow(expect.objectContaining({ status: 404 }));
	});

	it("builds and logs master playlist with valid and fallback parameters", async () => {
		const session: {
			id: string;
			initialStartAt: number;
			hlsMode?: string;
			info: {
				videoCodec: string;
				subtitleTracks: Array<{ id: number; label: string }>;
			};
			addonSubtitles: Map<string, { id: string; key: string; label: string }>;
		} = {
			id: "s1",
			initialStartAt: 12,
			info: {
				videoCodec: "hvc1.2.4.L150.B0",
				subtitleTracks: [{ id: 0, label: "English" }],
			},
			addonSubtitles: new Map([["0", { id: "0", key: "k0", label: "Sub" }]]),
		};
		mocks.get.mockReturnValueOnce(session);
		mocks.resolveHlsMode.mockReturnValueOnce("ts");
		mocks.buildHlsMasterPlaylist.mockReturnValueOnce("#EXTM3U\nmaster");

		const locals = makeLocals(true);
		const res = await GET({
			params: { id: "s1" },
			url: new URL(
				"http://localhost/api/player/transcode/s1/playlist.m3u8?audio=2&sub=addon-0&start=40&mode=ts",
			),
			locals,
		} as never);

		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe(
			"application/vnd.apple.mpegurl",
		);
		expect(await res.text()).toBe("#EXTM3U\nmaster");
		expect(session.hlsMode).toBe("ts");
		expect(mocks.resolveHlsMode).toHaveBeenCalledWith(session, 40, "ts");
		expect(mocks.buildHlsMasterPlaylist).toHaveBeenCalledWith({
			audioIndex: 2,
			activeSubId: "addon-0",
			mode: "ts",
			videoCodec: "hvc1.2.4.L150.B0",
			embeddedSubtitles: session.info.subtitleTracks,
			addonSubtitles: [{ id: "0", key: "k0", label: "Sub" }],
		});
		expect(locals.logger.info).toHaveBeenCalled();

		mocks.get.mockReturnValueOnce({
			id: "s2",
			info: { videoCodec: "avc1.640029" },
		});
		mocks.resolveHlsMode.mockReturnValueOnce("fmp4");
		mocks.buildHlsMasterPlaylist.mockReturnValueOnce("#EXTM3U\ndefault");
		const res2 = await GET({
			params: { id: "s2" },
			url: new URL(
				"http://localhost/api/player/transcode/s2/playlist.m3u8?audio=-1",
			),
			locals: makeLocals(true),
		} as never);
		expect(await res2.text()).toBe("#EXTM3U\ndefault");
		expect(mocks.resolveHlsMode).toHaveBeenLastCalledWith(
			expect.objectContaining({ id: "s2" }),
			0,
			null,
		);
		expect(mocks.buildHlsMasterPlaylist).toHaveBeenLastCalledWith(
			expect.objectContaining({
				audioIndex: 0,
				activeSubId: null,
				addonSubtitles: [],
			}),
		);
	});
});
