import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	readHlsFmp4Segment: vi.fn(),
	readHlsSegment: vi.fn(),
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
	readHlsFmp4Segment: mocks.readHlsFmp4Segment,
	readHlsSegment: mocks.readHlsSegment,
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

describe("GET /api/player/transcode/[id]/seg/[segment]", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("validates feature flag, auth, session, and segment format", async () => {
		await expect(
			GET({
				params: { id: "s1", segment: "0.ts" },
				url: new URL("http://localhost/api/player/transcode/s1/seg/0.ts"),
				request: new Request(
					"http://localhost/api/player/transcode/s1/seg/0.ts",
				),
				locals: makeLocals(false),
			} as never),
		).rejects.toMatchObject({ status: 404 });

		await expect(
			GET({
				params: { id: "s1", segment: "0.ts" },
				url: new URL("http://localhost/api/player/transcode/s1/seg/0.ts"),
				request: new Request(
					"http://localhost/api/player/transcode/s1/seg/0.ts",
				),
				locals: makeLocals(true, null),
			} as never),
		).rejects.toMatchObject({ status: 401 });

		mocks.get.mockReturnValueOnce(null);
		await expect(
			GET({
				params: { id: "missing", segment: "0.ts" },
				url: new URL("http://localhost/api/player/transcode/missing/seg/0.ts"),
				request: new Request(
					"http://localhost/api/player/transcode/missing/seg/0.ts",
				),
				locals: makeLocals(true),
			} as never),
		).rejects.toMatchObject({ status: 404 });

		mocks.get.mockReturnValueOnce({ id: "s1" });
		await expect(
			GET({
				params: { id: "s1", segment: "invalid.webm" },
				url: new URL(
					"http://localhost/api/player/transcode/s1/seg/invalid.webm",
				),
				request: new Request(
					"http://localhost/api/player/transcode/s1/seg/invalid.webm",
				),
				locals: makeLocals(true),
			} as never),
		).rejects.toMatchObject({ status: 400 });
	});

	it("serves init.mp4, m4s, and ts segments with logging", async () => {
		const session = { id: "s1" };
		const locals = makeLocals(true);

		mocks.get.mockReturnValueOnce(session);
		mocks.readHlsFmp4Segment.mockImplementationOnce(
			async (_sess: unknown, opts: { onError: (msg: string) => void }) => {
				opts.onError("fmp4 warn");
				return Buffer.from("ftyp");
			},
		);
		const initRes = await GET({
			params: { id: "s1", segment: "init.mp4" },
			url: new URL("http://localhost/api/player/transcode/s1/seg/init.mp4"),
			request: new Request(
				"http://localhost/api/player/transcode/s1/seg/init.mp4",
			),
			locals,
		} as never);
		expect(initRes.headers.get("content-type")).toBe("video/mp4");
		expect(Buffer.from(await initRes.arrayBuffer()).toString()).toBe("ftyp");

		mocks.get.mockReturnValueOnce(session);
		mocks.readHlsFmp4Segment.mockResolvedValueOnce(Buffer.from("moof"));
		const m4sRes = await GET({
			params: { id: "s1", segment: "4.m4s" },
			url: new URL(
				"http://localhost/api/player/transcode/s1/seg/4.m4s?audio=1",
			),
			request: new Request(
				"http://localhost/api/player/transcode/s1/seg/4.m4s?audio=1",
			),
			locals,
		} as never);
		expect(m4sRes.headers.get("content-type")).toBe("video/iso.segment");
		expect(mocks.readHlsFmp4Segment).toHaveBeenLastCalledWith(
			session,
			expect.objectContaining({
				filename: "seg_4.m4s",
				audioIndex: 1,
				segmentIndex: 4,
			}),
		);

		mocks.get.mockReturnValueOnce(session);
		mocks.readHlsSegment.mockImplementationOnce(
			async (
				_sess: unknown,
				opts: {
					onStart: (info: Record<string, unknown>) => void;
					onError: (msg: string) => void;
				},
			) => {
				opts.onStart({ mode: "ts" });
				opts.onError("ts warn");
				return Buffer.from("tsdata");
			},
		);
		const tsRes = await GET({
			params: { id: "s1", segment: "2.ts" },
			url: new URL(
				"http://localhost/api/player/transcode/s1/seg/2.ts?audio=-3",
			),
			request: new Request(
				"http://localhost/api/player/transcode/s1/seg/2.ts?audio=-3",
			),
			locals,
		} as never);
		expect(tsRes.headers.get("content-type")).toBe("video/mp2t");
		expect(Buffer.from(await tsRes.arrayBuffer()).toString()).toBe("tsdata");
		expect(locals.logger.warn).toHaveBeenCalledTimes(2);
	});

	it("maps aborts to 499 and other failures to 502", async () => {
		const session = { id: "s1" };
		const controller = new AbortController();
		controller.abort();

		mocks.get.mockReturnValueOnce(session);
		mocks.readHlsSegment.mockRejectedValueOnce(new Error("aborted"));
		await expect(
			GET({
				params: { id: "s1", segment: "0.ts" },
				url: new URL("http://localhost/api/player/transcode/s1/seg/0.ts"),
				request: new Request(
					"http://localhost/api/player/transcode/s1/seg/0.ts",
					{ signal: controller.signal },
				),
				locals: makeLocals(true),
			} as never),
		).rejects.toMatchObject({ status: 499 });

		const locals = makeLocals(true);
		mocks.get.mockReturnValueOnce(session);
		mocks.readHlsSegment.mockRejectedValueOnce(new Error("boom"));
		await expect(
			GET({
				params: { id: "s1", segment: "0.ts" },
				url: new URL("http://localhost/api/player/transcode/s1/seg/0.ts"),
				request: new Request(
					"http://localhost/api/player/transcode/s1/seg/0.ts",
				),
				locals,
			} as never),
		).rejects.toMatchObject({ status: 502 });

		mocks.get.mockReturnValueOnce(session);
		mocks.readHlsSegment.mockRejectedValueOnce("string failure");
		await expect(
			GET({
				params: { id: "s1", segment: "1.ts" },
				url: new URL("http://localhost/api/player/transcode/s1/seg/1.ts"),
				request: new Request(
					"http://localhost/api/player/transcode/s1/seg/1.ts",
				),
				locals,
			} as never),
		).rejects.toMatchObject({ status: 502 });
	});
});
