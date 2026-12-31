import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({
	spawn: spawnMock,
	spawnSync: vi.fn(),
}));

import {
	buildHlsFfmpegArgs,
	buildHlsFmp4Args,
	buildHlsPlaylist,
	cleanupHlsSession,
	getActiveHlsMode,
	prewarmHlsSession,
	readHlsEmbeddedSubtitleSegment,
	readHlsEventPlaylist,
	readHlsFmp4Segment,
	readHlsSegment,
	resolveHlsMode,
	rewriteFmp4Playlist,
} from "./transcode-hls.ts";

function fakeHlsProcess() {
	const proc = new EventEmitter() as EventEmitter & {
		stderr: EventEmitter;
		kill: ReturnType<typeof vi.fn>;
	};
	proc.stderr = new EventEmitter();
	proc.kill = vi.fn();
	return proc;
}

describe("buildHlsPlaylist", () => {
	it("builds a deterministic VOD playlist covering the full duration", () => {
		const m3u8 = buildHlsPlaylist(9.5, 2);
		expect(m3u8).toContain("#EXTM3U");
		expect(m3u8).toContain("#EXT-X-TARGETDURATION:6");
		expect(m3u8).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
		expect(m3u8).toContain("#EXTINF:4.000,\nseg/0.ts?audio=2");
		expect(m3u8).toContain("#EXTINF:4.000,\nseg/1.ts?audio=2");
		expect(m3u8).toContain("#EXTINF:1.500,\nseg/2.ts?audio=2");
		expect(m3u8).toContain("#EXT-X-ENDLIST");
	});
});

describe("buildHlsFfmpegArgs", () => {
	it("encodes 1080p libx264 ultrafast with forced 4s keyframes and ts offset on seeks", () => {
		const args = buildHlsFfmpegArgs({
			url: "https://media.test/movie.mkv",
			headers: { referer: "https://media.test" },
			session: {
				id: "s-1",
				accountKey: "acct-1",
				url: "https://media.test/movie.mkv",
				info: {
					duration: 120,
					videoStreamIndex: 0,
					canCopyVideo: false,
					videoCodec: "avc1.640029",
					mime: 'video/mp4; codecs="avc1.640029, mp4a.40.2"',
					audioTracks: [
						{
							id: 0,
							streamIndex: 1,
							label: "English",
							language: "eng",
							original: true,
							codec: "eac3",
							channels: 6,
							copy: false,
						},
					],
				},
				createdAt: 0,
				lastUsedAt: 0,
				activeProcesses: new Set(),
			},
			audioIndex: 0,
			startSegment: 10,
			outputDir: "/tmp/hls-test",
		});
		expect(args).toContain("-ss");
		expect(args).toContain("40.000");
		expect(args).toContain("-output_ts_offset");
		expect(args).toContain("scale=min(1920\\,iw):-2");
		expect(args).toContain("-sws_flags");
		expect(args).toContain("fast_bilinear");
		expect(args).toContain("ultrafast");
		expect(args).toContain("temp_file+independent_segments");
		expect(args).toContain("10");
	});
});

