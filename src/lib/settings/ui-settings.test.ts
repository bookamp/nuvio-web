import * as v from "valibot";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_CUSTOM_STREAM_FORMAT,
	DEFAULT_UI_SETTINGS,
	renderedSubtitleFontSize,
	subtitleFontSize,
	uiSettingsSchema,
} from "./ui-settings.ts";

describe("renderedSubtitleFontSize", () => {
	it("scales proportionally for 16:9 landscape viewports matching vh baseline", () => {
		expect(renderedSubtitleFontSize("small", 1920, 1080)).toBe("35px");
		expect(renderedSubtitleFontSize("medium", 1920, 1080)).toBe("48px");
		expect(renderedSubtitleFontSize("large", 1920, 1080)).toBe("65px");
		expect(subtitleFontSize("medium")).toBe("4.4vh");
	});

	it("clamps portrait phone viewports to a readable floor based on 16:9 picture height", () => {
		expect(renderedSubtitleFontSize("small", 390, 844)).toBe("12px");
		expect(renderedSubtitleFontSize("medium", 390, 844)).toBe("14px");
		expect(renderedSubtitleFontSize("large", 390, 844)).toBe("17px");
	});

	it("returns viewport-clamped CSS fallbacks before box measurement", () => {
		expect(renderedSubtitleFontSize("small", 0, 0)).toBe("min(3.2vh, 3.1vw)");
		expect(renderedSubtitleFontSize("medium", 0, 0)).toBe("min(4.4vh, 3.8vw)");
		expect(renderedSubtitleFontSize("large", 0, 0)).toBe("min(6vh, 4.6vw)");
	});
});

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
