import { describe, expect, it } from "vitest";
import { buildHlsFfmpegArgs } from "./transcode-hls.ts";
import {
	buildHlsMasterPlaylist,
	buildHlsSubtitlePlaylist,
	extractProbeSubtitles,
	HLS_MPEGTS_START_PTS,
	normalizeHlsWebVtt,
	sliceWebVttWindow,
} from "./transcode-hls-subtitles.ts";

describe("transcode-hls-subtitles", () => {
	it("normalizes WebVTT with HLS MPEG-TS timestamp mapping", () => {
		const normalized = normalizeHlsWebVtt(
			"\uFEFFWEBVTT\r\n\r\n00:01.000 --> 00:03.000\r\nHello\r\n",
		);
		expect(normalized).toContain(
			`WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:${HLS_MPEGTS_START_PTS},LOCAL:00:00:00.000\n\n00:01.000 --> 00:03.000\nHello\n`,
		);
	});

	it("slices ffmpeg relative WebVTT cues into absolute movie-time 4s windows", () => {
		const ffmpegVtt = [
			"WEBVTT",
			"",
			"00:00.500 --> 00:02.000",
			"First line",
			"",
			"00:05.000 --> 00:07.500",
			"Second line",
			"",
		].join("\n");
		// ffmpeg started at segment 15 (60s); segment 16 covers [64s, 68s)
		const seg16 = sliceWebVttWindow(ffmpegVtt, 60, { start: 64, end: 68 });
		expect(seg16).toContain(
			`X-TIMESTAMP-MAP=MPEGTS:${HLS_MPEGTS_START_PTS},LOCAL:00:00:00.000`,
		);
		expect(seg16).not.toContain("First line");
		expect(seg16).toContain("00:01:05.000 --> 00:01:07.500\nSecond line");
	});

	it("builds master HLS playlist with embedded and addon subtitle renditions", () => {
		const master = buildHlsMasterPlaylist({
			audioIndex: 1,
			activeSubId: "addon-0",
			embeddedSubtitles: [
				{
					id: 0,
					streamIndex: 9,
					label: "English",
					language: "eng",
					codec: "subrip",
				},
			],
			addonSubtitles: [
				{
					id: "0",
					key: "k-1",
					label: "English (OpenSubtitles)",
					language: "en",
					vtt: "WEBVTT\n\n",
				},
			],
		});
		expect(master).toContain('TYPE=SUBTITLES,GROUP-ID="subs"');
		expect(master).toContain(
			'NAME="English (OpenSubtitles)",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI="sub/addon-0.m3u8"',
		);
		expect(master).toContain(
			'NAME="English",LANGUAGE="eng",DEFAULT=NO,AUTOSELECT=NO,FORCED=NO,URI="sub/emb-0.m3u8?audio=1&mode=ts"',
		);
		expect(master).toContain('SUBTITLES="subs"');
		expect(master).toContain("media.m3u8?audio=1&mode=ts");
	});

	it("advertises original HEVC codecs and fmp4 mode in copy-first master playlists", () => {
		const master = buildHlsMasterPlaylist({
			audioIndex: 0,
			mode: "fmp4",
			videoCodec: "hvc1.2.4.L150.B0",
		});
		expect(master).toContain('CODECS="hvc1.2.4.L150.B0,mp4a.40.2"');
		expect(master).toContain("media.m3u8?audio=0&mode=fmp4");
	});

	it("builds VOD subtitle playlists for addon single-file and embedded segments", () => {
		const addon = buildHlsSubtitlePlaylist({
			durationSeconds: 120,
			segmentSeconds: 4,
			trackPath: "addon-0",
			singleFile: true,
		});
		expect(addon).toContain("#EXTINF:120.000,\naddon-0/0.vtt");

		const emb = buildHlsSubtitlePlaylist({
			durationSeconds: 6,
			segmentSeconds: 4,
			trackPath: "emb-0",
			singleFile: false,
			query: "audio=2",
		});
		expect(emb).toContain("#EXTINF:4.000,\nemb-0/0.vtt?audio=2");
		expect(emb).toContain("#EXTINF:2.000,\nemb-0/1.vtt?audio=2");
	});

	it("maps embedded text subtitle streams to live WebVTT outputs in buildHlsFfmpegArgs", () => {
		const args = buildHlsFfmpegArgs({
			url: "https://media.test/movie.mkv",
			session: {
				id: "s-sub",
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
					subtitleTracks: [
						{
							id: 0,
							streamIndex: 9,
							label: "English",
							language: "eng",
							codec: "subrip",
						},
					],
				},
				createdAt: 0,
				lastUsedAt: 0,
				activeProcesses: new Set(),
			},
			audioIndex: 0,
			startSegment: 0,
			outputDir: "/tmp/hls-sub-test",
		});
		expect(args).not.toContain("-sn");
		expect(args).toContain("0:9");
		expect(args).toContain("webvtt");
		expect(args).toContain("/tmp/hls-sub-test/sub_0.vtt");
	});

	it("handles missing headers, invalid cues, comments, and extractProbeSubtitles edge cases", () => {
		const rawBodyOnly = normalizeHlsWebVtt(
			"00:01.000 --> 00:02.000\nLine\n",
			0,
		);
		expect(rawBodyOnly).toContain(
			"WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n00:01.000",
		);

		const strippedHeader = normalizeHlsWebVtt(
			"WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:999,LOCAL:00:00:00.000\n\n00:01.000 --> 00:02.000\nOk\n",
			0,
		);
		expect(strippedHeader).not.toContain("MPEGTS:999");

		const sliced = sliceWebVttWindow(
			[
				"WEBVTT",
				"",
				"NOTE ignore comment",
				"",
				"block without arrow",
				"",
				"bad:ts --> 00:02.000",
				"Bad start",
				"",
				"00:00:01.000 --> 00:00:02.000 align:start position:10%",
				"With settings",
				"",
			].join("\n"),
			0,
			{ start: 0, end: 4 },
			0,
		);
		expect(sliced).toContain(
			"00:00:01.000 --> 00:00:02.000 align:start position:10%\nWith settings",
		);
		expect(sliced).not.toContain("Bad start");

		const emptySlice = sliceWebVttWindow(
			"WEBVTT\n\n00:20.000 --> 00:21.000\nLater\n",
			0,
			{ start: 0, end: 4 },
		);
		expect(emptySlice).toBe(
			`WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:${HLS_MPEGTS_START_PTS},LOCAL:00:00:00.000\n\n`,
		);

		const extracted = extractProbeSubtitles([
			{ index: 3, codec_type: "subtitle", codec_name: "hdmv_pgs_subtitle" },
			{
				index: 4,
				codec_type: "subtitle",
				codec_name: "subrip",
				tags: { LANGUAGE: "spa", TITLE: "Spanish" },
			},
			{ index: 5, codec_type: "subtitle", codec_name: "webvtt" },
		]);
		expect(extracted).toEqual([
			{
				id: 0,
				streamIndex: 4,
				label: "Spanish",
				language: "spa",
				codec: "subrip",
			},
			{
				id: 1,
				streamIndex: 5,
				label: "Subtitle 2",
				language: "",
				codec: "webvtt",
			},
		]);

		const fallbackDuration = buildHlsSubtitlePlaylist({
			durationSeconds: 0,
			segmentSeconds: 4,
			trackPath: "addon-0",
			singleFile: true,
		});
		expect(fallbackDuration).toContain("#EXTINF:4.000,\naddon-0/0.vtt");
	});
});
