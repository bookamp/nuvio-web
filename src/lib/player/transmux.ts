/**
 * Pure helpers for the in-browser audio fix (`transmux-session.ts`) : a file
 * whose audio codec the browser can't decode is re-muxed on the fly, video
 * untouched, audio decoded in WASM and re-encoded to stereo.
 */

export interface TimeRange {
	start: number;
	end: number;
}

/** A keyframe-aligned restart can begin a hair after the time asked for. */
const START_TOLERANCE = 0.5;

/**
 * Seconds buffered past `currentTime` in the range holding it, or 0 when the
 * playhead sits outside every range (a seek the pipeline has to restart for).
 */
export function bufferedAhead(
	ranges: readonly TimeRange[],
	currentTime: number,
): number {
	for (const range of ranges) {
		if (
			range.start <= currentTime + START_TOLERANCE &&
			range.end >= currentTime
		) {
			return range.end - currentTime;
		}
	}
	return 0;
}

/** The MSE type string for the re-muxed fragments, from two codec strings. */
export function transmuxMime(videoCodec: string, audioCodec: string): string {
	return `video/mp4; codecs="${videoCodec}, ${audioCodec}"`;
}

/** A track's own name, else its language, else `fallback`. */
export function audioTrackLabel(
	track: { name: string | null; languageCode: string },
	fallback: string,
): string {
	if (track.name) {
		return track.name;
	}
	return track.languageCode && track.languageCode !== "und"
		? track.languageCode
		: fallback;
}

export interface MediaSourceConstructor {
	new (): MediaSource;
	isTypeSupported?: (type: string) => boolean;
}

/**
 * Returns the browser's MSE constructor (`MediaSource` on desktop/Android/iPadOS,
 * or iOS 17.1+ WebKit's `ManagedMediaSource` on iPhone) along with whether
 * attaching it requires `disableRemotePlayback = true`.
 */
export function resolveMediaSource(): {
	ctor: MediaSourceConstructor;
	managed: boolean;
} | null {
	const globals = globalThis as {
		MediaSource?: MediaSourceConstructor;
		ManagedMediaSource?: MediaSourceConstructor;
	};
	if (globals.MediaSource) {
		return { ctor: globals.MediaSource, managed: false };
	}
	if (globals.ManagedMediaSource) {
		return { ctor: globals.ManagedMediaSource, managed: true };
	}
	return null;
}

/**
 * Creates a `MediaSource` (or `ManagedMediaSource` on iOS WebKit) object URL
 * and sets `disableRemotePlayback = true` when WebKit requires it.
 */
export function createAttachedMediaSource(el: HTMLVideoElement): {
	mediaSource: MediaSource;
	objectUrl: string;
	cleanupRemotePlayback: () => void;
} {
	const resolved = resolveMediaSource();
	if (!resolved) {
		throw new Error("MediaSource is not available in this browser");
	}
	const previousDisableRemotePlayback = el.disableRemotePlayback;
	if (resolved.managed) {
		el.disableRemotePlayback = true;
	}
	const mediaSource = new resolved.ctor();
	const objectUrl = URL.createObjectURL(mediaSource);
	return {
		mediaSource,
		objectUrl,
		cleanupRemotePlayback: () => {
			if (resolved.managed) {
				el.disableRemotePlayback = previousDisableRemotePlayback;
			}
		},
	};
}
