import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	getActiveHlsMode: vi.fn(),
	normalizeHlsWebVtt: vi.fn(),
}));

vi.mock("@sveltejs/kit", () => ({
	error: (status: number, message: string) => {
		throw Object.assign(new Error(message), { status });
	},
	json: (data: unknown) => Response.json(data),
}));

vi.mock("#lib/server/transcode.js", () => ({
	transcodeStore: {
		get: mocks.get,
	},
}));

vi.mock("#lib/server/transcode-hls.js", () => ({
	getActiveHlsMode: mocks.getActiveHlsMode,
}));

vi.mock("#lib/server/transcode-hls-subtitles.js", () => ({
	HLS_MPEGTS_START_PTS: 126_000,
	normalizeHlsWebVtt: mocks.normalizeHlsWebVtt,
}));

import { Container, SERVER_TRANSCODE } from "#lib/services/index.js";
import { POST } from "./+server.ts";

function makeLocals(
	enabled: boolean,
	session: { accountKey: string } | null = { accountKey: "acct-1" },
) {
	return {
		services: new Container("test").provide(SERVER_TRANSCODE, enabled),
		session,
	};
}

describe("POST /api/player/transcode/[id]/subtitles", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("validates feature flag, auth, session, and JSON payload", async () => {
		await expect(
			POST({
				params: { id: "s1" },
				request: new Request("http://localhost/subtitles", {
					method: "POST",
					body: "{}",
				}),
				locals: makeLocals(false),
			} as never),
		).rejects.toMatchObject({ status: 404 });

		await expect(
			POST({
				params: { id: "s1" },
				request: new Request("http://localhost/subtitles", {
					method: "POST",
					body: "{}",
				}),
				locals: makeLocals(true, null),
			} as never),
		).rejects.toMatchObject({ status: 401 });

		mocks.get.mockReturnValueOnce(null);
		await expect(
			POST({
				params: { id: "missing" },
				request: new Request("http://localhost/subtitles", {
					method: "POST",
					body: "{}",
				}),
				locals: makeLocals(true),
			} as never),
		).rejects.toMatchObject({ status: 404 });

		mocks.get.mockReturnValue({ id: "s1" });
		for (const body of [
			"not-json",
			"null",
			JSON.stringify({ key: "", vtt: "WEBVTT" }),
			JSON.stringify({ key: "k", vtt: "x".repeat(2 * 1024 * 1024 + 1) }),
		]) {
			await expect(
				POST({
					params: { id: "s1" },
					request: new Request("http://localhost/subtitles", {
						method: "POST",
						body,
					}),
					locals: makeLocals(true),
				} as never),
			).rejects.toMatchObject({ status: 400 });
		}
	});

	it("stores normalized addon subtitles and reuses existing keys", async () => {
		const session: {
			id: string;
			hlsMode?: string;
			addonSubtitles?: Map<string, unknown>;
		} = { id: "s1" };
		mocks.get.mockReturnValue(session);
		mocks.getActiveHlsMode.mockReturnValueOnce("ts");
		mocks.normalizeHlsWebVtt.mockImplementation(
			(vtt: string, pts: number) => `${pts}:${vtt}`,
		);

		const res1 = await POST({
			params: { id: "s1" },
			request: new Request("http://localhost/subtitles", {
				method: "POST",
				body: JSON.stringify({
					key: "sub-en",
					label: "  English  ",
					language: " en ",
					vtt: "WEBVTT\n\nHi",
				}),
			}),
			locals: makeLocals(true),
		} as never);
		expect(await res1.json()).toEqual({ subId: "addon-0" });
		expect(session.addonSubtitles?.get("0")).toEqual({
			id: "0",
			key: "sub-en",
			label: "English",
			language: "en",
			vtt: "126000:WEBVTT\n\nHi",
		});

		session.hlsMode = "fmp4";
		const res2 = await POST({
			params: { id: "s1" },
			request: new Request("http://localhost/subtitles", {
				method: "POST",
				body: JSON.stringify({
					key: "sub-en",
					label: "   ",
					vtt: "WEBVTT\n\nUpdated",
				}),
			}),
			locals: makeLocals(true),
		} as never);
		expect(await res2.json()).toEqual({ subId: "addon-0" });
		expect(session.addonSubtitles?.get("0")).toEqual({
			id: "0",
			key: "sub-en",
			label: "Subtitles",
			language: "",
			vtt: "0:WEBVTT\n\nUpdated",
		});
	});
});
