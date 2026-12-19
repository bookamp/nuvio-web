import { describe, expect, it, vi } from "vitest";
import { MemoryCache } from "#lib/services/cache.service.js";
import { pullPersonDetail, searchPeople } from "./person-data.ts";

describe("person-data", () => {
	it("resolves person search via Wikidata when no TMDB key is set and enriches photo from addon", async () => {
		const fetchImpl = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("wbsearchentities")) {
				return new Response(JSON.stringify({ search: [{ id: "Q166562" }] }), {
					status: 200,
				});
			}
			if (url.includes("wbgetentities")) {
				return new Response(
					JSON.stringify({
						entities: {
							Q166562: {
								labels: { en: { value: "Ornella Muti" } },
								descriptions: { en: { value: "Italian actress" } },
								claims: {
									P4985: [{ mainsnak: { datavalue: { value: "27163" } } }],
								},
							},
						},
					}),
					{ status: 200 },
				);
			}
			return new Response(null, { status: 404 });
		}) as unknown as typeof fetch;

		const client = {
			getMeta: vi.fn(async () => ({
				meta: {
					id: "tmdb:27163",
					type: "person",
					name: "Ornella Muti",
					poster: "https://image.tmdb.org/t/p/h632/muti.jpg",
				},
				addon: {
					url: "https://addon.example/manifest.json",
					name: "AIOMetadata",
					enabled: true,
					sortOrder: 0,
					baseUrl: "https://addon.example",
					manifest: {
						id: "aio-metadata",
						version: "1.0.0",
						name: "AIOMetadata",
						types: ["person"],
						resources: ["meta" as const],
						catalogs: [],
					},
				},
			})),
		};

		const hits = await searchPeople("Ornella Muti", {
			client,
			cache: new MemoryCache(),
			fetchImpl,
		});

		expect(hits).toEqual([
			{
				id: "tmdb:27163",
				tmdbId: 27_163,
				name: "Ornella Muti",
				photo: "https://image.tmdb.org/t/p/h632/muti.jpg",
				knownFor: "Italian actress",
			},
		]);
		expect(client.getMeta).toHaveBeenCalledWith("person", "tmdb:27163");
	});

	it("pulls person details from TMDB when an API key is provided", async () => {
		const fetchImpl = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("/person/27163/combined_credits")) {
				return new Response(
					JSON.stringify({
						cast: [
							{
								id: 81_672,
								media_type: "movie",
								title: "Appassionata",
								poster_path: "/app.jpg",
								release_date: "1974-05-22",
							},
						],
						crew: [],
					}),
					{ status: 200 },
				);
			}
			if (url.includes("/person/27163")) {
				return new Response(
					JSON.stringify({
						id: 27_163,
						name: "Ornella Muti",
						biography: "Italian actress.",
						birthday: "1955-03-09",
						place_of_birth: "Rome, Italy",
						profile_path: "/muti.jpg",
						known_for_department: "Acting",
					}),
					{ status: 200 },
				);
			}
			return new Response(null, { status: 404 });
		}) as unknown as typeof fetch;

		const detail = await pullPersonDetail({
			id: "tmdb:27163",
			deps: {
				tmdbApiKey: "test-tmdb-key",
				cache: new MemoryCache(),
				fetchImpl,
			},
		});

		expect(detail).toMatchObject({
			id: "tmdb:27163",
			tmdbId: 27_163,
			name: "Ornella Muti",
			biography: "Italian actress.",
			birthday: "1955-03-09",
			placeOfBirth: "Rome, Italy",
			knownFor: "Acting",
		});
		expect(detail?.movieCredits).toHaveLength(1);
		expect(detail?.movieCredits[0]?.name).toBe("Appassionata");
	});

	it("keeps crew-only credits like Weapons when TMDB known_for_department is Acting", async () => {
		const fetchImpl = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("/person/84833/combined_credits")) {
				return new Response(
					JSON.stringify({
						cast: [
							{
								id: 99_367,
								media_type: "movie",
								title: "Date and Switch",
								poster_path: "/date.jpg",
								release_date: "2014-02-14",
								character: "Greg",
							},
						],
						crew: [
							{
								id: 1_078_605,
								media_type: "movie",
								title: "Weapons",
								poster_path: "/weapons.jpg",
								release_date: "2025-08-04",
								department: "Directing",
								job: "Director",
							},
						],
					}),
					{ status: 200 },
				);
			}
			if (url.includes("/person/84833")) {
				return new Response(
					JSON.stringify({
						id: 84_833,
						name: "Zach Cregger",
						known_for_department: "Acting",
					}),
					{ status: 200 },
				);
			}
			return new Response(null, { status: 404 });
		}) as unknown as typeof fetch;

		const detail = await pullPersonDetail({
			id: "tmdb:84833",
			preferCrew: false,
			deps: {
				tmdbApiKey: "test-tmdb-key",
				cache: new MemoryCache(),
				fetchImpl,
			},
		});

		expect(detail?.movieCredits.map((m) => m.name)).toEqual([
			"Weapons",
			"Date and Switch",
		]);
		expect(detail?.movieCredits[0]?.roleLabel).toBe("Director");
		expect(detail?.movieCredits[1]?.roleLabel).toBe("Greg");
	});

	it("resolves full person details and filmography from an addon like AIOMetadata without a TMDB key", async () => {
		const getMeta = vi.fn(async () => ({
			addon: { manifest: { id: "aio-metadata", name: "AIOMetadata" } },
			meta: {
				id: "tmdb:500",
				type: "person",
				name: "Tom Cruise",
				description: "American actor and producer.",
				poster: "https://image.tmdb.org/t/p/h632/tom.jpg",
				birthday: "1962-07-03",
				birthPlace: "Syracuse, New York, USA",
				ids: { tmdb: "500", imdb: "nm0000129" },
				credits: [
					{
						id: "tt1745960",
						type: "movie",
						name: "Top Gun: Maverick",
						year: "2022",
						roleLabel: "Capt. Pete 'Maverick' Mitchell",
						creditKind: "cast" as const,
					},
				],
			},
		}));

		const detail = await pullPersonDetail({
			id: "tmdb:500",
			deps: {
				client: { getMeta } as never,
				tmdbApiKey: "",
				cache: new MemoryCache(),
			},
		});

		expect(getMeta).toHaveBeenCalledWith("person", "tmdb:500");
		expect(detail?.name).toBe("Tom Cruise");
		expect(detail?.placeOfBirth).toBe("Syracuse, New York, USA");
		expect(detail?.movieCredits.map((m) => m.name)).toEqual([
			"Top Gun: Maverick",
		]);
	});
});
