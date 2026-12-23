import fs from "fs";
import path from "path";
import { eq } from "drizzle-orm";
import ffmpeg from "fluent-ffmpeg";
import { nanoid } from "nanoid";
import { getDb, schema } from "@/lib/db";
import type { Project } from "@/lib/db/schema";
import type { TimelineClip, TimelineState, TimelineTrack } from "@/lib/timeline/types";
import { timelineContentEndFrame } from "@/lib/timeline/playhead";
import { isEmbeddedAudioClip } from "@/lib/timeline/embedded-audio-sync";
import { isVideoClip } from "@/lib/timeline/video-layout";
import {
  ensureProjectDirs,
  resolveProjectRoot,
} from "@/lib/paths/project-paths";
import type {
  ExportProgressCallback,
  ExportResult,
  ExportSettings,
} from "@/lib/services/ffmpeg-export";
import { resolveFfmpegBinary } from "@/lib/services/ffmpeg-path";
import { getFfmpegPathSetting } from "@/lib/services/settings";
import {
  buildExactSizeVideoFilter,
  buildExportVideoRateOptions,
  buildOverlayDrawtextFilters,
  EXPORT_LOUDNORM_FILTER,
  resolveOutputFrameSize,
} from "@/lib/services/export-filters";
import { parseProjectRenderSettings } from "@/lib/services/render-settings-resolver";
import { writeSilentWav } from "@/lib/services/silent-wav";
import { listTextOverlays } from "@/lib/services/text-overlays";
import { durationMs } from "@/lib/timing/frames";

const BLACK_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function configureFfmpeg(customPath?: string | null): Promise<void> {
  const resolved = await resolveFfmpegBinary(customPath);
  if (!resolved || resolved === "ffmpeg") return;
  ffmpeg.setFfmpegPath(resolved);
  const ffprobePath = resolved.replace(/ffmpeg(\.exe)?$/i, "ffprobe$1");
  if (fs.existsSync(ffprobePath)) {
    ffmpeg.setFfprobePath(ffprobePath);
  }
}

export function clipDurationFrames(clip: TimelineClip, fps: number): number {
  void fps;
  if (clip.trimOutFrames != null && clip.trimOutFrames > clip.trimInFrames) {
    return clip.trimOutFrames - clip.trimInFrames;
  }
  return clip.durationFrames;
}

export type PrimaryVideoSegment =
  | { kind: "gap"; startFrame: number; durationFrames: number }
  | { kind: "clip"; startFrame: number; durationFrames: number; clip: TimelineClip };

/** Lay V1 clips onto a continuous timeline, inserting black gaps where needed. */
export function planPrimaryVideoSegments(
  clips: TimelineClip[]
): PrimaryVideoSegment[] {
  const ordered = [...clips].sort((a, b) => {
    if (a.startFrame !== b.startFrame) return a.startFrame - b.startFrame;
    return a.id.localeCompare(b.id);
  });
  const segments: PrimaryVideoSegment[] = [];
  let cursor = 0;
  for (const clip of ordered) {
    const startFrame = Math.max(0, clip.startFrame);
    if (startFrame > cursor) {
      segments.push({
        kind: "gap",
        startFrame: cursor,
        durationFrames: startFrame - cursor,
      });
    }
    const durationFrames = Math.max(1, clipDurationFrames(clip, 24));
    segments.push({
      kind: "clip",
      startFrame,
      durationFrames,
      clip,
    });
    cursor = Math.max(cursor, startFrame + durationFrames);
  }
  return segments;
}

function resolveClipAbsolutePath(
  projectRoot: string,
  clip: TimelineClip
): string | null {
  const db = getDb();
  if (clip.sourceType === "shot") {
    const shot = db
      .select()
      .from(schema.shots)
      .where(eq(schema.shots.id, clip.sourceRef))
      .get();
    const rel = shot?.videoPath ?? shot?.placeholderPath;
    if (!rel) return null;
    const abs = path.join(projectRoot, rel);
    return fs.existsSync(abs) ? abs : null;
  }
  if (clip.sourceType === "file" || clip.sourceType === "image") {
    const abs = path.isAbsolute(clip.sourceRef)
      ? clip.sourceRef
      : path.join(projectRoot, clip.sourceRef);
    return fs.existsSync(abs) ? abs : null;
  }
  return null;
}

function runFfmpeg(command: ffmpeg.FfmpegCommand): Promise<void> {
  return new Promise((resolve, reject) => {
    command.on("end", () => resolve()).on("error", (err) => reject(err)).run();
  });
}

