import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlayerTransportActions } from "./transport-actions.svelte.ts";
import type { PlayerTransportState } from "./transport-state.svelte.ts";

function makeState(): PlayerTransportState {
	return {
		paused: false,
		currentTime: 0,
		duration: 120,
		volume: 1,
		muted: false,
		rate: 1,
		fullscreen: false,
		controlsVisible: true,
		loading: false,
		ended: false,
		buffered: [],
	};
}

describe("createPlayerTransportActions.toggleFullscreen", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("uses standard requestFullscreen and exitFullscreen when supported", async () => {
		const exitFullscreen = vi.fn(async () => undefined);
		const requestFullscreen = vi.fn(async () => undefined);
		const doc = {
			fullscreenElement: null as Element | null,
			fullscreenEnabled: true,
			exitFullscreen,
		};
		vi.stubGlobal("document", doc);

		const webkitEnterFullscreen = vi.fn();
		const target = { requestFullscreen } as unknown as Element;
		const wkVideo = {
			webkitEnterFullscreen,
		} as unknown as HTMLVideoElement;

		const actions = createPlayerTransportActions({
			state: makeState(),
			fullscreenTarget: () => target,
			video: () => wkVideo,
			panelOpen: () => false,
		});

		await actions.toggleFullscreen();
		expect(requestFullscreen).toHaveBeenCalledOnce();
		expect(webkitEnterFullscreen).not.toHaveBeenCalled();

		doc.fullscreenElement = target;
		await actions.toggleFullscreen();
		expect(exitFullscreen).toHaveBeenCalledOnce();
	});

	it("falls back to video.webkitEnterFullscreen and webkitExitFullscreen on iPhone WebKit", async () => {
		vi.stubGlobal("document", {
			fullscreenElement: null,
			fullscreenEnabled: false,
			exitFullscreen: vi.fn(),
		});

		const webkitEnterFullscreen = vi.fn();
		const webkitExitFullscreen = vi.fn();
		const wkVideo = {
			webkitDisplayingFullscreen: false,
			webkitSupportsFullscreen: true,
			webkitEnterFullscreen,
			webkitExitFullscreen,
		};
		const target = {} as Element;

		const actions = createPlayerTransportActions({
			state: makeState(),
			fullscreenTarget: () => target,
			video: () => wkVideo as unknown as HTMLVideoElement,
			panelOpen: () => false,
		});

		await actions.toggleFullscreen();
		expect(webkitEnterFullscreen).toHaveBeenCalledOnce();

		wkVideo.webkitDisplayingFullscreen = true;
		await actions.toggleFullscreen();
		expect(webkitExitFullscreen).toHaveBeenCalledOnce();
	});

	it("does not invoke webkitEnterFullscreen when webkitSupportsFullscreen is false", async () => {
		vi.stubGlobal("document", {
			fullscreenElement: null,
			fullscreenEnabled: false,
			exitFullscreen: vi.fn(),
		});

		const webkitEnterFullscreen = vi.fn();
		const wkVideo = {
			webkitDisplayingFullscreen: false,
			webkitSupportsFullscreen: false,
			webkitEnterFullscreen,
		};

		const actions = createPlayerTransportActions({
			state: makeState(),
			fullscreenTarget: () => ({}) as Element,
			video: () => wkVideo as unknown as HTMLVideoElement,
			panelOpen: () => false,
		});

		await actions.toggleFullscreen();
		expect(webkitEnterFullscreen).not.toHaveBeenCalled();
	});
});
