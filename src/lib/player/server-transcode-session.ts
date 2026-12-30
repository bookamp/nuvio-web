import { m } from "#lib/i18n/index.js";
import { preferredTrackIndex } from "#lib/player/audio-language.js";
import type { AudioTrackOption } from "#lib/player/media.js";
import {
	bufferedAhead,
	createAttachedMediaSource,
	resolveMediaSource,
	type TimeRange,
} from "#lib/player/transmux.js";
import type { AudioPreference } from "#lib/player/transmux-session.js";

const AHEAD_SECONDS = 15;
const PROBE_TIMEOUT_MS = 20_000;

interface ServerAudioTrack extends AudioTrackOption {
	copy: boolean;
}

interface ProbeResponse {
	sessionId: string;
	duration: number;
	mime: string;
	videoCodec: string;
	canCopyVideo: boolean;
	audioTracks: ServerAudioTrack[];
}

export interface ServerTranscodeOptions {
	headers?: Record<string, string>;
	forceVideoTranscode?: boolean;
	forceAudioTranscode?: boolean;
	startAt?: number;
}

interface Attachment {
	el: HTMLVideoElement;
	mediaSource: MediaSource;
	buffer: SourceBuffer;
	mime: string;
	onFatal: (message: string) => void;
	onBufferError: () => void;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const probeDuration = (duration: number): number =>
	Number.isFinite(duration) && duration > 0 ? duration : 0;

const mapProbeAudioTracks = (probe: ProbeResponse): AudioTrackOption[] =>
	probe.audioTracks.map(({ id, label, language, original }) => ({
		id,
		label,
		language,
		original,
	}));

const isConvertingTrack = (probe: ProbeResponse, active: number): boolean =>
	Boolean(probe.audioTracks[active] && !probe.audioTracks[active].copy);

const ranges = (buffered: TimeRanges): TimeRange[] =>
	Array.from({ length: buffered.length }, (_, index) => ({
		start: buffered.start(index),
		end: buffered.end(index),
	}));

const ahead = (el: HTMLVideoElement): number =>
	bufferedAhead(ranges(el.buffered), el.currentTime);

function idle(buffer: SourceBuffer): Promise<void> {
	return buffer.updating
		? new Promise((resolve) =>
				buffer.addEventListener("updateend", () => resolve(), { once: true }),
			)
		: Promise.resolve();
}

function pickInitialTrack(
	tracks: ServerAudioTrack[],
	preference: AudioPreference,
): number {
	if (tracks.length === 0) {
		return -1;
	}
	if (preference.track !== null && tracks[preference.track]) {
		return preference.track;
	}
	const wanted = preferredTrackIndex(tracks, preference.languages);
	return wanted === -1 ? 0 : wanted;
}

async function requestProbe(
	src: string,
	options: ServerTranscodeOptions,
): Promise<ProbeResponse | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
	try {
		const response = await fetch("/api/player/transcode", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				url: src,
				headers: options.headers,
				forceVideoTranscode: options.forceVideoTranscode ?? false,
				forceAudioTranscode: options.forceAudioTranscode ?? false,
				startAt: options.startAt ?? 0,
				preferHls: preferServerHls(),
			}),
			signal: controller.signal,
		});
		if (!response.ok) {
			return null;
		}
		return (await response.json()) as ProbeResponse;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

function deleteServerSession(sessionId: string): void {
	void fetch(`/api/player/transcode/${encodeURIComponent(sessionId)}`, {
		method: "DELETE",
		keepalive: true,
	}).catch(() => undefined);
}

async function probeSupported(
	src: string,
	options: ServerTranscodeOptions,
): Promise<ProbeResponse | null> {
	const mse = resolveMediaSource()?.ctor;
	if (!mse?.isTypeSupported) {
		return null;
	}
	const first = await requestProbe(src, options);
	if (!first) {
		return null;
	}
	if (mse.isTypeSupported(first.mime)) {
		return first;
	}
	deleteServerSession(first.sessionId);
	if (!first.canCopyVideo || options.forceVideoTranscode) {
		return null;
	}
	const retried = await requestProbe(src, {
		...options,
		forceVideoTranscode: true,
	});
	if (retried && mse.isTypeSupported(retried.mime)) {
		return retried;
	}
	if (retried) {
		deleteServerSession(retried.sessionId);
	}
	return null;
}