function probeHasAudioStream(filePath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err) return reject(err);
      resolve(
        (metadata.streams ?? []).some((stream) => stream.codec_type === "audio")
      );
    });
  });
}

function writeBlackPng(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.from(BLACK_PNG_BASE64, "base64"));
}

function resolveExportOverlayFontPath(): string {
  return path.join(process.cwd(), "assets", "fonts", "DejaVuSans-Bold.ttf");
}

async function renderPictureSegment(options: {
  inputPath: string | null;
  outputPath: string;
  startSec: number;
  durationSec: number;
  fps: number;
  frameSize: { width: number; height: number };
  keepAudio: boolean;
  stillImage: boolean;
}): Promise<void> {
  const {
    inputPath,
    outputPath,
    startSec,
    durationSec,
    fps,
    frameSize,
    keepAudio,
    stillImage,
  } = options;
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  let command = ffmpeg();
  if (!inputPath) {
    const blackPath = outputPath.replace(/(\.[^.]+)?$/, "-black.png");
    writeBlackPng(blackPath);
    command = command.input(blackPath).inputOptions(["-loop", "1"]);
  } else if (stillImage) {
    command = command.input(inputPath).inputOptions(["-loop", "1"]);
  } else {
    command = command.input(inputPath).setStartTime(startSec);
  }

  const outputOptions = [
    "-r",
    String(fps),
    "-vsync",
    "cfr",
    "-c:v",
    "libx264",
    "-qp",
    "0",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
  ];
  command = command.videoFilters(
    buildExactSizeVideoFilter(frameSize.width, frameSize.height)
  );

  const sourceHasAudio =
    Boolean(inputPath) &&
    keepAudio &&
    !stillImage &&
    (await probeHasAudioStream(inputPath!).catch(() => false));

  if (sourceHasAudio) {
    outputOptions.push("-map", "0:v:0", "-map", "0:a:0", "-af", "apad");
  } else {
    const silencePath = outputPath.replace(/(\.[^.]+)?$/, "-silence.wav");
    writeSilentWav(silencePath, durationSec + 0.05);
    command = command.input(silencePath);
    outputOptions.push("-map", "0:v:0", "-map", "1:a:0");
  }
  outputOptions.push("-c:a", "aac", "-ar", "48000", "-ac", "2");

  await runFfmpeg(
    command
      .setDuration(durationSec)
      .outputOptions(outputOptions)
      .output(outputPath)
  );
}

function collectMixClips(timeline: TimelineState): Array<{
  clip: TimelineClip;
  volume: number;
}> {
  const mix: Array<{ clip: TimelineClip; volume: number }> = [];
  for (const track of timeline.audioTracks) {
    if (track.muted) continue;
    const trackVolume = track.volume ?? 1;
    for (const clip of track.clips) {
      if (isEmbeddedAudioClip(clip)) continue;
      mix.push({
        clip,
        volume: (clip.volume ?? 1) * trackVolume,
      });
    }
  }
  return mix;
}

function overlayTracks(timeline: TimelineState): TimelineTrack[] {
  return timeline.videoTracks.slice(1).filter((track) => !track.muted);
}

