<script lang="ts">
	import AudioLinesIcon from "@lucide/svelte/icons/audio-lines";
	import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
	import FilmIcon from "@lucide/svelte/icons/film";
	import HistoryIcon from "@lucide/svelte/icons/history";
	import PlayIcon from "@lucide/svelte/icons/play";
	import PuzzleIcon from "@lucide/svelte/icons/puzzle";
	import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
	import UsersIcon from "@lucide/svelte/icons/users";
	import VolumeXIcon from "@lucide/svelte/icons/volume-x";
	import ZapIcon from "@lucide/svelte/icons/zap";
	import { m } from "#lib/i18n/index.js";
	import { theme } from "#lib/settings/theme.svelte.js";
	import {
		DEFAULT_CUSTOM_STREAM_FORMAT,
		type StreamFormat,
	} from "#lib/settings/ui-settings.js";
	import {
		formatCustomStreamTemplate,
		isPlayable,
		type ResolvedStream,
		type StreamKind,
		type StreamMeta,
	} from "./stream-format.ts";

	/** One source in the drawer : its label, parsed into chips. */
	let {
		row,
		current = null,
		disabled,
		serverTranscodeEnabled = false,
		format = theme.current.streamFormat,
		customFormat = theme.current.customStreamFormat,
		onclick,
	}: {
		row: ResolvedStream & { info: StreamMeta; kind: StreamKind };
		/** This is the source the player is on, or the one this video last played from. */
		current?: "playing" | "last" | null;
		disabled: boolean;
		serverTranscodeEnabled?: boolean;
		format?: StreamFormat;
		customFormat?: string;
		onclick: () => void;
	} = $props();

	const info = $derived(row.info);
	const customText = $derived(
		format === "custom"
			? formatCustomStreamTemplate(
					customFormat || DEFAULT_CUSTOM_STREAM_FORMAT,
					row,
				)
			: "",
	);
	const playable = $derived(isPlayable(row));
	const needsTranscode = $derived(
		playable && (info.audio === "risky" || info.video === "risky"),
	);

	function healthBadgeClass(health: StreamMeta["health"]): string {
		if (health === "verified") {
			return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300";
		}
		if (health === "damaged") {
			return "bg-destructive/15 text-destructive";
		}
		return "bg-foreground/10 text-foreground/75";
	}

	function healthLabel(health: NonNullable<StreamMeta["health"]>): string {
		return {
			verified: m.watch_row_health_verified(),
			unchecked: m.watch_row_health_unchecked(),
			damaged: m.watch_row_health_damaged(),
		}[health];
	}

	// Resolution reads at a glance by colour, highest first.
	function qualityClass(quality: string): string {
		if (/4k|2160/i.test(quality)) {
			return "bg-amber-500/15 text-amber-700 dark:text-amber-300";
		}
		if (/1080|1440/.test(quality)) {
			return "bg-primary/15 text-accent-label";
		}
		if (/720/.test(quality)) {
			return "bg-sky-500/15 text-sky-700 dark:text-sky-300";
		}
		return "bg-foreground/10 text-foreground/80";
	}
</script>

<button
  type="button"
  {disabled}
  {onclick}
  aria-current={current === "playing" ? "true" : undefined}
  class="group/row flex min-w-0 flex-1 items-start gap-3 rounded-2xl border border-foreground/10 bg-foreground/5 p-2.5 text-left transition-all enabled:hover:border-primary/40 enabled:hover:bg-foreground/10 enabled:active:scale-[0.99] disabled:opacity-50"
