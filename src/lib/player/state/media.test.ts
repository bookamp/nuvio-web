import { describe, expect, it, vi } from "vitest";
import { openFixSession, resolveEffectiveDuration } from "./media.svelte.ts";

const PREF = { languages: ["eng"], track: null };

describe("openFixSession server transcode opt-in gate", () => {
	it("keeps in-browser transmux active when server transcoding is disabled", async () => {
		const browserSession = {
			audioTracks: [],
			activeAudioTrack: 0,
			selectAudioTrack: vi.fn(),
			attach: vi.fn(() => () => {}),
			dispose: vi.fn(),
		};
		const prepareInBrowser = vi.fn(async () => browserSession as never);
		const prepareOnServer = vi.fn();

		const result = await openFixSession(
			"https://example.test/a.mkv",
			"container",
			PREF,
			{
				audioRisky: false,
				serverTranscodeEnabled: false,
				videoBlocked: false,
				prepareInBrowser,
				prepareOnServer,
			},
		);

		expect(result).toBe(browserSession);
		expect(prepareInBrowser).toHaveBeenCalledOnce();
		expect(prepareOnServer).not.toHaveBeenCalled();
	});

	it("returns null without contacting server transcode when disabled", async () => {
		const prepareInBrowser = vi.fn(async () => null);
		const prepareOnServer = vi.fn();

		const containerNull = await openFixSession(
			"https://example.test/a.mkv",
			"silent",
			PREF,
			{
				audioRisky: true,
				serverTranscodeEnabled: false,
				videoBlocked: false,
				prepareInBrowser,
				prepareOnServer,
			},
		);
		const videoBlocked = await openFixSession(
			"https://example.test/hevc.mkv",
			"video",
			PREF,
			{
				audioRisky: false,
				serverTranscodeEnabled: false,
				videoBlocked: true,
				prepareInBrowser,
				prepareOnServer,
			},
		);

		expect(containerNull).toBeNull();
		expect(videoBlocked).toBeNull();
		expect(prepareOnServer).not.toHaveBeenCalled();
	});

	it("invokes server transcode fallback when operator opt-in is enabled", async () => {
		const serverSession = {
			audioTracks: [],
			activeAudioTrack: 0,
			selectAudioTrack: vi.fn(),
			attach: vi.fn(() => () => {}),
			dispose: vi.fn(),
		};
		const prepareInBrowser = vi.fn(async () => null);
		const prepareOnServer = vi.fn(async () => serverSession as never);

		const result = await openFixSession(
			"https://example.test/hevc.mkv",
			"video",
			PREF,
			{
				audioRisky: false,
				serverTranscodeEnabled: true,
				videoBlocked: true,
				headers: { referer: "https://example.test" },
				prepareInBrowser,
				prepareOnServer,
			},
		);

		expect(result).toBe(serverSession);
		expect(prepareOnServer).toHaveBeenCalledWith(
			"https://example.test/hevc.mkv",
			PREF,
			{
				headers: { referer: "https://example.test" },
				forceVideoTranscode: true,
				forceAudioTranscode: false,
			},
		);
	});

	it("falls back to server transcode on probe when container is unsupported even without audio/video codec flags", async () => {
		const serverSession = {
			audioTracks: [],
			activeAudioTrack: 0,
			selectAudioTrack: vi.fn(),
			attach: vi.fn(() => () => {}),
			dispose: vi.fn(),
		};
		const prepareInBrowser = vi.fn(async () => null);
		const prepareOnServer = vi.fn(async () => serverSession as never);

		const skipped = await openFixSession(
			"https://example.test/movie.mp4",
			"probe",
			PREF,
			{
				audioRisky: false,
				serverTranscodeEnabled: true,
				videoBlocked: false,
				containerBlocked: false,
				prepareInBrowser,
				prepareOnServer,
			},
		);
		expect(skipped).toBeNull();
		expect(prepareOnServer).not.toHaveBeenCalled();

		const rescued = await openFixSession(
			"https://example.test/movie.mkv",
			"probe",
			PREF,
			{
				audioRisky: false,
				serverTranscodeEnabled: true,
				videoBlocked: false,
				containerBlocked: true,
				prepareInBrowser,
				prepareOnServer,
			},
		);
		expect(rescued).toBe(serverSession);
		expect(prepareOnServer).toHaveBeenCalledWith(
			"https://example.test/movie.mkv",
			PREF,
			{
				headers: undefined,
				forceVideoTranscode: false,
				forceAudioTranscode: false,
			},
		);
	});

	it("skips in-browser transmuxing on iOS WebKit when server transcoding is enabled", async () => {
		const serverSession = {
			audioTracks: [],
			activeAudioTrack: 0,
			selectAudioTrack: vi.fn(),
			attach: vi.fn(() => () => {}),
			dispose: vi.fn(),
		};
		const prepareInBrowser = vi.fn();
		const prepareOnServer = vi.fn(async () => serverSession as never);

		const result = await openFixSession(
			"https://example.test/4k-hevc.mkv",
			"probe",
			PREF,
			{
				audioRisky: true,
				serverTranscodeEnabled: true,
				videoBlocked: false,
				containerBlocked: true,
				skipBrowserTransmux: true,
				prepareInBrowser,
				prepareOnServer,
			},
		);

		expect(result).toBe(serverSession);
		expect(prepareInBrowser).not.toHaveBeenCalled();
		expect(prepareOnServer).toHaveBeenCalledOnce();
	});

	it("still allows in-browser transmuxing on iOS WebKit when server transcoding is disabled", async () => {
		const browserSession = {
			audioTracks: [],
			activeAudioTrack: 0,
			selectAudioTrack: vi.fn(),
			attach: vi.fn(() => () => {}),
			dispose: vi.fn(),
		};
		const prepareInBrowser = vi.fn(async () => browserSession as never);
		const prepareOnServer = vi.fn();

		const result = await openFixSession(
			"https://example.test/4k-hevc.mkv",
			"container",
			PREF,
			{
				audioRisky: true,
				serverTranscodeEnabled: false,
				videoBlocked: false,
				containerBlocked: true,
				skipBrowserTransmux: true,
				prepareInBrowser,
				prepareOnServer,
			},
		);

		expect(result).toBe(browserSession);
		expect(prepareInBrowser).toHaveBeenCalledOnce();
		expect(prepareOnServer).not.toHaveBeenCalled();
	});

	it("forwards startAt into server transcode preparation when specified", async () => {
		const serverSession = {
			audioTracks: [],
			activeAudioTrack: 0,
			selectAudioTrack: vi.fn(),
			attach: vi.fn(() => () => {}),
			dispose: vi.fn(),
		};
		const prepareOnServer = vi.fn(async () => serverSession as never);

		await openFixSession("https://example.test/movie.mkv", "video", PREF, {
			audioRisky: false,
			serverTranscodeEnabled: true,
			videoBlocked: true,
			startAt: 420,
			prepareOnServer,
		});

		expect(prepareOnServer).toHaveBeenCalledWith(
			"https://example.test/movie.mkv",
			PREF,
			{
				headers: undefined,
				forceVideoTranscode: true,
				forceAudioTranscode: false,
				startAt: 420,
			},
		);
	});
});

describe("resolveEffectiveDuration", () => {
	it("prefers finite positive element duration, falling back to probed session duration for growing fMP4 HLS", () => {
		expect(resolveEffectiveDuration(7768.2, 7768.2)).toBe(7768.2);
		expect(resolveEffectiveDuration(Number.POSITIVE_INFINITY, 7768.224)).toBe(
			7768.224,
		);
		expect(resolveEffectiveDuration(Number.NaN, 120)).toBe(120);
		expect(resolveEffectiveDuration(Number.POSITIVE_INFINITY, 0)).toBe(0);
	});
});
