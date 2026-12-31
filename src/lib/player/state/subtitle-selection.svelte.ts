import { tick } from "svelte";
import { toast } from "svelte-sonner";
import { m } from "#lib/i18n/index.js";
import {
	isSubtitleKind,
	type SubtitleCatalog,
} from "./subtitle-catalog.svelte.ts";

export interface SubtitleSelectionState {
	activeCaption: string | null;
	// The track key currently being fetched + converted (drives a row spinner).
	pendingCaption: string | null;
	// Timing nudge (seconds), applied to whichever track is showing.
	subtitleOffset: number;
}

function hlsAddonLabel(option: { name: string; addonName?: string }): string {
	return option.addonName
		? `${option.name} (${option.addonName})`
		: option.name;
}

type CueTimings = WeakMap<TextTrackCue, { start: number; end: number }>;

function shiftCues(
	cues: TextTrackCueList,
	offset: number,
	natural: CueTimings,
) {
	for (const cue of Array.from(cues)) {
		const timing = natural.get(cue) ?? {
			start: cue.startTime,
			end: cue.endTime,
		};
		const start = Math.max(0, timing.start + offset);
		if (cue.startTime !== start) {
			natural.set(cue, timing);
			cue.startTime = start;
			cue.endTime = Math.max(0, timing.end + offset);
		}
	}
}

function showOnly(video: HTMLVideoElement, target: TextTrack | null) {
	for (const track of Array.from(video.textTracks)) {
		if (isSubtitleKind(track)) {
			track.mode = track === target ? "showing" : "disabled";
		}
	}
}

async function resolveReady(
	catalog: SubtitleCatalog,
	state: SubtitleSelectionState,
	key: string,
): Promise<boolean> {
	if (catalog.ready[key]) {
		return true;
	}
	state.pendingCaption = key;
	const ok = await catalog.resolve(key);
	state.pendingCaption = null;
	if (!ok) {
		toast.error(m.player_subtitle_load_failed());
	}
	return ok;
}

function activeTrackKey(
	list: TextTrackList,
	catalog: SubtitleCatalog,
	activeAddon: { key: string; label: string } | null,
): string | null {
	const showing = Array.from(list).find(
		(track) => track.mode === "showing" && isSubtitleKind(track),
	);
	if (!showing) {
		return null;
	}
	if (activeAddon && showing.label === activeAddon.label) {
		return activeAddon.key;
	}
	return catalog.keyOf(showing);
}

function reassertTrackShowing(
	video: HTMLVideoElement | null,
	catalog: SubtitleCatalog,
	activeCaption: string | null,
	activeAddon: { key: string; label: string } | null,
): void {
	if (!(video && activeCaption)) {
		return;
	}
	if (activeAddon) {
		const match = Array.from(video.textTracks).find(
			(track) => isSubtitleKind(track) && track.label === activeAddon.label,
		);
		if (match) {
			showOnly(video, match);
		}
		return;
	}
	const target = catalog.textTrack(activeCaption);
	if (target) {
		showOnly(video, target);
	}
}

async function uploadHlsAddonTrack(input: {
	key: string;
	catalog: SubtitleCatalog;
	state: SubtitleSelectionState;
	upload?: (
		sub: {
			key: string;
			label: string;
			language: string;
			vtt: string;
		} | null,
	) => Promise<boolean>;
}): Promise<{ key: string; label: string } | null> {
	const option = input.catalog.options.find((entry) => entry.key === input.key);
	const vtt = input.catalog.vttText[input.key];
	if (!(option && vtt && input.upload)) {
		return null;
	}
	const label = hlsAddonLabel(option);
	input.state.pendingCaption = input.key;
	const uploaded = await input.upload({
		key: input.key,
		label,
		language: option.lang,
		vtt,
	});
	input.state.pendingCaption = null;
	if (!uploaded) {
		toast.error(m.player_subtitle_load_failed());
		return null;
	}
	input.state.activeCaption = input.key;
	return { key: input.key, label };
}

function isHlsAddonSelection(
	catalog: SubtitleCatalog,
	hlsSubtitles: (() => boolean) | undefined,
	key: string | null,
): boolean {
	if (!(hlsSubtitles?.() && key)) {
		return false;
	}
	const option = catalog.options.find((entry) => entry.key === key);
	return Boolean(option && !("embedded" in option && option.embedded));
}

/**
 * Which caption is showing, and switching it: resolving the picked track's
 * WebVTT blob (via the catalog) before flipping the `<video>`'s own
 * `textTracks`, and shifting the showing track's cues by the timing nudge.
 */
export function createSubtitleSelection(deps: {
	catalog: SubtitleCatalog;
	video: () => HTMLVideoElement | null;
	initialOffset: () => number;
	onOffset: (offset: number) => void;
	hlsSubtitles?: () => boolean;
	setHlsAddonSubtitle?: (
		sub: {
			key: string;
			label: string;
			language: string;
			vtt: string;
		} | null,
	) => Promise<boolean>;
}) {
	const state = $state<SubtitleSelectionState>({
		activeCaption: null,
		pendingCaption: null,
		subtitleOffset: deps.initialOffset(),
	});
	const natural: CueTimings = new WeakMap();
	let activeAddonSub: { key: string; label: string } | null = null;

	function applyOffset() {
		for (const track of Array.from(deps.video()?.textTracks ?? [])) {
			if (track.mode === "showing" && track.cues) {
				shiftCues(track.cues, state.subtitleOffset, natural);
			}
		}
	}

	async function setCaption(key: string | null) {
		if (key && !(await resolveReady(deps.catalog, state, key))) {
			return;
		}
		if (key && isHlsAddonSelection(deps.catalog, deps.hlsSubtitles, key)) {
			const next = await uploadHlsAddonTrack({
				key,
				catalog: deps.catalog,
				state,
				upload: deps.setHlsAddonSubtitle,
			});
			activeAddonSub = next ?? activeAddonSub;
			return;
		}
		await tick();
		const video = deps.video();
		if (!video) {
			return;
		}
		if (activeAddonSub && !key) {
			activeAddonSub = null;
			await deps.setHlsAddonSubtitle?.(null);
		}
		showOnly(video, key ? deps.catalog.textTrack(key) : null);
		state.activeCaption = key;
		applyOffset();
	}

	function nudgeSubtitleOffset(delta: number) {
		state.subtitleOffset = Math.round((state.subtitleOffset + delta) * 10) / 10;
		applyOffset();
		deps.onOffset(state.subtitleOffset);
	}

	$effect(() => {
		const video = deps.video();
		if (!video) {
			return;
		}
		const list = video.textTracks;
		const onChange = () => {
			if (!state.pendingCaption) {
				state.activeCaption = activeTrackKey(
					list,
					deps.catalog,
					activeAddonSub,
				);
			}
		};
		list.addEventListener("change", onChange);
		video.addEventListener("timeupdate", applyOffset);
		return () => {
			list.removeEventListener("change", onChange);
			video.removeEventListener("timeupdate", applyOffset);
		};
	});

	function resetOffset() {
		activeAddonSub = null;
		state.subtitleOffset = deps.initialOffset();
	}

	return {
		state,
		setCaption,
		nudgeSubtitleOffset,
		resetOffset,
		reassert: () =>
			reassertTrackShowing(
				deps.video(),
				deps.catalog,
				state.activeCaption,
				activeAddonSub,
			),
	};
}