export async function exportFromTimelineState(options: {
  project: Project;
  sequenceId: string;
  timeline: TimelineState;
  settings: ExportSettings;
  onProgress?: ExportProgressCallback;
}): Promise<ExportResult> {
  const { project, sequenceId, timeline, settings, onProgress } = options;
  const fps = settings.fps ?? project.defaultFps;
  const projectRoot = resolveProjectRoot(project);
  const dirs = ensureProjectDirs(project);
  await configureFfmpeg(await getFfmpegPathSetting());

  const frameSize =
    resolveOutputFrameSize(
      parseProjectRenderSettings(project.renderSettingsJson)
    ) ?? { width: 1920, height: 1080 };

  const v1 = timeline.videoTracks[0];
  const keepEmbeddedAudio = settings.includeAudio !== false && !v1?.muted;
  const segments = planPrimaryVideoSegments(v1?.clips ?? []);
  if (segments.length === 0) {
    throw new Error("No exportable clips on the timeline");
  }

  const scratchDir = path.join(dirs.scratch, "timeline-export", nanoid());
  fs.mkdirSync(scratchDir, { recursive: true });
  const segmentPaths: string[] = [];
  let renderedFrames = 0;
  const plannedFrames = segments.reduce(
    (sum, segment) => sum + segment.durationFrames,
    0
  );

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const durationSec = durationMs(segment.durationFrames, fps) / 1000;
    const outSegment = path.join(
      scratchDir,
      `seg-${String(i).padStart(3, "0")}.mp4`
    );

    await onProgress?.({
      progress: 0.05 + (renderedFrames / Math.max(1, plannedFrames)) * 0.4,
      message:
        segment.kind === "gap"
          ? "Rendering timeline gap…"
          : `Rendering timeline clip ${i + 1} of ${segments.length}…`,
      currentFrame: renderedFrames,
      totalFrames: plannedFrames,
    });

    if (segment.kind === "gap") {
      await renderPictureSegment({
        inputPath: null,
        outputPath: outSegment,
        startSec: 0,
        durationSec,
        fps,
        frameSize,
        keepAudio: false,
        stillImage: true,
      });
    } else {
      const inputPath = resolveClipAbsolutePath(projectRoot, segment.clip);
      if (!inputPath) {
        await renderPictureSegment({
          inputPath: null,
          outputPath: outSegment,
          startSec: 0,
          durationSec,
          fps,
          frameSize,
          keepAudio: false,
          stillImage: true,
        });
      } else {
        const stillImage =
          segment.clip.sourceType === "image" || !isVideoClip(segment.clip);
        await renderPictureSegment({
          inputPath,
          outputPath: outSegment,
          startSec: segment.clip.trimInFrames / fps,
          durationSec,
          fps,
          frameSize,
          keepAudio: keepEmbeddedAudio,
          stillImage,
        });
      }
    }
    segmentPaths.push(outSegment);
    renderedFrames += segment.durationFrames;
  }

  if (segmentPaths.length === 0) {
    throw new Error("No exportable clips on the timeline");
  }

  const totalFrames = Math.max(plannedFrames, timelineContentEndFrame(timeline));

  await onProgress?.({
    progress: 0.5,
    message: "Assembling timeline…",
    currentFrame: 0,
    totalFrames,
  });

  const listFile = path.join(scratchDir, "concat.txt");
  fs.writeFileSync(
    listFile,
    segmentPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n")
  );

  const assembledPath = path.join(scratchDir, "assembled.mp4");
  await runFfmpeg(
    ffmpeg()
      .input(listFile)
      .inputOptions(["-f", "concat", "-safe", "0"])
      .outputOptions(["-c", "copy"])
      .output(assembledPath)
  );

  let picturePath = assembledPath;
  const overlays = overlayTracks(timeline);
  const overlayJobs: Array<{
    clip: TimelineClip;
    inputPath: string;
    startSec: number;
    durationSec: number;
  }> = [];
  for (const track of overlays) {
    for (const clip of track.clips) {
      const inputPath = resolveClipAbsolutePath(projectRoot, clip);
      if (!inputPath) continue;
      overlayJobs.push({
        clip,
        inputPath,
        startSec: clip.startFrame / fps,
        durationSec: clipDurationFrames(clip, fps) / fps,
      });
    }
  }

  if (overlayJobs.length > 0) {
    const overlaidPath = path.join(scratchDir, "overlaid.mp4");
    let command = ffmpeg(picturePath);
    overlayJobs.forEach((job) => {
      const still =
        job.clip.sourceType === "image" || !isVideoClip(job.clip);
      if (still) {
        command = command.input(job.inputPath).inputOptions(["-loop", "1"]);
      } else {
        command = command
          .input(job.inputPath)
          .inputOptions(["-ss", String(job.clip.trimInFrames / fps)]);
      }
    });

    const filters: string[] = [];
    let lastLabel = "0:v";
    overlayJobs.forEach((job, index) => {
      const scaled = `ov${index}`;
      const out = `vo${index}`;
      filters.push(
        `[${index + 1}:v]${buildExactSizeVideoFilter(frameSize.width, frameSize.height)},setpts=PTS+${job.startSec}/TB[${scaled}]`
      );
      const enable = `between(t,${job.startSec},${job.startSec + job.durationSec})`;
      filters.push(
        `[${lastLabel}][${scaled}]overlay=eof_action=pass:enable='${enable}'[${out}]`
      );
      lastLabel = out;
    });

    const videoCodec =
      settings.videoCodec ??
      ((settings.format ?? "mp4") === "webm" ? "libvpx-vp9" : "libx264");
    await runFfmpeg(
      command
        .complexFilter(filters)
        .outputOptions([
          "-map",
          `[${lastLabel}]`,
          "-map",
          "0:a:0",
          "-c:v",
          videoCodec,
          ...buildExportVideoRateOptions(videoCodec, frameSize),
          "-c:a",
          "copy",
        ])
        .output(overlaidPath)
    );
    picturePath = overlaidPath;
  }

  const overlaysToBurn = listTextOverlays(project.id, sequenceId);
  const fontPath = resolveExportOverlayFontPath();
  const drawtextFilters = fs.existsSync(fontPath)
    ? buildOverlayDrawtextFilters(overlaysToBurn, fps, fontPath)
    : [];

  const format = settings.format ?? "mp4";
  const outputName =
    settings.outputFileName ??
    `export-${Date.now()}-${frameSize.height}p-timeline.${format}`;
  const outputAbsolute = path.join(dirs.exports, outputName);
  fs.mkdirSync(path.dirname(outputAbsolute), { recursive: true });

  const videoCodec =
    settings.videoCodec ?? (format === "webm" ? "libvpx-vp9" : "libx264");
  const includeAudio = settings.includeAudio !== false;
  const mixClips = includeAudio ? collectMixClips(timeline) : [];
  const encodedPath =
    mixClips.length > 0
      ? path.join(scratchDir, `encoded.${format}`)
      : outputAbsolute;

  const encodeCommand = ffmpeg(picturePath);
  if (drawtextFilters.length > 0) {
    encodeCommand.videoFilters(drawtextFilters);
  }
  await runFfmpeg(
    encodeCommand.outputOptions([
      "-r",
      String(fps),
      "-vsync",
      "cfr",
      "-c:v",
      videoCodec,
      ...(settings.crf != null
        ? ["-crf", String(settings.crf), "-pix_fmt", "yuv420p"]
        : buildExportVideoRateOptions(videoCodec, frameSize)),
      ...(format === "mp4" ? ["-movflags", "+faststart"] : []),
      ...(includeAudio
        ? [
            "-c:a",
            "aac",
            "-ar",
            "48000",
            ...(mixClips.length === 0 ? ["-af", EXPORT_LOUDNORM_FILTER] : []),
          ]
        : ["-an"]),
    ]).output(encodedPath)
  );

  let finalOutput = encodedPath;
  let audioSource: ExportResult["meta"]["audioSource"] = includeAudio
    ? "timeline"
    : "none";

  if (includeAudio && mixClips.length > 0) {
    await onProgress?.({
      progress: 0.82,
      message: "Mixing timeline audio…",
      currentFrame: totalFrames,
      totalFrames,
    });

    const mixedPath = path.join(
      dirs.exports,
      outputName.replace(/\.[^.]+$/, `-audio.${format}`)
    );
    let command = ffmpeg(encodedPath);
    const filters: string[] = ["[0:a:0]anull[base]"];
    const mixInputs = ["[base]"];

    mixClips.forEach((entry, index) => {
      const abs = path.isAbsolute(entry.clip.sourceRef)
        ? entry.clip.sourceRef
        : path.join(projectRoot, entry.clip.sourceRef);
      command = command.input(abs);
      const startMs = Math.round(durationMs(entry.clip.startFrame, fps));
      const durationSec = clipDurationFrames(entry.clip, fps) / fps;
      const trimStart = (entry.clip.trimInFrames ?? 0) / fps;
      const label = `trk${index}`;
      const volume = Math.min(2, Math.max(0, entry.volume));
      filters.push(
        `[${index + 1}:a]atrim=start=${trimStart}:duration=${durationSec},asetpts=PTS-STARTPTS,adelay=${startMs}|${startMs},volume=${volume}[${label}]`
      );
      mixInputs.push(`[${label}]`);
    });

    filters.push(
      `${mixInputs.join("")}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0[mixed]`
    );
    filters.push(`[mixed]${EXPORT_LOUDNORM_FILTER}[aout]`);

    await runFfmpeg(
      command
        .complexFilter(filters)
        .outputOptions([
          "-map",
          "0:v:0",
          "-map",
          "[aout]",
          "-c:v",
          "copy",
          ...(format === "mp4" ? ["-movflags", "+faststart"] : []),
          "-c:a",
          settings.audioCodec ?? "aac",
          "-ar",
          "48000",
        ])
        .output(mixedPath)
    );
    if (encodedPath !== outputAbsolute && fs.existsSync(encodedPath)) {
      fs.unlinkSync(encodedPath);
    }
    finalOutput = mixedPath;
    audioSource = "timeline";
  }

  await onProgress?.({
    progress: 1,
    message: "Export complete",
    currentFrame: totalFrames,
    totalFrames,
  });

  return {
    outputPath: path.relative(projectRoot, finalOutput).replace(/\\/g, "/"),
    meta: {
      width: frameSize.width,
      height: frameSize.height,
      durationSeconds: totalFrames / fps,
      overlayCount: drawtextFilters.length,
      audioSource,
    },
  };
}