describe("copy-first fMP4 HLS helpers", () => {
	it("selects fmp4 for copyable streams starting near 0 and ts for seeks or transcodes", () => {
		expect(resolveHlsMode({ info: { canCopyVideo: true } } as never, 0)).toBe(
			"fmp4",
		);
		expect(resolveHlsMode({ info: { canCopyVideo: true } } as never, 16)).toBe(
			"fmp4",
		);
		expect(resolveHlsMode({ info: { canCopyVideo: true } } as never, 120)).toBe(
			"ts",
		);
		expect(
			resolveHlsMode({ info: { canCopyVideo: true } } as never, 0, "ts"),
		).toBe("ts");
		expect(resolveHlsMode({ info: { canCopyVideo: false } } as never, 0)).toBe(
			"ts",
		);
	});

	it("builds copy-first HEVC fMP4 EVENT args with -tag:v hvc1 and copies compatible audio", () => {
		const args = buildHlsFmp4Args({
			url: "https://media.test/movie.mkv",
			session: {
				id: "s-fmp4",
				accountKey: "acct-1",
				url: "https://media.test/movie.mkv",
				info: {
					duration: 120,
					videoStreamIndex: 0,
					canCopyVideo: true,
					videoCodec: "hvc1.2.4.L150.B0",
					mime: 'video/mp4; codecs="hvc1.2.4.L150.B0, mp4a.40.2"',
					audioTracks: [
						{
							id: 0,
							streamIndex: 1,
							label: "English",
							language: "eng",
							original: true,
							codec: "aac",
							channels: 2,
							copy: true,
						},
					],
				},
				createdAt: 0,
				lastUsedAt: 0,
				activeProcesses: new Set(),
			},
			audioIndex: 0,
			outputDir: "/tmp/hls-fmp4",
		});
		expect(args).toContain("-c:v");
		expect(args).toContain("copy");
		expect(args).toContain("-tag:v");
		expect(args).toContain("hvc1");
		expect(args).toContain("-c:a");
		expect(args).toContain("fmp4");
		expect(args).toContain("event");
		expect(args).toContain("init.mp4");

		const transcodeAudioArgs = buildHlsFmp4Args({
			url: "https://media.test/movie.mkv",
			session: {
				id: "s-fmp4-ac3",
				accountKey: "acct-1",
				url: "https://media.test/movie.mkv",
				info: {
					duration: 120,
					videoStreamIndex: 0,
					canCopyVideo: true,
					videoCodec: "hvc1.2.4.L150.B0",
					mime: 'video/mp4; codecs="hvc1.2.4.L150.B0"',
					audioTracks: [
						{
							id: 0,
							streamIndex: 1,
							label: "English",
							language: "eng",
							original: true,
							codec: "ac3",
							channels: 6,
							copy: false,
						},
					],
				},
				createdAt: 0,
				lastUsedAt: 0,
				activeProcesses: new Set(),
			},
			audioIndex: 0,
			outputDir: "/tmp/hls-fmp4-ac3",
		});
		expect(transcodeAudioArgs).toContain("-c:a");
		expect(transcodeAudioArgs).toContain("aac");
	});

	it("rewrites ffmpeg live.m3u8 paths to seg/ endpoints", () => {
		const rewritten = rewriteFmp4Playlist(
			'#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.000,\nseg_0.m4s\n',
			1,
		);
		expect(rewritten).toContain('#EXT-X-MAP:URI="seg/init.mp4?audio=1"');
		expect(rewritten).toContain("\nseg/0.m4s?audio=1\n");
	});
});

