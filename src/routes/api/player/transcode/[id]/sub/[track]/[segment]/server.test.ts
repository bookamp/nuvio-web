import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	getActiveHlsMode: vi.fn(),
	readHlsEmbeddedSubtitleSegment: vi.fn(),
	normalizeHlsWebVtt: vi.fn(),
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
	getActiveHlsMode: mocks.getActiveHlsMode,
	readHlsEmbeddedSubtitleSegment: mocks.readHlsEmbeddedSubtitleSegment,
}));

vi.mock("#lib/server/transcode-hls-subtitles.js", () => ({
	HLS_MPEGTS_START_PTS: 126_000,
	normalizeHlsWebVtt: mocks.normalizeHlsWebVtt,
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

describe("GET /api/player/transcode/[id]/sub/[track]/[segment]", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("validates feature flag, auth, session, segment, and track names", () => {
		expect(() =>
			GET({
				params: { id: "s1", track: "addon-0", segment: "0.vtt" },
				url: new URL("http://localhost/sub/addon-0/0.vtt"),
				request: new Request("http://localhost/sub/addon-0/0.vtt"),
				locals: makeLocals(false),
			} as never),
		).toThrow(expect.objectContaining({ status: 404 }));

		expect(() =>
			GET({
				params: { id: "s1", track: "addon-0", segment: "0.vtt" },
				url: new URL("http://localhost/sub/addon-0/0.vtt"),
				request: new Request("http://localhost/sub/addon-0/0.vtt"),
				locals: makeLocals(true, null),
			} as never),
		).toThrow(expect.objectContaining({ status: 401 }));

		mocks.get.mockReturnValueOnce(null);
		expect(() =>
			GET({
				params: { id: "missing", track: "addon-0", segment: "0.vtt" },
				url: new URL("http://localhost/sub/addon-0/0.vtt"),
				request: new Request("http://localhost/sub/addon-0/0.vtt"),
				locals: makeLocals(true),
			} as never),
		).toThrow(expect.objectContaining({ status: 404 }));

		mocks.get.mockReturnValueOnce({ id: "s1", info: {} });
		expect(() =>
			GET({
				params: { id: "s1", track: "addon-0", segment: "bad.srt" },
				url: new URL("http://localhost/sub/addon-0/bad.srt"),
				request: new Request("http://localhost/sub/addon-0/bad.srt"),
				locals: makeLocals(true),
			} as never),
		).toThrow(expect.objectContaining({ status: 400 }));

		mocks.get.mockReturnValueOnce({ id: "s1", info: {} });
		mocks.getActiveHlsMode.mockReturnValueOnce("ts");
		expect(() =>
			GET({
				params: { id: "s1", track: "unknown-0", segment: "0.vtt" },
				url: new URL("http://localhost/sub/unknown-0/0.vtt"),
				request: new Request("http://localhost/sub/unknown-0/0.vtt"),
				locals: makeLocals(true),
			} as never),
		).toThrow(expect.objectContaining({ status: 400 }));
	});

	it("serves addon subtitles with mode-based PTS alignment and validates bounds", async () => {
		const session = {
			id: "s1",
			hlsMode: "fmp4",
			addonSubtitles: new Map([["0", { id: "0", vtt: "WEBVTT\n\nCue" }]]),
		};

		mocks.get.mockReturnValueOnce(session);
		expect(() =>
			GET({
				params: { id: "s1", track: "addon-0", segment: "1.vtt" },
				url: new URL("http://localhost/sub/addon-0/1.vtt"),
				request: new Request("http://localhost/sub/addon-0/1.vtt"),
				locals: makeLocals(true),
			} as never),
		).toThrow(expect.objectContaining({ status: 404 }));

		mocks.get.mockReturnValueOnce(session);
		mocks.normalizeHlsWebVtt.mockReturnValueOnce("NORMALIZED-FMP4");
		const res = await GET({
			params: { id: "s1", track: "addon-0", segment: "0.vtt" },
			url: new URL("http://localhost/sub/addon-0/0.vtt?mode=fmp4"),
			request: new Request("http://localhost/sub/addon-0/0.vtt?mode=fmp4"),
			locals: makeLocals(true),
		} as never);
		expect(await res.text()).toBe("NORMALIZED-FMP4");
		expect(mocks.normalizeHlsWebVtt).toHaveBeenCalledWith("WEBVTT\n\nCue", 0);

		mocks.get.mockReturnValueOnce(session);
		mocks.normalizeHlsWebVtt.mockReturnValueOnce("NORMALIZED-TS");
		const tsRes = await GET({
			params: { id: "s1", track: "addon-0", segment: "0.vtt" },
			url: new URL("http://localhost/sub/addon-0/0.vtt?mode=ts"),
			request: new Request("http://localhost/sub/addon-0/0.vtt?mode=ts"),
			locals: makeLocals(true),
		} as never);
		expect(await tsRes.text()).toBe("NORMALIZED-TS");
		expect(mocks.normalizeHlsWebVtt).toHaveBeenLastCalledWith(
			"WEBVTT\n\nCue",
			126_000,
		);
	});

	it("serves embedded subtitle segments and maps abort/ffmpeg errors", async () => {
		const session = {
			id: "s1",
			info: { subtitleTracks: [{ id: 1, label: "English" }] },
		};

		mocks.get.mockReturnValueOnce(session);
		mocks.getActiveHlsMode.mockReturnValueOnce("ts");
		expect(() =>
			GET({
				params: { id: "s1", track: "emb-99", segment: "0.vtt" },
				url: new URL("http://localhost/sub/emb-99/0.vtt"),
				request: new Request("http://localhost/sub/emb-99/0.vtt"),
				locals: makeLocals(true),
			} as never),
		).toThrow(expect.objectContaining({ status: 404 }));

		const locals = makeLocals(true);
		mocks.get.mockReturnValueOnce(session);
		mocks.getActiveHlsMode.mockReturnValueOnce("ts");
		mocks.readHlsEmbeddedSubtitleSegment.mockImplementationOnce(
			async (
				_sess: unknown,
				opts: {
					onStart: (info: Record<string, unknown>) => void;
					onError: (msg: string) => void;
				},
			) => {
				opts.onStart({ mode: "ts" });
				opts.onError("sub warn");
				return "WEBVTT\n\nok";
			},
		);
		const okRes = await GET({
			params: { id: "s1", track: "emb-1", segment: "3.vtt" },
			url: new URL("http://localhost/sub/emb-1/3.vtt?audio=bad"),
			request: new Request("http://localhost/sub/emb-1/3.vtt?audio=bad"),
			locals,
		} as never);
		expect(okRes.headers.get("content-type")).toBe("text/vtt; charset=utf-8");
		expect(await okRes.text()).toBe("WEBVTT\n\nok");

		const controller = new AbortController();
		controller.abort();
		mocks.get.mockReturnValueOnce(session);
		mocks.getActiveHlsMode.mockReturnValueOnce("ts");
		mocks.readHlsEmbeddedSubtitleSegment.mockRejectedValueOnce(
			new Error("aborted"),
		);
		await expect(
			GET({
				params: { id: "s1", track: "emb-1", segment: "3.vtt" },
				url: new URL("http://localhost/sub/emb-1/3.vtt"),
				request: new Request("http://localhost/sub/emb-1/3.vtt", {
					signal: controller.signal,
				}),
				locals: makeLocals(true),
			} as never),
		).rejects.toMatchObject({ status: 499 });

		mocks.get.mockReturnValueOnce(session);
		mocks.getActiveHlsMode.mockReturnValueOnce("ts");
		mocks.readHlsEmbeddedSubtitleSegment.mockRejectedValueOnce("raw err");
		await expect(
			GET({
				params: { id: "s1", track: "emb-1", segment: "3.vtt" },
				url: new URL("http://localhost/sub/emb-1/3.vtt"),
				request: new Request("http://localhost/sub/emb-1/3.vtt"),
				locals,
			} as never),
		).rejects.toMatchObject({ status: 502 });
	});
});