function supportsNativeHls(): boolean {
	if (
		typeof document === "undefined" ||
		typeof document.createElement !== "function"
	) {
		return false;
	}
	return (
		document
			.createElement("video")
			.canPlayType("application/vnd.apple.mpegurl") !== ""
	);
}

/** Whether the browser lacks standard `MediaSource` and should use native HLS on the server. */
export function preferServerHls(): boolean {
	return typeof MediaSource === "undefined" && supportsNativeHls();
}

/**
 * Probes `src` on the server with `ffprobe` and prepares either a native HLS
 * transcode session (on iOS browsers lacking standard `MediaSource`) or an
 * MSE-backed fMP4 transcode/remux session.
 */
export async function prepareServerTranscode(
	src: string,
	preference: AudioPreference,
	options: ServerTranscodeOptions = {},
): Promise<ServerTranscodeSession | ServerHlsSession | null> {
	if (!(src.startsWith("http://") || src.startsWith("https://"))) {
		return null;
	}
	if (preferServerHls()) {
		const probe = await requestProbe(src, options);
		if (!probe) {
			return null;
		}
		const active = pickInitialTrack(probe.audioTracks, preference);
		return new ServerHlsSession(probe, active, options.startAt ?? 0);
	}
	if (!resolveMediaSource()) {
		return null;
	}
	const probe = await probeSupported(src, options);
	if (!probe) {
		return null;
	}
	const active = pickInitialTrack(probe.audioTracks, preference);
	return new ServerTranscodeSession(probe, active);
}

/**
 * Feeds on-demand 1080p H.264 + AAC HLS playlists from the server directly into
 * `<video>` for iOS Safari/Chrome (`AVPlayer`), avoiding `ManagedMediaSource`
 * quota and timestamp quirks.
 */
export class ServerHlsSession {
	readonly hlsManaged = true;
	readonly audioTracks: AudioTrackOption[];
	readonly duration: number;
	readonly #probe: ProbeResponse;
	#active: number;
	#mode: "fmp4" | "ts";
	#disposed = false;
	#el: HTMLVideoElement | null = null;
	#onAutoplayBlocked: (() => void) | undefined;
	#pendingSeek: number | null = null;
	#onLoadedMetadata: (() => void) | null = null;
	#onSeeking: (() => void) | null = null;
	#activeSubId: string | null = null;
	readonly #subCache = new Map<string, string>();
	readonly #subLabels = new Set<string>();

	constructor(probe: ProbeResponse, active: number, initialStartAt = 0) {
		this.#probe = probe;
		this.#active = active;
		this.#mode = probe.canCopyVideo && initialStartAt <= 16 ? "fmp4" : "ts";
		this.duration = probeDuration(probe.duration);
		this.audioTracks = mapProbeAudioTracks(probe);
	}

	get activeAudioTrack(): number {
		return this.#active;
	}

