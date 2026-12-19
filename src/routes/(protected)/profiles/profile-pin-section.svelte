<script lang="ts">
	import KeyRoundIcon from "@lucide/svelte/icons/key-round";
	import { Button } from "#lib/components/ui/button/index.js";
	import * as Field from "#lib/components/ui/field/index.js";
	import { Input } from "#lib/components/ui/input/index.js";
	import { Spinner } from "#lib/components/ui/spinner/index.js";
	import { m } from "#lib/i18n/index.js";
	import type { ProfileView } from "#lib/nuvio/profile.js";
	import { clearProfilePin, setProfilePin } from "../profiles.remote.ts";

	let {
		profile,
	}: {
		profile: ProfileView;
	} = $props();

	let currentPin = $state("");

	const currentPinIssue = $derived(
		setProfilePin.fields.currentPin.issues()?.[0]?.message ??
			clearProfilePin.fields.currentPin.issues()?.[0]?.message,
	);
	const newPinIssue = $derived(
		setProfilePin.fields.newPin.issues()?.[0]?.message,
	);
	const confirmPinIssue = $derived(
		setProfilePin.fields.confirmPin.issues()?.[0]?.message,
	);
	const busy = $derived(
		setProfilePin.pending > 0 || clearProfilePin.pending > 0,
	);
</script>

<div class="mt-4 border-t border-border pt-4">
	<div class="mb-3 flex flex-col gap-0.5">
		<p class="flex items-center gap-1.5 text-sm font-medium text-foreground">
			<KeyRoundIcon class="size-4" />
			{m.profiles_pin_manage_heading()}
		</p>
		<p class="text-xs text-muted-foreground">
			{profile.pin_enabled
				? m.profiles_pin_manage_hint_active()
				: m.profiles_pin_manage_hint_set()}
		</p>
	</div>

	<form {...setProfilePin} class="flex flex-col gap-3">
		<input
			{...setProfilePin.fields.profileId.as("hidden", String(profile.profile_index))}
		/>

		{#if profile.pin_enabled}
			<Field.Field data-invalid={currentPinIssue ? true : undefined}>
				<Field.FieldLabel for="manage-current-pin">
					{m.profiles_pin_current_label()}
				</Field.FieldLabel>
				<Input
					id="manage-current-pin"
					inputmode="numeric"
					autocomplete="off"
					placeholder={m.profiles_pin_placeholder()}
					{...setProfilePin.fields.currentPin.as("password")}
					bind:value={currentPin}
				/>
				{#if currentPinIssue}
					<Field.FieldError>{currentPinIssue}</Field.FieldError>
				{/if}
			</Field.Field>
		{/if}

		<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
			<Field.Field data-invalid={newPinIssue ? true : undefined}>
				<Field.FieldLabel for="manage-new-pin">
					{m.profiles_pin_new_label()}
				</Field.FieldLabel>
				<Input
					id="manage-new-pin"
					inputmode="numeric"
					autocomplete="off"
					placeholder={m.profiles_pin_placeholder()}
					{...setProfilePin.fields.newPin.as("password")}
				/>
				{#if newPinIssue}
					<Field.FieldError>{newPinIssue}</Field.FieldError>
				{/if}
			</Field.Field>

			<Field.Field data-invalid={confirmPinIssue ? true : undefined}>
				<Field.FieldLabel for="manage-confirm-pin">
					{m.profiles_pin_confirm_label()}
				</Field.FieldLabel>
				<Input
					id="manage-confirm-pin"
					inputmode="numeric"
					autocomplete="off"
					placeholder={m.profiles_pin_placeholder()}
					{...setProfilePin.fields.confirmPin.as("password")}
				/>
				{#if confirmPinIssue}
					<Field.FieldError>{confirmPinIssue}</Field.FieldError>
				{/if}
			</Field.Field>
		</div>

		<div class="flex flex-wrap items-center justify-end gap-2 pt-1">
			<Button type="submit" variant="secondary" size="sm" disabled={busy}>
				{#if setProfilePin.pending > 0}
					<Spinner data-icon="inline-start" />
				{/if}
				{profile.pin_enabled
					? m.profiles_pin_change_button()
					: m.profiles_pin_set_button()}
			</Button>
		</div>
	</form>

	{#if profile.pin_enabled}
		<form {...clearProfilePin} class="mt-2 flex justify-end">
			<input
				{...clearProfilePin.fields.profileId.as("hidden", String(profile.profile_index))}
			/>
			<input {...clearProfilePin.fields.currentPin.as("hidden", currentPin)} />
			<Button
				type="submit"
				variant="outline"
				size="sm"
				class="text-destructive hover:text-destructive"
				disabled={busy}
			>
				{#if clearProfilePin.pending > 0}
					<Spinner data-icon="inline-start" />
				{/if}
				{m.profiles_pin_clear_button()}
			</Button>
		</form>
	{/if}
</div>