describe("readHlsSegment & cleanupHlsSession", () => {
	afterEach(() => {
		cleanupHlsSession("hls-sess-1");
		spawnMock.mockReset();
	});

	it("spawns ffmpeg once for sequential segments and restarts on seek", async () => {
		const session = {
			id: "hls-sess-1",
			accountKey: "acct-1",
			url: "https://media.test/movie.mkv",
			info: {
				duration: 300,
				videoStreamIndex: 0,
				canCopyVideo: false,
				videoCodec: "avc1.640029",
				mime: 'video/mp4; codecs="avc1.640029, mp4a.40.2"',
				audioTracks: [
					{
						id: 0,
						streamIndex: 1,
						label: "English",
						language: "eng",
						original: true,
						codec: "eac3",
						channels: 6,
						copy: false,
					},
				],
			},
			createdAt: 0,
			lastUsedAt: 0,
			activeProcesses: new Set(),
		};

		const firstProc = fakeHlsProcess();
		const seekProc = fakeHlsProcess();
		spawnMock
			.mockImplementationOnce((_cmd, args: string[]) => {
				const outDir = path.dirname(args.at(-1) ?? "");
				fs.writeFileSync(path.join(outDir, "seg_0.ts"), Buffer.from("seg0"));
				fs.writeFileSync(path.join(outDir, "seg_1.ts"), Buffer.from("seg1"));
				return firstProc;
			})
			.mockImplementationOnce((_cmd, args: string[]) => {
				const outDir = path.dirname(args.at(-1) ?? "");
				fs.writeFileSync(path.join(outDir, "seg_50.ts"), Buffer.from("seg50"));
				return seekProc;
			});

		const seg0 = await readHlsSegment(session as never, {
			audioIndex: 0,
			segmentIndex: 0,
		});
		const seg1 = await readHlsSegment(session as never, {
			audioIndex: 0,
			segmentIndex: 1,
		});
		expect(seg0.toString()).toBe("seg0");
		expect(seg1.toString()).toBe("seg1");
		expect(spawnMock).toHaveBeenCalledTimes(1);

		const seg50 = await readHlsSegment(session as never, {
			audioIndex: 0,
			segmentIndex: 50,
		});
		expect(seg50.toString()).toBe("seg50");
		expect(firstProc.kill).toHaveBeenCalledWith("SIGKILL");
		expect(spawnMock).toHaveBeenCalledTimes(2);

		cleanupHlsSession("hls-sess-1");
		expect(seekProc.kill).toHaveBeenCalledWith("SIGKILL");
		expect(
			fs.existsSync(
				path.join(os.tmpdir(), "nuvio-transcode-hls", "hls-sess-1"),
			),
		).toBe(false);
	});

	it("isolates seek restarts into fresh subdirs without calling DELETE /hls/<id> against host runner", async () => {
		const calls: Array<{ url: string; method: string }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				calls.push({ url, method });
				if (url.endsWith("/hls/start")) {
					const body = JSON.parse(String(init?.body)) as { args: string[] };
					const outDir = path.dirname(
						body.args.find((a) => a.endsWith("live.m3u8")) ?? "",
					);
					const segArg = body.args[body.args.indexOf("-start_number") + 1];
					fs.writeFileSync(
						path.join(outDir, `seg_${segArg}.ts`),
						Buffer.from(`seg${segArg}`),
					);
					return new Response(JSON.stringify({ jobId: "hls-host-1" }), {
						status: 200,
					});
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}),
		);

		const session = {
			id: "hls-host-1",
			accountKey: "acct-1",
			url: "https://media.test/movie.mkv",
			hostFfmpeg: {
				enabled: true,
				url: "http://host.docker.internal:8787",
				token: "tok",
			},
			info: {
				duration: 1200,
				videoStreamIndex: 0,
				canCopyVideo: false,
				videoCodec: "avc1.640029",
				mime: 'video/mp4; codecs="avc1.640029, mp4a.40.2"',
				audioTracks: [
					{
						id: 0,
						streamIndex: 1,
						label: "English",
						language: "eng",
						original: true,
						codec: "eac3",
						channels: 6,
						copy: false,
					},
				],
			},
			createdAt: 0,
			lastUsedAt: 0,
			activeProcesses: new Set(),
		};

		try {
			const [a, b] = await Promise.all([
				readHlsSegment(session as never, { audioIndex: 0, segmentIndex: 90 }),
				readHlsSegment(session as never, { audioIndex: 0, segmentIndex: 90 }),
			]);
			expect(a.toString()).toBe("seg90");
			expect(b.toString()).toBe("seg90");
			expect(calls.filter((c) => c.url.endsWith("/hls/start"))).toHaveLength(1);

			const back = await readHlsSegment(session as never, {
				audioIndex: 0,
				segmentIndex: 86,
			});
			expect(back.toString()).toBe("seg86");
			expect(calls.filter((c) => c.url.endsWith("/hls/start"))).toHaveLength(2);
			expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
		} finally {
			cleanupHlsSession("hls-host-1");
			vi.unstubAllGlobals();
		}
	});
});