	get converting(): boolean {
		return isConvertingTrack(this.#probe, this.#active);
	}

	get disposed(): boolean {
		return this.#disposed;
	}

	#playlistUrl(): string {
		const audio = Math.max(0, this.#active);
		const sub = this.#activeSubId
			? `&sub=${encodeURIComponent(this.#activeSubId)}`
			: "";
		const mode =
			this.#mode === "ts" && this.#probe.canCopyVideo ? "&mode=ts" : "";
		return `/api/player/transcode/${encodeURIComponent(this.#probe.sessionId)}/playlist.m3u8?audio=${audio}${sub}${mode}`;
	}

	isUploadedAddonLabel(label: string): boolean {
		return this.#subLabels.has(label);
	}

	async setAddonSubtitle(
		sub: {
			key: string;
			label: string;
			language: string;
			vtt: string;
		} | null,
	): Promise<boolean> {
		// biome-ignore lint/suspicious/noUnnecessaryConditions: dispose() updates #disposed asynchronously
		if (this.#disposed) {
			return false;
		}
		if (!sub) {
			if (this.#activeSubId === null) {
				return true;
			}
			this.#activeSubId = null;
			if (this.#el) {
				this.#loadAt(this.#el, this.#el.currentTime);
			}
			return true;
		}
		let subId = this.#subCache.get(sub.key);
		if (!subId) {
			const response = await fetch(
				`/api/player/transcode/${encodeURIComponent(this.#probe.sessionId)}/subtitles`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(sub),
				},
			).catch(() => null);
			if (!response?.ok) {
				return false;
			}
			const data = (await response.json()) as { subId?: string };
			if (!data.subId) {
				return false;
			}
			subId = data.subId;
			this.#subCache.set(sub.key, subId);
			this.#subLabels.add(sub.label);
		}
		// biome-ignore lint/suspicious/noUnnecessaryConditions: dispose() may run while awaiting fetch
		if (this.#disposed) {
			return false;
		}
		if (this.#activeSubId === subId) {
			return true;
		}
		this.#activeSubId = subId;
		if (this.#el) {
			this.#loadAt(this.#el, this.#el.currentTime);
		}
		return true;
	}

	#detachListeners(el: HTMLVideoElement): void {
		if (this.#onLoadedMetadata) {
			el.removeEventListener("loadedmetadata", this.#onLoadedMetadata);
			this.#onLoadedMetadata = null;
		}
		if (this.#onSeeking) {
			el.removeEventListener("seeking", this.#onSeeking);
			this.#onSeeking = null;
		}
	}

	#loadAt(el: HTMLVideoElement, startAt: number): void {
		this.#detachListeners(el);
		if (this.#mode === "fmp4" && startAt > 16) {
			this.#mode = "ts";
		}
		this.#pendingSeek = startAt > 0 ? startAt : null;
		const onLoaded = () => {
			// biome-ignore lint/suspicious/noUnnecessaryConditions: dispose() sets #disposed asynchronously before loadedmetadata fires
			if (this.#disposed) {
				return;
			}
			if (this.#pendingSeek !== null) {
				el.currentTime = this.#pendingSeek;
				this.#pendingSeek = null;
			}
			void el.play().catch((error: unknown) => {
				if (error instanceof DOMException && error.name === "NotAllowedError") {
					this.#onAutoplayBlocked?.();
				}
			});
		};
		this.#onLoadedMetadata = onLoaded;
		el.addEventListener("loadedmetadata", onLoaded, { once: true });
		if (this.#mode === "fmp4") {
			const onSeeking = () => {
				// biome-ignore lint/suspicious/noUnnecessaryConditions: dispose() sets #disposed asynchronously
				if (this.#disposed || this.#mode !== "fmp4" || el.currentTime <= 16) {
					return;
				}
				const end =
					el.seekable?.length > 0 ? el.seekable.end(el.seekable.length - 1) : 0;
				if (el.currentTime > end + 2) {
					this.#mode = "ts";
					this.#loadAt(el, el.currentTime);
				}
			};
			this.#onSeeking = onSeeking;
			el.addEventListener("seeking", onSeeking);
		}
		el.src = this.#playlistUrl();
		el.load();
	}

	attach(
		el: HTMLVideoElement,
		startAt: number,
		_onFatal: (message: string) => void,
		onAutoplayBlocked?: () => void,
	): () => void {
		this.#el = el;
		this.#onAutoplayBlocked = onAutoplayBlocked;
		this.#loadAt(el, startAt);
		return () => {
			this.dispose();
			this.#detachListeners(el);
			el.removeAttribute("src");
			el.load();
		};
	}

	selectAudioTrack(id: number): void {
		if (!this.#el || id === this.#active || !this.#probe.audioTracks[id]) {
			return;
		}
		this.#active = id;
		this.#loadAt(this.#el, this.#el.currentTime);
	}

