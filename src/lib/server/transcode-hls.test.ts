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
	HLS_SEGMENT_SECONDS,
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
		const m3u8 = buildHlsPlaylist(5.5, 2);
		expect(m3u8).toContain("#EXTM3U");
		expect(m3u8).toContain(`#EXT-X-TARGETDURATION:${HLS_SEGMENT_SECONDS}`);
		expect(m3u8).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
		expect(m3u8).toContain("#EXTINF:2.000,\nseg/0.ts?audio=2");
		expect(m3u8).toContain("#EXTINF:2.000,\nseg/1.ts?audio=2");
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
		expect(args).toContain("20.000");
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
});