describe("HLS fMP4, prewarm, pruning, subtitles, and error handling", () => {
	function makeSession(id: string, canCopyVideo = true) {
		return {
			id,
			accountKey: "acct-1",
			url: "https://media.test/movie.mkv",
			info: {
				duration: 600,
				videoStreamIndex: 0,
				canCopyVideo,
				videoCodec: canCopyVideo ? "hvc1.2.4.L150.B0" : "avc1.640029",
				mime: 'video/mp4; codecs="hvc1.2.4.L150.B0, mp4a.40.2"',
				audioTracks: [
					{
						id: 0,
						streamIndex: 1,
						label: "English",
						language: "eng",
						original: true,
						codec: "aac",
						channels: 2,
						copy: true,
					},
				],
				subtitleTracks: [
					{
						id: 0,
						streamIndex: 2,
						label: "English",
						language: "eng",
						codec: "subrip",
					},
				],
			},
			createdAt: 0,
			lastUsedAt: 0,
			activeProcesses: new Set(),
		};
	}

	afterEach(() => {
		for (const id of [
			"hls-fmp4-sess",
			"hls-err-sess",
			"hls-prune-sess",
			"hls-host-err",
		]) {
			cleanupHlsSession(id);
		}
		spawnMock.mockReset();
		vi.unstubAllGlobals();
	});

	it("prewarms, serves fMP4 EVENT playlist + segments + subtitles, and reports active mode", async () => {
		const session = makeSession("hls-fmp4-sess", true);
		expect(getActiveHlsMode(session as never)).toBe("fmp4");

		let capturedOutDir = "";
		const proc = fakeHlsProcess();
		spawnMock.mockImplementationOnce((_cmd, args: string[]) => {
			capturedOutDir = path.dirname(args.at(-1) ?? "");
			fs.writeFileSync(
				path.join(capturedOutDir, "live.m3u8"),
				'#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.000,\nseg_0.m4s\n#EXTINF:3.000,\nseg_1.m4s\n',
			);
			fs.writeFileSync(
				path.join(capturedOutDir, "init.mp4"),
				Buffer.from("init"),
			);
			fs.writeFileSync(
				path.join(capturedOutDir, "seg_0.m4s"),
				Buffer.from("m4s0"),
			);
			fs.writeFileSync(
				path.join(capturedOutDir, "sub_0.vtt"),
				"WEBVTT\n\n00:00.500 --> 00:02.000\nHello fmp4\n",
			);
			return proc;
		});

		const onStart = vi.fn();
		const mode = await prewarmHlsSession(session as never, {
			audioIndex: 0,
			startAtSeconds: 0,
			onStart,
		});
		expect(mode).toBe("fmp4");
		expect(onStart).toHaveBeenCalledWith({
			mode: "fmp4",
			startSegment: 0,
			audioIndex: 0,
			host: false,
		});
		expect(getActiveHlsMode(session as never)).toBe("fmp4");

		const playlist = await readHlsEventPlaylist(session as never, {
			audioIndex: 0,
		});
		expect(playlist).toContain('URI="seg/init.mp4?audio=0"');
		expect(playlist).toContain("seg/0.m4s?audio=0");

		const initBytes = await readHlsFmp4Segment(session as never, {
			filename: "init.mp4",
			audioIndex: 0,
			segmentIndex: 0,
		});
		expect(initBytes.toString()).toBe("init");

		const subVtt = await readHlsEmbeddedSubtitleSegment(session as never, {
			subtitleId: 0,
			mode: "fmp4",
			audioIndex: 0,
			segmentIndex: 0,
		});
		expect(subVtt).toContain("Hello fmp4");

		// Reusable fmp4 runner stays active after clean exit if live.m3u8 exists
		proc.emit("close", 0, null);
		const cachedPlaylist = await readHlsEventPlaylist(session as never, {
			audioIndex: 0,
		});
		expect(cachedPlaylist).toContain("seg/0.m4s?audio=0");
		expect(spawnMock).toHaveBeenCalledTimes(1);
	});

	it("handles TS subtitle windows, missing VTT files, and pruning old TS segments", async () => {
		const session = makeSession("hls-prune-sess", false);
		let outDir = "";
		const proc = fakeHlsProcess();
		spawnMock.mockImplementationOnce((_cmd, args: string[]) => {
			outDir = path.dirname(args.at(-1) ?? "");
			for (let i = 0; i <= 26; i += 1) {
				fs.writeFileSync(
					path.join(outDir, `seg_${i}.ts`),
					Buffer.from(`seg${i}`),
				);
			}
			return proc;
		});

		await readHlsSegment(session as never, { audioIndex: 0, segmentIndex: 0 });
		await readHlsSegment(session as never, { audioIndex: 0, segmentIndex: 8 });
		await readHlsSegment(session as never, { audioIndex: 0, segmentIndex: 16 });
		await readHlsSegment(session as never, { audioIndex: 0, segmentIndex: 24 });
		const seg26 = await readHlsSegment(session as never, {
			audioIndex: 0,
			segmentIndex: 26,
		});
		expect(seg26.toString()).toBe("seg26");
		expect(fs.existsSync(path.join(outDir, "seg_0.ts"))).toBe(false);
		expect(fs.existsSync(path.join(outDir, "seg_1.ts"))).toBe(false);
		expect(fs.existsSync(path.join(outDir, "seg_2.ts"))).toBe(true);

		const emptyVtt = await readHlsEmbeddedSubtitleSegment(session as never, {
			subtitleId: 0,
			mode: "ts",
			audioIndex: 0,
			segmentIndex: 26,
		});
		expect(emptyVtt).toContain("WEBVTT");
	});

	it("propagates local ffmpeg spawn errors, non-zero exits, aborts, and host runner failures", async () => {
		const errSession = makeSession("hls-err-sess", true);
		const crashProc = fakeHlsProcess();
		spawnMock.mockImplementationOnce(() => {
			setTimeout(() => {
				crashProc.stderr.emit("data", Buffer.from("mux error"));
				crashProc.emit("close", 1, null);
			}, 5);
			return crashProc;
		});
		const onError = vi.fn();
		await expect(
			readHlsEventPlaylist(errSession as never, {
				audioIndex: 0,
				onError,
			}),
		).rejects.toThrow("mux error");
		expect(onError).toHaveBeenCalledWith("mux error");

		const spawnErrProc = fakeHlsProcess();
		spawnMock.mockImplementationOnce(() => {
			setTimeout(() => {
				spawnErrProc.emit("error", new Error("ENOENT"));
			}, 5);
			return spawnErrProc;
		});
		const onSpawnError = vi.fn();
		await expect(
			readHlsFmp4Segment(errSession as never, {
				filename: "init.mp4",
				audioIndex: 0,
				segmentIndex: 0,
				onError: onSpawnError,
			}),
		).rejects.toThrow("ENOENT");
		expect(onSpawnError).toHaveBeenCalledWith("ENOENT");

		const aborted = new AbortController();
		aborted.abort();
		spawnMock.mockImplementationOnce(() => fakeHlsProcess());
		await expect(
			readHlsEventPlaylist(errSession as never, {
				audioIndex: 0,
				signal: aborted.signal,
			}),
		).rejects.toThrow("HLS playlist request aborted");

		await expect(
			readHlsFmp4Segment(errSession as never, {
				filename: "init.mp4",
				audioIndex: 0,
				segmentIndex: 0,
				signal: aborted.signal,
			}),
		).rejects.toThrow("HLS segment request aborted");

		await expect(
			readHlsEmbeddedSubtitleSegment(errSession as never, {
				subtitleId: 0,
				mode: "fmp4",
				audioIndex: 0,
				segmentIndex: 0,
				signal: aborted.signal,
			}),
		).rejects.toThrow("HLS subtitle request aborted");

		const hostErrSession = {
			...makeSession("hls-host-err", false),
			hostFfmpeg: {
				enabled: true,
				url: "http://host.docker.internal:8787",
				token: "tok",
			},
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				if (String(input).endsWith("/hls/start")) {
					return new Response(JSON.stringify({ ok: true }), { status: 200 });
				}
				return new Response(
					JSON.stringify({ exited: true, exitError: "host crash" }),
					{ status: 200 },
				);
			}),
		);
		await expect(
			readHlsSegment(hostErrSession as never, {
				audioIndex: 0,
				segmentIndex: 0,
			}),
		).rejects.toThrow("host crash");

		// When host /hls/start fails, falls back to local ffmpeg spawn
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(null, { status: 500 })),
		);
		const fallbackProc = fakeHlsProcess();
		spawnMock.mockImplementationOnce((_cmd, args: string[]) => {
			const dir = path.dirname(args.at(-1) ?? "");
			fs.writeFileSync(path.join(dir, "seg_0.ts"), Buffer.from("local-fb"));
			return fallbackProc;
		});
		const fb = await readHlsSegment(hostErrSession as never, {
			audioIndex: 0,
			segmentIndex: 0,
		});
		expect(fb.toString()).toBe("local-fb");
	});

	it("polls fMP4 playlist and subtitle windows across ticks, handles signal kills and host fMP4 exits", async () => {
		const pollSess = makeSession("hls-fmp4-sess", true);
		cleanupHlsSession("hls-fmp4-sess");

		let outDir = "";
		const proc = fakeHlsProcess();
		spawnMock.mockImplementationOnce((_cmd, args: string[]) => {
			outDir = path.dirname(args.at(-1) ?? "");
			fs.writeFileSync(path.join(outDir, "live.m3u8"), "#EXTM3U\n");
			setTimeout(() => {
				fs.writeFileSync(
					path.join(outDir, "live.m3u8"),
					'#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1.000,\nseg_0.m4s\n',
				);
			}, 25);
			return proc;
		});

		const playlist = await readHlsEventPlaylist(pollSess as never, {
			audioIndex: 0,
		});
		expect(playlist).toContain("seg/0.m4s?audio=0");

		// live.m3u8 currently has only 1.000s (< windowEnd=4s), so waiting triggers loop + ENDLIST write
		setTimeout(() => {
			fs.writeFileSync(
				path.join(outDir, "live.m3u8"),
				'#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1.000,\nseg_0.m4s\n#EXT-X-ENDLIST\n',
			);
		}, 25);
		const vtt = await readHlsEmbeddedSubtitleSegment(pollSess as never, {
			subtitleId: 0,
			mode: "fmp4",
			audioIndex: 0,
			segmentIndex: 0,
		});
		expect(vtt).toContain("WEBVTT");

		// Exiting runner mid-wait in waitForFmp4Window returns cleanly
		cleanupHlsSession("hls-fmp4-sess");
		const exitProc = fakeHlsProcess();
		spawnMock.mockImplementationOnce((_cmd, args: string[]) => {
			outDir = path.dirname(args.at(-1) ?? "");
			fs.writeFileSync(
				path.join(outDir, "live.m3u8"),
				'#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1.000,\nseg_0.m4s\n',
			);
			return exitProc;
		});
		const subWait = readHlsEmbeddedSubtitleSegment(pollSess as never, {
			subtitleId: 0,
			mode: "fmp4",
			audioIndex: 0,
			segmentIndex: 0,
		});
		setTimeout(() => {
			exitProc.emit("close", 0, null);
		}, 25);
		expect(await subWait).toContain("WEBVTT");

		// Killing runner mid-wait throws "HLS runner replaced" on file wait and returns early on subtitle wait
		cleanupHlsSession("hls-fmp4-sess");
		spawnMock.mockImplementation(() => fakeHlsProcess());
		const replaced = readHlsEventPlaylist(pollSess as never, { audioIndex: 0 });
		setTimeout(() => {
			cleanupHlsSession("hls-fmp4-sess");
		}, 20);
		await expect(replaced).rejects.toThrow("HLS runner replaced");

		const killedSub = readHlsEmbeddedSubtitleSegment(pollSess as never, {
			subtitleId: 0,
			mode: "fmp4",
			audioIndex: 0,
			segmentIndex: 0,
		});
		setTimeout(() => {
			cleanupHlsSession("hls-fmp4-sess");
		}, 20);
		expect(await killedSub).toContain("WEBVTT");

		cleanupHlsSession("hls-fmp4-sess");
		const sigProc = fakeHlsProcess();
		const tsSess = makeSession("hls-err-sess", false);
		cleanupHlsSession("hls-err-sess");
		spawnMock.mockImplementationOnce(() => {
			setTimeout(() => {
				sigProc.emit("close", null, "SIGKILL");
			}, 10);
			return sigProc;
		});
		await expect(
			readHlsSegment(tsSess as never, { audioIndex: 0, segmentIndex: 0 }),
		).rejects.toThrow("ffmpeg exited with SIGKILL");
	});
});