	dispose(): void {
		// biome-ignore lint/suspicious/noUnnecessaryConditions: dispose() sets it
		if (this.#disposed) {
			return;
		}
		this.#disposed = true;
		this.#el = null;
		deleteServerSession(this.#probe.sessionId);
	}
}

/**
 * Feeds fragmented MP4 output from the server's FFmpeg endpoint into `<video>`
 * via MediaSource Extensions, supporting seeking, backpressure, and audio-track
 * switching over plain HTTP without WebCodecs.
 */
export class ServerTranscodeSession {
	readonly audioTracks: AudioTrackOption[];
	readonly duration: number;
	readonly #probe: ProbeResponse;
	#active: number;
	#disposed = false;
	#generation = 0;
	#streamAbort: AbortController | null = null;
	#pendingTarget: number | null = null;
	#attached: Attachment | null = null;

	constructor(probe: ProbeResponse, active: number) {
		this.#probe = probe;
		this.#active = active;
		this.duration = probeDuration(probe.duration);
		this.audioTracks = mapProbeAudioTracks(probe);
	}

	get activeAudioTrack(): number {
		return this.#active;
	}

	get converting(): boolean {
		return isConvertingTrack(this.#probe, this.#active);
	}

	get disposed(): boolean {
		return this.#disposed;
	}

	/** Takes over the element at `startAt`. Returns the teardown, which disposes. */
	attach(
		el: HTMLVideoElement,
		startAt: number,
		onFatal: (message: string) => void,
		onAutoplayBlocked?: () => void,
	): () => void {
		const { mediaSource, objectUrl, cleanupRemotePlayback } =
			createAttachedMediaSource(el);
		const onSeeking = () => {
			if (el.currentTime !== this.#pendingTarget && ahead(el) === 0) {
				void this.#restart(el.currentTime);
			}
		};
		mediaSource.addEventListener(
			"sourceopen",
			() => {
				// biome-ignore lint/suspicious/noUnnecessaryConditions: dispose() sets #disposed asynchronously before sourceopen fires
				if (this.#disposed) {
					return;
				}
				const buffer = mediaSource.addSourceBuffer(this.#probe.mime);
				if (this.#probe.duration > 0) {
					mediaSource.duration = this.#probe.duration;
				}
				const onBufferError = () => {
					// biome-ignore lint/suspicious/noUnnecessaryConditions: dispose() sets #disposed asynchronously before buffer error fires
					if (!this.#disposed) {
						onFatal(m.player_error_stream());
					}
				};
				buffer.addEventListener("error", onBufferError);
				this.#attached = {
					el,
					mediaSource,
					buffer,
					mime: this.#probe.mime,
					onFatal,
					onBufferError,
				};
				el.currentTime = startAt;
				el.addEventListener("seeking", onSeeking);
				void el.play().catch((error: unknown) => {
					if (
						error instanceof DOMException &&
						error.name === "NotAllowedError"
					) {
						onAutoplayBlocked?.();
					}
				});
				void this.#restart(startAt);
			},
			{ once: true },
		);
		el.src = objectUrl;
		return () => {
			this.#attached?.buffer.removeEventListener(
				"error",
				this.#attached.onBufferError,
			);
			this.dispose();
			el.removeEventListener("seeking", onSeeking);
			URL.revokeObjectURL(objectUrl);
			el.removeAttribute("src");
			el.load();
			cleanupRemotePlayback();
		};
	}

	selectAudioTrack(id: number): void {
		if (
			!this.#attached ||
			id === this.#active ||
			!this.#probe.audioTracks[id]
		) {
			return;
		}
		this.#active = id;
		void this.#restart(this.#attached.el.currentTime);
	}

	dispose(): void {
		// biome-ignore lint/suspicious/noUnnecessaryConditions: dispose() sets it (Biome infers the field as its initial `false`)
		if (this.#disposed) {
			return;
		}
		this.#disposed = true;
		this.#generation += 1;
		this.#streamAbort?.abort();
		this.#streamAbort = null;
		this.#attached = null;
		deleteServerSession(this.#probe.sessionId);
	}

	async #evict({ el, buffer }: Attachment): Promise<void> {
		const behind = el.currentTime - 5;
		if (behind > 0) {
			buffer.remove(0, behind);
			await idle(buffer);
		} else if (buffer.buffered.length > 0) {
			const end = buffer.buffered.end(buffer.buffered.length - 1);
			const aheadKeep = el.currentTime + 5;
			if (end > aheadKeep) {
				buffer.remove(aheadKeep, end);
				await idle(buffer);
			}
		}
		await sleep(500);
	}

