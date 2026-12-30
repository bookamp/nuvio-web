import { m } from "#lib/i18n/index.js";
import type { PlayerTransportState } from "./transport-state.svelte.ts";

// WebKit stalls silently on unsupported containers (e.g. Matroska) instead of
// firing `MEDIA_ERR_SRC_NOT_SUPPORTED`; rescue a direct source that stays at
// `HAVE_NOTHING` without metadata or error.
const NATIVE_STALL_TIMEOUT_MS = 5000;

export function isServerOrBlobSrc(
	elementSrc: string | null | undefined,
): boolean {
	if (!elementSrc) {
		return false;
	}
	return (
		elementSrc.startsWith("blob:") ||
		elementSrc.includes("/api/player/transcode/")
	);
}

export function shouldRecoverStalledNativeLoad(input: {
	src: string;
	loading: boolean;
	elementSrc: string | null;
	readyState: number;
	haveMetadata?: number;
}): boolean {
	const haveMetadata = input.haveMetadata ?? 1;
	return Boolean(
		input.src &&
			input.loading &&
			!input.src.toLowerCase().includes(".m3u8") &&
			input.elementSrc &&
			!isServerOrBlobSrc(input.elementSrc) &&
			input.readyState < haveMetadata,
	);
}

function watchNativeStall(deps: {
	video: () => HTMLVideoElement | null;
	src: () => string;
	loading: () => boolean;
	tryRemux: () => Promise<boolean>;
}) {
	$effect(() => {
		const video = deps.video();
		const src = deps.src();
		if (
			!(video && src && deps.loading()) ||
			src.toLowerCase().includes(".m3u8")
		) {
			return;
		}
		const timer = setTimeout(() => {
			if (
				deps.src() === src &&
				shouldRecoverStalledNativeLoad({
					src,
					loading: deps.loading(),
					elementSrc: video.getAttribute("src") ?? video.src,
					readyState: video.readyState,
					haveMetadata: HTMLMediaElement.HAVE_METADATA,
				})
			) {
				void deps.tryRemux();
			}
		}, NATIVE_STALL_TIMEOUT_MS);
		return () => clearTimeout(timer);
	});
}

function handleUnsupportedSource(
	deps: {
		state: PlayerTransportState;
		src: () => string;
		tryRemux: () => Promise<boolean>;
		onFatal: (message: string) => void;
	},
	src: string,
) {
	void deps.tryRemux().then((fixed) => {
		if (!fixed && deps.src() === src) {
			deps.onFatal(m.player_error_unsupported());
			deps.state.loading = false;
		}
	});
}

function reloadFromLastPosition(
	video: HTMLVideoElement,
	state: PlayerTransportState,
) {
	const resumeAt = state.currentTime;
	state.loading = true;
	video.load();
	video.currentTime = resumeAt;
	void video.play().catch(() => undefined);
}

/**
 * The `<video>` element's load lifecycle: seeking to a saved `startTime` on
 * first metadata (or when it arrives later), the buffering flag, and the one-silent-reload-then-fatal
 * error recovery. Reads and writes the shared transport state rather than
 * owning any of its own.
 */
export function createPlayerLoadLifecycle(deps: {
	state: PlayerTransportState;
	video: () => HTMLVideoElement | null;
	src: () => string;
	startTime: () => number;
	/** Re-mux a file `<video>` refused in the browser. False when it can't. */
	tryRemux: () => Promise<boolean>;
	onFatal: (message: string) => void;
	onEnded?: () => void;
}) {
	let seeded = false;
	// The source `reset()` ran for: the previous one never takes its start time.
	let loadedSrc = "";
	// One silent reload is attempted on a recoverable media error before we
	// surface a fatal screen; reset whenever the source changes.
	let recoveryAttempted = false;

	// New source: clear the flags scoped to the previous stream.
	function reset() {
		loadedSrc = deps.src();
		seeded = false;
		recoveryAttempted = false;
		deps.state.loading = true;
		deps.state.ended = false;
	}

	function onLoadedMetadata() {
		const video = deps.video();
		const startTime = deps.startTime();
		if (!seeded && startTime > 0 && video && deps.src() === loadedSrc) {
			video.currentTime = startTime;
			seeded = true;
		}
	}

	// The resume position can land after metadata did (the page seeds
	// `startTime` from a streamed load / the sync store): seek once when it
	// turns positive, unless the viewer is already past the opening seconds.
	$effect(() => {
		const startTime = deps.startTime();
		const video = deps.video();
		if (
			seeded ||
			deps.src() !== loadedSrc ||
			startTime <= 0 ||
			!video ||
			video.readyState < HTMLMediaElement.HAVE_METADATA
		) {
			return;
		}
		seeded = true;
		if (video.currentTime < 5) {
			video.currentTime = startTime;
		}
	});

	watchNativeStall({
		video: deps.video,
		src: deps.src,
		loading: () => deps.state.loading,
		tryRemux: deps.tryRemux,
	});

	function onWaiting() {
		deps.state.loading = true;
	}

	function onMediaError() {
		const video = deps.video();
		if (deps.src().toLowerCase().includes(".m3u8")) {
			return;
		}
		if (video && isServerOrBlobSrc(video.getAttribute("src") ?? video.src)) {
			deps.onFatal(m.player_error_stream());
			deps.state.loading = false;
			return;
		}
		const mediaError = video?.error;
		const code = mediaError?.code;
		if (!mediaError || code === mediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) {
			handleUnsupportedSource(deps, deps.src());
			return;
		}
		if (!recoveryAttempted && video) {
			recoveryAttempted = true;
			reloadFromLastPosition(video, deps.state);
			return;
		}
		deps.onFatal(m.player_error_stopped());
		deps.state.loading = false;
	}

	function onEndedInternal() {
		deps.state.ended = true;
		deps.onEnded?.();
	}

	return { reset, onLoadedMetadata, onWaiting, onMediaError, onEndedInternal };
}
