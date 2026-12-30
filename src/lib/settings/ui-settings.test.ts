import * as v from "valibot";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_CUSTOM_STREAM_FORMAT,
	DEFAULT_UI_SETTINGS,
	uiSettingsSchema,
} from "./ui-settings.ts";

describe("uiSettingsSchema streamFormat", () => {
	it("defaults streamFormat to 'default' to preserve standard parsed chips", () => {
		expect(DEFAULT_UI_SETTINGS.streamFormat).toBe("default");
		expect(v.parse(uiSettingsSchema, {}).streamFormat).toBe("default");
		expect(v.parse(uiSettingsSchema, {}).customStreamFormat).toBe(
			DEFAULT_CUSTOM_STREAM_FORMAT,
		);
	});

	it("accepts 'provider', 'verbatim', and 'custom' overrides and falls back on invalid values", () => {
		expect(
			v.parse(uiSettingsSchema, { streamFormat: "provider" }).streamFormat,
		).toBe("provider");
		expect(
			v.parse(uiSettingsSchema, { streamFormat: "verbatim" }).streamFormat,
		).toBe("verbatim");
		expect(
			v.parse(uiSettingsSchema, {
				streamFormat: "custom",
				customStreamFormat: "{provider} | {quality}",
			}),
		).toMatchObject({
			streamFormat: "custom",
			customStreamFormat: "{provider} | {quality}",
		});
		expect(
			v.parse(uiSettingsSchema, { streamFormat: "unknown" }).streamFormat,
		).toBe("default");
	});
});