	async #tryAppend(
		attached: Attachment,
		data: Uint8Array<ArrayBuffer>,
		mine: number,
	): Promise<boolean> {
		await idle(attached.buffer);
		if (mine !== this.#generation) {
			return true;
		}
		try {
			attached.buffer.appendBuffer(data);
		} catch (error) {
			if ((error as DOMException).name !== "QuotaExceededError") {
				throw error;
			}
			await this.#evict(attached);
			return false;
		}
		await idle(attached.buffer);
		if (ahead(attached.el) > 0) {
			this.#pendingTarget = null;
		}
		return true;
	}

	async #append(data: Uint8Array<ArrayBuffer>, mine: number): Promise<void> {
		while (this.#attached && mine === this.#generation) {
			// biome-ignore lint/performance/noAwaitInLoops: sequential SourceBuffer appends with QuotaExceeded eviction
			if (await this.#tryAppend(this.#attached, data, mine)) {
				return;
			}
		}
	}

	async #reset(
		{ mediaSource, buffer }: Attachment,
		mine: number,
	): Promise<boolean> {
		this.#streamAbort?.abort();
		this.#streamAbort = null;
		await idle(buffer);
		if (mine !== this.#generation) {
			return false;
		}
		if (mediaSource.readyState === "open") {
			buffer.abort();
		}
		if (buffer.buffered.length > 0) {
			buffer.remove(0, Number.POSITIVE_INFINITY);
			await idle(buffer);
		}
		return mine === this.#generation;
	}

	async #waitForBufferHeadroom(
		el: HTMLVideoElement,
		mine: number,
	): Promise<void> {
		while (mine === this.#generation && ahead(el) > AHEAD_SECONDS) {
			// biome-ignore lint/performance/noAwaitInLoops: backpressure while buffer holds enough ahead
			await sleep(250);
		}
	}

	async #pumpStream(
		attached: Attachment,
		url: string,
		mine: number,
		controller: AbortController,
	): Promise<void> {
		const response = await fetch(url, { signal: controller.signal });
		if (!(response.ok && response.body)) {
			throw new Error(`Stream returned ${response.status}`);
		}
		const reader = response.body.getReader();
		for (;;) {
			// biome-ignore lint/performance/noAwaitInLoops: stream chunks sequentially into SourceBuffer
			const { done, value } = await reader.read();
			if (mine !== this.#generation) {
				void reader.cancel().catch(() => undefined);
				return;
			}
			if (done) {
				break;
			}
			if (value.byteLength > 0) {
				await this.#append(value as Uint8Array<ArrayBuffer>, mine);
			}
			await this.#waitForBufferHeadroom(attached.el, mine);
		}
		await idle(attached.buffer);
		if (mine !== this.#generation) {
			return;
		}
		const buffered = attached.el.buffered;
		if (buffered.length === 0 || buffered.end(buffered.length - 1) <= 0) {
			attached.onFatal(m.player_error_stream());
			return;
		}
		if (attached.mediaSource.readyState === "open") {
			attached.mediaSource.endOfStream();
		}
	}

	async #restart(time: number): Promise<void> {
		const attached = this.#attached;
		if (!attached) {
			return;
		}
		const mine = ++this.#generation;
		const start = Math.max(0, time);
		this.#pendingTarget = start;
		if (!(await this.#reset(attached, mine))) {
			return;
		}
		attached.buffer.timestampOffset = start;

		const controller = new AbortController();
		this.#streamAbort = controller;
		const audio = Math.max(0, this.#active);
		const url = `/api/player/transcode/${encodeURIComponent(this.#probe.sessionId)}/stream?start=${start.toFixed(3)}&audio=${audio}`;

		try {
			await this.#pumpStream(attached, url, mine, controller);
		} catch (error) {
			const aborted =
				error instanceof DOMException && error.name === "AbortError";
			if (mine === this.#generation && !aborted) {
				attached.onFatal(m.player_error_stream());
			}
		}
	}
}
