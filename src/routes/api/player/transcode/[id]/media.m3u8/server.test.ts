import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	buildHlsPlaylist: vi.fn(),
	getActiveHlsMode: vi.fn(),
	readHlsEventPlaylist: vi.fn(),
	resolveHlsMode: vi.fn(),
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
	buildHlsPlaylist: mocks.buildHlsPlaylist,
	getActiveHlsMode: mocks.getActiveHlsMode,
	readHlsEventPlaylist: mocks.readHlsEventPlaylist,
	resolveHlsMode: mocks.resolveHlsMode,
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

describe("GET /api/player/transcode/[id]/media.m3u8", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("enforces feature flag, auth, and session existence", async () => {
		await expect(
			GET({
				params: { id: "s1" },
				url: new URL("http://localhost/api/player/transcode/s1/media.m3u8"),
				request: new Request(
					"http://localhost/api/player/transcode/s1/media.m3u8",
				),
				locals: makeLocals(false),
			} as never),
		).rejects.toMatchObject({ status: 404 });

		await expect(
			GET({
				params: { id: "s1" },
				url: new URL("http://localhost/api/player/transcode/s1/media.m3u8"),
				request: new Request(
					"http://localhost/api/player/transcode/s1/media.m3u8",
				),
				locals: makeLocals(true, null),
			} as never),
		).rejects.toMatchObject({ status: 401 });

		mocks.get.mockReturnValueOnce(null);
		await expect(
			GET({
				params: { id: "missing" },
				url: new URL(
					"http://localhost/api/player/transcode/missing/media.m3u8",
				),
				request: new Request(
					"http://localhost/api/player/transcode/missing/media.m3u8",
				),
				locals: makeLocals(true),
			} as never),
		).rejects.toMatchObject({ status: 404 });
	});

	it("serves VOD TS playlist and dynamic fMP4 playlist with callbacks", async () => {
		const tsSession = { id: "s-ts", info: { duration: 180 } };
		mocks.get.mockReturnValueOnce(tsSession);
		mocks.getActiveHlsMode.mockReturnValueOnce("ts");
		mocks.resolveHlsMode.mockReturnValueOnce("ts");
		mocks.buildHlsPlaylist.mockReturnValueOnce("#EXTM3U\nts-vod");

		const tsRes = await GET({
			params: { id: "s-ts" },
			url: new URL(
				"http://localhost/api/player/transcode/s-ts/media.m3u8?audio=bad",
			),
			request: new Request(
				"http://localhost/api/player/transcode/s-ts/media.m3u8?audio=bad",
			),
			locals: makeLocals(true),
		} as never);
		expect(tsRes.status).toBe(200);
		expect(await tsRes.text()).toBe("#EXTM3U\nts-vod");
		expect(mocks.buildHlsPlaylist).toHaveBeenCalledWith(180, 0);

		const locals = makeLocals(true);
		const fmp4Session = {
			id: "s-fmp4",
			initialStartAt: 5,
			hlsMode: "fmp4",
			info: { duration: 180 },
		};
		mocks.get.mockReturnValueOnce(fmp4Session);
		mocks.resolveHlsMode.mockReturnValueOnce("fmp4");
		mocks.readHlsEventPlaylist.mockImplementationOnce(
			async (
				_sess: unknown,
				opts: {
					onStart: (info: Record<string, unknown>) => void;
					onError: (msg: string) => void;
				},
			) => {
				opts.onStart({ mode: "fmp4", startSegment: 0 });
				opts.onError("transient warning");
				return "#EXTM3U\nfmp4-event";
			},
		);

		const fmp4Res = await GET({
			params: { id: "s-fmp4" },
			url: new URL(
				"http://localhost/api/player/transcode/s-fmp4/media.m3u8?audio=1&mode=fmp4",
			),
			request: new Request(
				"http://localhost/api/player/transcode/s-fmp4/media.m3u8?audio=1&mode=fmp4",
			),
			locals,
		} as never);
		expect(await fmp4Res.text()).toBe("#EXTM3U\nfmp4-event");
		expect(locals.logger.info).toHaveBeenCalled();
		expect(locals.logger.warn).toHaveBeenCalledWith("ffmpeg hls fmp4 error", {
			sessionId: "s-fmp4",
			error: "transient warning",
		});
	});

	it("maps fMP4 failures to 499 when aborted and 502 otherwise", async () => {
		const session = { id: "s-err", hlsMode: "fmp4", info: { duration: 90 } };

		const controller = new AbortController();
		controller.abort();
		mocks.get.mockReturnValueOnce(session);
		mocks.resolveHlsMode.mockReturnValueOnce("fmp4");
		mocks.readHlsEventPlaylist.mockRejectedValueOnce(new Error("aborted"));
		await expect(
			GET({
				params: { id: "s-err" },
				url: new URL("http://localhost/api/player/transcode/s-err/media.m3u8"),
				request: new Request(
					"http://localhost/api/player/transcode/s-err/media.m3u8",
					{ signal: controller.signal },
				),
				locals: makeLocals(true),
			} as never),
		).rejects.toMatchObject({ status: 499 });

		const locals = makeLocals(true);
		mocks.get.mockReturnValueOnce(session);
		mocks.resolveHlsMode.mockReturnValueOnce("fmp4");
		mocks.readHlsEventPlaylist.mockRejectedValueOnce("raw failure");
		await expect(
			GET({
				params: { id: "s-err" },
				url: new URL("http://localhost/api/player/transcode/s-err/media.m3u8"),
				request: new Request(
					"http://localhost/api/player/transcode/s-err/media.m3u8",
				),
				locals,
			} as never),
		).rejects.toMatchObject({ status: 502 });
		expect(locals.logger.warn).toHaveBeenCalledWith(
			"hls event playlist failed",
			{
				sessionId: "s-err",
				error: "raw failure",
			},
		);
	});
});
