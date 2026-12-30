<script lang="ts">
	import { m } from "#lib/i18n/index.js";
	import { cn } from "#lib/utils.js";

	export interface AvatarOption {
		id: string;
		name: string;
		category: string;
		url: string | null;
		bgColor: string | null;
	}

	let {
		avatars,
		selectedId = $bindable<string | undefined>(undefined),
	}: {
		avatars: AvatarOption[];
		selectedId: string | undefined;
	} = $props();

	const CATEGORY_ORDER = [
		"originals",
		"portraits",
		"animals",
		"sketches",
		"linear",
		"shape",
	] as const;

	const CATEGORY_LABELS: Record<string, () => string> = {
		all: () => m.profiles_avatar_category_all(),
		originals: () => m.profiles_avatar_category_originals(),
		portraits: () => m.profiles_avatar_category_portraits(),
		animals: () => m.profiles_avatar_category_animals(),
		sketches: () => m.profiles_avatar_category_sketches(),
		linear: () => m.profiles_avatar_category_linear(),
		shape: () => m.profiles_avatar_category_shape(),
	};

	function categoryOrder(category: string): number {
		const index = CATEGORY_ORDER.indexOf(
			category as (typeof CATEGORY_ORDER)[number],
		);
		return index === -1 ? CATEGORY_ORDER.length : index;
	}

	const orderedAvatars = $derived(
		[...avatars].sort(
			(a, b) => categoryOrder(a.category) - categoryOrder(b.category),
		),
	);

	const categories = $derived.by(() => {
		const present = new Set(orderedAvatars.map((avatar) => avatar.category));
		const sorted = [...present].sort(
			(a, b) => categoryOrder(a) - categoryOrder(b) || a.localeCompare(b),
		);
		return ["all", ...sorted];
	});

	let activeCategory = $state("all");

	const visibleAvatars = $derived(
		activeCategory === "all"
			? orderedAvatars
			: orderedAvatars.filter((avatar) => avatar.category === activeCategory),
	);

	function labelFor(category: string): string {
		return CATEGORY_LABELS[category]?.() ?? category;
	}
</script>

<div class="flex flex-col gap-2">
	{#if categories.length > 2}
		<div class="flex gap-1.5 overflow-x-auto pb-1">
			{#each categories as category (category)}
				<button
					type="button"
					onclick={() => (activeCategory = category)}
					class={cn(
						"shrink-0 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
						activeCategory === category
							? "bg-primary text-primary-foreground"
							: "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground",
					)}
				>
					{labelFor(category)}
				</button>
			{/each}
		</div>
	{/if}

	<div class="flex max-h-60 flex-wrap gap-2 overflow-y-auto p-1">
		{#each visibleAvatars as avatar (avatar.id)}
			<button
				type="button"
				title={avatar.name}
				aria-pressed={selectedId === avatar.id}
				onclick={() => (selectedId = avatar.id)}
				class={cn(
					"size-12 overflow-hidden rounded-md ring-offset-2 ring-offset-background",
					selectedId === avatar.id && "ring-2 ring-ring",
				)}
				style={`background-color: ${avatar.bgColor ?? "var(--muted)"}`}
			>
				<img
					src={avatar.url}
					alt={avatar.name}
					loading="lazy"
					class="size-full object-cover"
				/>
			</button>
		{/each}
	</div>
</div>
