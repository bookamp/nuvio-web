import { describe, expect, it, vi } from "vitest";
import { MemoryCache } from "#lib/services/cache.service.js";
import { pullPersonDetail, searchPeople } from "./person-data.ts";

describe("person-data", () => {
	it("returns empty array for blank queries", async () => {
		expect(await searchPeople("   ")).toEqual([]);
	});

	it("resolves person search via Wikidata when no TMDB key is set and enriches photo from addon", async () => {
		const fetchImpl = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("wbsearchentities")) {
				return new Response(JSON.stringify({ search: [{ id: "Q43416" }] }), {
					status: 200,
				});
			}
			if (url.includes("wbgetentities")) {
				return new Response(
					JSON.stringify({
						entities: {
							Q43416: {
								labels: { en: { value: "Keanu Reeves" } },
								descriptions: { en: { value: "Canadian actor" } },
								claims: {
									P4985: [{ mainsnak: { datavalue: { value: "6384" } } }],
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
					id: "tmdb:6384",
					type: "person",
					name: "Keanu Reeves",
					poster: "https://image.tmdb.org/t/p/h632/reeves.jpg",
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

		const hits = await searchPeople("Keanu Reeves", {
			client,
			cache: new MemoryCache(),
			fetchImpl,
		});

		expect(hits).toEqual([
			{
				id: "tmdb:6384",
				tmdbId: 6384,
				name: "Keanu Reeves",
				photo: "https://image.tmdb.org/t/p/h632/reeves.jpg",
				knownFor: "Canadian actor",
			},
		]);
		expect(client.getMeta).toHaveBeenCalledWith("person", "tmdb:6384");
	});

	it("searches TMDB with bearer tokens and falls back to Wikidata + Wikipedia portrait", async () => {
		const fetchImpl = vi.fn(
			async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				if (url.includes("/search/person")) {
					const auth = (init?.headers as Record<string, string> | undefined)
						?.authorization;
					expect(auth).toBe("Bearer header.payload.sig");
					return new Response(
						JSON.stringify({
							results: [
								{
									id: 6384,
									name: "Keanu Reeves",
									profile_path: "/reeves.jpg",
									known_for_department: "Acting",
								},
							],
						}),
						{ status: 200 },
					);
				}
				return new Response(null, { status: 404 });
			},
		) as unknown as typeof fetch;

		const hits = await searchPeople("Keanu Reeves", {
			tmdbApiKey: "header.payload.sig",
			fetchImpl,
		});
		expect(hits).toHaveLength(1);
		expect(hits[0]?.id).toBe("tmdb:6384");

		const fallbackFetch = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("/search/person")) {
				return new Response(JSON.stringify({ results: [] }), { status: 200 });
			}
			if (url.includes("wbsearchentities")) {
				return new Response(JSON.stringify({ search: [{ id: "Q43416" }] }), {
					status: 200,
				});
			}
			if (url.includes("wbgetentities")) {
				return new Response(
					JSON.stringify({
						entities: {
							Q43416: {
								labels: { en: { value: "Keanu Reeves" } },
								descriptions: { en: { value: "Canadian actor" } },
								claims: {
									P4985: [{ mainsnak: { datavalue: { value: "6384" } } }],
								},
							},
						},
					}),
					{ status: 200 },
				);
			}
			if (url.includes("wikipedia.org/api/rest_v1/page/summary")) {
				return new Response(
					JSON.stringify({
						type: "standard",
						description: "Canadian actor",
						extract: "Keanu Reeves is an actor.",
						thumbnail: { source: "https://wiki.example/reeves.jpg" },
					}),
					{ status: 200 },
				);
			}
			return new Response(null, { status: 500 });
		}) as unknown as typeof fetch;

		const fallbackHits = await searchPeople("Keanu Reeves", {
			tmdbApiKey: "v3key",
			client: { getMeta: vi.fn(async () => null) },
			fetchImpl: fallbackFetch,
		});
		expect(fallbackHits[0]?.photo).toBe("https://wiki.example/reeves.jpg");
	});

	it("handles failed search requests gracefully", async () => {
		const fetchImpl = vi.fn(async () => {
			throw new Error("offline");
		}) as unknown as typeof fetch;
		expect(
			await searchPeople("Nobody", {
				tmdbApiKey: "v3key",
				cache: new MemoryCache(),
				fetchImpl,
			}),
		).toEqual([]);
	});

	it("pulls person details from TMDB including English biography fallback", async () => {
		const fetchImpl = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("/person/6384/combined_credits")) {
				return new Response(
					JSON.stringify({
						cast: [
							{
								id: 1637,
								media_type: "movie",
								title: "Speed",
								poster_path: "/speed.jpg",
								release_date: "1994-06-10",
							},
						],
						crew: [],
					}),
					{ status: 200 },
				);
			}
			if (url.includes("/person/6384") && url.includes("language=fr-FR")) {
				return new Response(
					JSON.stringify({
						id: 6384,
						name: "Keanu Reeves",
						biography: "",
						birthday: "1964-09-02",
						place_of_birth: "Beirut, Lebanon",
						profile_path: "/reeves.jpg",
						known_for_department: "Acting",
					}),
					{ status: 200 },
				);
			}
			if (url.includes("/person/6384") && url.includes("language=en")) {
				return new Response(
					JSON.stringify({
						id: 6384,
						biography: "Canadian actor.",
					}),
					{ status: 200 },
				);
			}
			return new Response(null, { status: 404 });
		}) as unknown as typeof fetch;

		const detail = await pullPersonDetail({
			id: "tmdb:6384",
			deps: {
				tmdbApiKey: "test-tmdb-key",
				language: "fr-FR",
				cache: new MemoryCache(),
				fetchImpl,
			},
		});

		expect(detail).toMatchObject({
			id: "tmdb:6384",
			tmdbId: 6384,
			name: "Keanu Reeves",
			biography: "Canadian actor.",
			birthday: "1964-09-02",
			placeOfBirth: "Beirut, Lebanon",
			knownFor: "Acting",
		});
		expect(detail?.movieCredits).toHaveLength(1);
		expect(detail?.movieCredits[0]?.name).toBe("Speed");
	});

	it("resolves name routes via searchPeople and falls back to Wikipedia summary", async () => {
		const fetchImpl = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("wbsearchentities")) {
				return new Response(JSON.stringify({ search: [] }), { status: 200 });
			}
			if (url.includes("wikipedia.org/api/rest_v1/page/summary")) {
				if (url.includes("Not%20A%20Person")) {
					return new Response(
						JSON.stringify({
							type: "standard",
							description: "River in France",
							extract: "A short river.",
						}),
						{ status: 200 },
					);
				}
				return new Response(
					JSON.stringify({
						type: "standard",
						description: "American filmmaker",
						extract: "Known for independent films.",
						thumbnail: { source: "https://wiki.example/person.jpg" },
					}),
					{ status: 200 },
				);
			}
			return new Response(null, { status: 404 });
		}) as unknown as typeof fetch;

		const wikiPerson = await pullPersonDetail({
			id: "name:Jane Doe",
			deps: { cache: new MemoryCache(), fetchImpl },
		});
		expect(wikiPerson).toMatchObject({
			id: "name:Jane Doe",
			name: "Jane Doe",
			biography: "Known for independent films.",
			profilePhoto: "https://wiki.example/person.jpg",
		});

		expect(
			await pullPersonDetail({
				id: "name:Not A Person",
				deps: { cache: new MemoryCache(), fetchImpl },
			}),
		).toBeNull();
	});

	it("handles rejecting client/TMDB/Wikidata calls and enriches partial addon details via Wikipedia", async () => {
		const wikiFailFetch = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("wbsearchentities")) {
				return new Response(JSON.stringify({ search: [{ id: "Q43416" }] }), {
					status: 200,
				});
			}
			if (url.includes("wbgetentities")) {
				return new Response(null, { status: 500 });
			}
			return new Response(null, { status: 500 });
		}) as unknown as typeof fetch;
		expect(
			await searchPeople("Keanu Reeves", {
				cache: new MemoryCache(),
				fetchImpl: wikiFailFetch,
			}),
		).toEqual([]);

		// Addon getMeta rejects during searchPeople -> falls back cleanly
		const wikiPhotoFetch = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("wbsearchentities")) {
				return new Response(JSON.stringify({ search: [{ id: "Q43416" }] }), {
					status: 200,
				});
			}
			if (url.includes("wbgetentities")) {
				return new Response(
					JSON.stringify({
						entities: {
							Q43416: {
								labels: { en: { value: "Keanu Reeves" } },
								descriptions: { en: { value: "Canadian actor" } },
								claims: {
									P4985: [{ mainsnak: { datavalue: { value: "6384" } } }],
								},
							},
						},
					}),
					{ status: 200 },
				);
			}
			if (url.includes("wikipedia.org/api/rest_v1/page/summary")) {
				return new Response(
					JSON.stringify({
						type: "standard",
						description: "Canadian actor",
						extract: "Keanu Reeves bio.",
						thumbnail: { source: "https://wiki.example/keanu.jpg" },
					}),
					{ status: 200 },
				);
			}
			return new Response(null, { status: 404 });
		}) as unknown as typeof fetch;

		const hits = await searchPeople("Keanu Reeves", {
			client: {
				getMeta: vi.fn(async () => {
					throw new Error("addon error");
				}),
			},
			fetchImpl: wikiPhotoFetch,
		});
		expect(hits[0]?.photo).toBe("https://wiki.example/keanu.jpg");

		// pullPersonDetail: addon returns bio-less detail while TMDB throws or returns empty id
		const emptyPersonFetch = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("/person/6384/combined_credits")) {
				return new Response(JSON.stringify({ cast: [], crew: [] }), {
					status: 200,
				});
			}
			if (url.includes("/person/6384")) {
				return new Response(JSON.stringify({}), { status: 200 });
			}
			if (url.includes("wikipedia.org/api/rest_v1/page/summary")) {
				return new Response(
					JSON.stringify({
						type: "standard",
						description: "Canadian actor",
						extract: "Wiki biography.",
						thumbnail: { source: "https://wiki.example/keanu.jpg" },
					}),
					{ status: 200 },
				);
			}
			return new Response(null, { status: 404 });
		}) as unknown as typeof fetch;

		const enriched = await pullPersonDetail({
			id: "tmdb:6384",
			deps: {
				tmdbApiKey: "v3key",
				cache: new MemoryCache(),
				fetchImpl: emptyPersonFetch,
				client: {
					getMeta: vi.fn(async () => ({
						addon: { manifest: { id: "aio", name: "AIO" } },
						meta: { id: "tmdb:6384", type: "person", name: "Keanu Reeves" },
					})) as never,
				},
			},
		});
		expect(enriched).toMatchObject({
			name: "Keanu Reeves",
			biography: "Wiki biography.",
			profilePhoto: "https://wiki.example/keanu.jpg",
		});

		const rejectedBoth = await pullPersonDetail({
			id: "tmdb:6384",
			deps: {
				tmdbApiKey: "v3key",
				fetchImpl: vi.fn(async () => {
					throw new Error("boom");
				}) as unknown as typeof fetch,
				client: {
					getMeta: vi.fn(async () => {
						throw new Error("addon boom");
					}),
				},
			},
		});
		expect(rejectedBoth).toBeNull();

		// When Wikidata finds match with no addon poster and no Wikipedia photo -> photo stays null
		expect(
			await searchPeople("Keanu Reeves", {
				client: {
					getMeta: vi.fn(async () => ({
						addon: {},
						meta: { id: "tmdb:6384", type: "person", name: "Keanu Reeves" },
					})) as never,
				},
				fetchImpl: vi.fn(async (input: string | URL | Request) => {
					const url = String(input);
					if (url.includes("wbsearchentities")) {
						return new Response(
							JSON.stringify({ search: [{ id: "Q43416" }] }),
							{
								status: 200,
							},
						);
					}
					if (url.includes("wbgetentities")) {
						return new Response(
							JSON.stringify({
								entities: {
									Q43416: {
										labels: { en: { value: "Keanu Reeves" } },
										claims: {
											P4985: [{ mainsnak: { datavalue: { value: "6384" } } }],
										},
									},
								},
							}),
							{ status: 200 },
						);
					}
					return new Response(null, { status: 404 });
				}) as unknown as typeof fetch,
			}),
		).toEqual([
			{
				id: "tmdb:6384",
				tmdbId: 6384,
				name: "Keanu Reeves",
				photo: null,
				knownFor: null,
			},
		]);

		// pullPersonDetail with name route resolving TMDB ID from searchPeople
		expect(
			await pullPersonDetail({
				id: "name:Keanu Reeves",
				deps: {
					tmdbApiKey: "v3key",
					fetchImpl: vi.fn(async (input: string | URL | Request) => {
						const url = String(input);
						if (url.includes("/search/person")) {
							return new Response(
								JSON.stringify({
									results: [{ id: 6384, name: "Keanu Reeves" }],
								}),
								{ status: 200 },
							);
						}
						if (url.includes("/person/6384/combined_credits")) {
							return new Response(JSON.stringify({ cast: [], crew: [] }), {
								status: 200,
							});
						}
						if (url.includes("/person/6384")) {
							return new Response(
								JSON.stringify({
									id: 6384,
									name: "Keanu Reeves",
									biography: "Bio",
									profile_path: "/k.jpg",
								}),
								{ status: 200 },
							);
						}
						return new Response(null, { status: 404 });
					}) as unknown as typeof fetch,
				},
			}),
		).toMatchObject({ tmdbId: 6384, name: "Keanu Reeves" });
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