>
  <span
    class="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary transition-colors group-enabled/row:group-hover/row:bg-primary group-enabled/row:group-hover/row:text-primary-foreground"
  >
    {#if playable}
      <PlayIcon class="size-3.5 fill-current" />
    {:else}
      <ExternalLinkIcon class="size-3.5" />
    {/if}
  </span>
  <div class="min-w-0 flex-1">
    <p class="line-clamp-2 text-xs font-medium leading-snug">
      {info.title}
    </p>

    <div
      class="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-muted-foreground"
    >
      {#if current}
        <span
          class="flex items-center gap-0.5 rounded-md bg-primary px-1.5 py-px font-semibold text-primary-foreground"
        >
          {#if current === "playing"}
            <AudioLinesIcon class="size-2.5" />{m.watch_row_playing()}
          {:else}
            <HistoryIcon class="size-2.5" />{m.watch_row_last_played()}
          {/if}
        </span>
      {/if}
      <span class="flex items-center gap-0.5 font-semibold text-accent-label"
        ><PuzzleIcon class="size-2.5" />{row.addonName}</span
      >

      {#if format === "provider"}
        {#if info.provider}
          <span
            class="flex items-center gap-0.5 rounded-md bg-sky-500/15 px-1.5 py-px font-semibold text-sky-700 dark:text-sky-300"
          >
            <ZapIcon class="size-2.5" />{info.provider}
          </span>
        {/if}
        {#if info.scraper}
          <span class="rounded bg-foreground/10 px-1.5 py-px text-foreground/80">
            {info.scraper}
          </span>
        {/if}
        {#if info.health}
          <span
            class={`rounded-md px-1.5 py-px font-medium ${healthBadgeClass(info.health)}`}
          >
            {healthLabel(info.health)}
          </span>
        {/if}
      {/if}

      {#if format !== "verbatim" && format !== "custom"}
        {#if info.quality}
          <span
            class={`rounded-md px-1.5 py-px font-semibold ${qualityClass(info.quality)}`}
          >
            {info.quality}
          </span>
        {/if}
        {#if info.source}<span class="rounded bg-foreground/5 px-1 py-px"
            >{info.source}</span
          >{/if}
        {#if info.videoCodec}<span
            class="rounded bg-foreground/5 px-1 py-px"
            >{info.videoCodec}</span
          >{/if}
        {#if info.hdr}<span
            class="rounded-md bg-fuchsia-500/15 px-1.5 py-px font-semibold text-fuchsia-700 dark:text-fuchsia-300"
            >{info.hdr}</span
          >{/if}
        {#if info.tenBit}<span class="rounded bg-foreground/5 px-1 py-px"
            >10-bit</span
          >{/if}
        {#if info.audioCodec}<span
            class="rounded bg-foreground/5 px-1 py-px"
            >{info.audioCodec}</span
          >{/if}
        {#each info.languages as lang (lang)}
          <span class="rounded bg-foreground/5 px-1 py-px">{lang}</span>
        {/each}

        {#if info.size}<span class="text-foreground/60">{info.size}</span
          >{/if}
        {#if row.kind === "p2p" && info.seeders != null}
          <span
            class="flex items-center gap-0.5 font-medium text-emerald-700 dark:text-emerald-400"
          >
            <UsersIcon class="size-2.5" />{info.seeders}
          </span>
        {/if}
        {#if row.kind === "p2p"}
          <span class="rounded bg-foreground/5 px-1 py-px">P2P</span>
        {/if}
      {/if}

      {#if serverTranscodeEnabled && needsTranscode}
        <span
          class="flex items-center gap-0.5 rounded bg-sky-500/15 px-1.5 py-px font-medium text-sky-700 dark:text-sky-300"
          title={m.watch_row_will_transcode_title()}
        >
          <RefreshCwIcon class="size-2.5" /> {m.watch_row_will_transcode()}
        </span>
      {:else}
        {#if playable && info.audio === "risky"}
          <span
            class="flex items-center gap-0.5 rounded bg-warning/15 px-1 py-px text-warning-foreground"
            title={m.watch_row_audio_risky_title()}
          >
            <VolumeXIcon class="size-2.5" /> {m.watch_row_may_be_silent()}
          </span>
        {/if}
        {#if playable && info.video === "risky"}
          <span
            class="flex items-center gap-0.5 rounded bg-warning/15 px-1 py-px text-warning-foreground"
            title={m.watch_row_video_risky_title()}
          >
            <FilmIcon class="size-2.5" /> {m.watch_row_may_not_play()}
          </span>
        {/if}
      {/if}
      {#if !playable}<span
          class="rounded bg-warning/15 px-1 py-px text-warning-foreground"
          >{m.watch_row_external()}</span
        >{/if}
    </div>
    {#if format === "verbatim" && info.rawDescription}
      <p class="mt-1 line-clamp-3 whitespace-pre-line text-[11px] text-muted-foreground">
        {info.rawDescription}
      </p>
    {:else if format === "custom" && customText}
      <p class="mt-1 line-clamp-3 whitespace-pre-line text-[11px] text-muted-foreground">
        {customText}
      </p>
    {/if}
  </div>
</button>
