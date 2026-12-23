"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ExportJob } from "@/lib/db/schema";
import { Button, Card, Label, Badge, Select } from "@/components/ui/button";
import { mediaUrl } from "@/lib/media-url";
import { cn } from "@/lib/utils";

type ExportEncoderPanelProps = {
  projectId: string;
  sequenceId?: string | null;
  fps: number;
  renderedCount: number;
  shotCount: number;
  initialJob?: ExportJob | null;
};

type ExportOutputMeta = {
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  overlayCount?: number;
  audioSource?: "shots" | "shots+tracks" | "timeline" | "none";
};

function parseOutputMeta(json: string | null | undefined): ExportOutputMeta | null {
  if (!json?.trim()) return null;
  try {
    return JSON.parse(json) as ExportOutputMeta;
  } catch {
    return null;
  }
}

function audioSourceLabel(source: ExportOutputMeta["audioSource"]): string {
  if (source === "shots+tracks") return "shot audio + score/SFX mix";
  if (source === "shots") return "shot audio";
  return "none";
}

function statusLabel(status: ExportJob["status"]): string {
  switch (status) {
    case "queued":
      return "Waiting in queue";
    case "running":
      return "Encoding";
    case "completed":
      return "Complete";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    default:
      return status;
  }
}

function makePlaceholderJob(
  projectId: string,
  sequenceId?: string | null
): ExportJob {
  return {
    id: "__starting__",
    projectId,
    sequenceId: sequenceId ?? null,
    status: "queued",
    progress: 0,
    progressMessage: "Starting export…",
    outputPath: null,
    outputMetaJson: null,
    settingsJson: "{}",
    errorMessage: null,
    previewFramePath: null,
    currentFrame: 0,
    totalFrames: null,
    createdAt: Date.now(),
    completedAt: null,
  };
}

export function ExportEncoderPanel({
  projectId,
  sequenceId,
  fps,
  renderedCount,
  shotCount,
  initialJob = null,
}: ExportEncoderPanelProps) {
  const [format, setFormat] = useState<"mp4" | "webm">("mp4");
  const [job, setJob] = useState<ExportJob | null>(initialJob);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<"reveal" | "open" | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const exportInFlightRef = useRef(false);

  const isActive = job?.status === "queued" || job?.status === "running";
  const isBusy = starting || isActive;
  const isComplete = job?.status === "completed";
  const progressPct = Math.round(
    Math.min(100, Math.max(0, (job?.progress ?? 0) * 100))
  );

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const pollJob = useCallback(
    (jobId: string) => {
      stopPolling();
      pollRef.current = setInterval(async () => {
        try {
          const res = await fetch(`/api/export/${jobId}`);
          const data = await res.json();
          if (!res.ok || !data.job) return;

          setJob(data.job);

          if (
            data.job.status === "completed" ||
            data.job.status === "failed" ||
            data.job.status === "cancelled"
          ) {
            stopPolling();
            if (data.job.status === "failed") {
              setError(data.job.errorMessage ?? "Export failed");
            }
          }
        } catch {
          /* keep polling */
        }
      }, 750);
    },
    [stopPolling]
  );

  useEffect(() => {
    if (
      initialJob &&
      (initialJob.status === "queued" || initialJob.status === "running")
    ) {
      pollJob(initialJob.id);
    }
    return () => stopPolling();
  }, [initialJob, pollJob, stopPolling]);

  async function handleExport() {
    if (exportInFlightRef.current || isBusy) return;
    exportInFlightRef.current = true;
    setStarting(true);
    setError(null);
    stopPolling();
    // Immediate feedback: do not clear UI into an empty state while the POST runs.
    setJob(makePlaceholderJob(projectId, sequenceId));

    try {
      const res = await fetch("/api/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          sequenceId: sequenceId ?? undefined,
          settings: {
            fps,
            format,
            includeAudio: true,
            sequenceId: sequenceId ?? undefined,
            useTimeline: true,
          },
        }),
      });
      const data = await res.json();

      // Attach to an already-running export instead of opening a duplicate.
      if (res.status === 409 && data.job) {
        const existing = data.job as ExportJob;
        setJob(existing);
        pollJob(existing.id);
        return;
      }

      if (!res.ok) throw new Error(data.error ?? "Export failed");

      const created = data.job as ExportJob | undefined;
      const jobId = data.jobId ?? created?.id;
      if (!jobId) throw new Error("Export job was not created.");

      setJob(
        created ?? {
          ...makePlaceholderJob(projectId, sequenceId),
          id: jobId,
          progressMessage: "Waiting for encoder…",
        }
      );
      pollJob(jobId);
    } catch (err) {
      setJob(null);
      setError(err instanceof Error ? err.message : "Export failed");
    } finally {
      setStarting(false);
      exportInFlightRef.current = false;
    }
  }

  async function handleReveal(action: "reveal" | "open") {
    if (!job?.id || job.id === "__starting__") return;
    setOpening(action);
    setError(null);
    try {
      const res = await fetch(`/api/export/${job.id}/reveal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not open file");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open file");
    } finally {
      setOpening(null);
    }
  }

  const previewSrc =
    job?.previewFramePath &&
    job.previewFramePath.length > 0 &&
    job.id !== "__starting__"
      ? mediaUrl(projectId, job.previewFramePath, {
          version: job.completedAt ?? job.createdAt,
        })
      : null;

  const outputSrc =
    isComplete && job.outputPath
      ? mediaUrl(projectId, job.outputPath, {
          version: job.completedAt ?? job.createdAt,
        })
      : null;

  const buttonLabel = starting
    ? "Starting export…"
    : isActive
      ? job?.status === "queued"
        ? "Waiting in queue…"
        : "Encoding…"
      : isComplete
        ? "Export again"
        : "Export final video";

  const statusText =
    starting || job?.id === "__starting__"
      ? "Starting export…"
      : (job?.progressMessage ?? (job ? statusLabel(job.status) : null));

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
      <Card className="space-y-5 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-medium">Export film</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {renderedCount} / {shotCount} shots rendered · {fps} fps
            </p>
          </div>
          {job ? (
            <Badge
              className={cn(
                job.status === "completed" && "bg-emerald-700 text-white",
                job.status === "failed" && "bg-red-800 text-white",
                (job.status === "running" ||
                  job.status === "queued" ||
                  starting) &&
                  "bg-primary text-primary-foreground"
              )}
            >
              {starting || job.id === "__starting__"
                ? "Starting"
                : statusLabel(job.status)}
            </Badge>
          ) : null}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="export-format">Format</Label>
            <Select
              id="export-format"
              value={format}
              disabled={isBusy}
              onChange={(e) => setFormat(e.target.value as "mp4" | "webm")}
            >
              <option value="mp4">MP4 (H.264)</option>
              <option value="webm">WebM</option>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Audio</Label>
            <Badge>Score + SFX from Edit</Badge>
          </div>
        </div>

        <Button
          onClick={() => void handleExport()}
          disabled={isBusy || shotCount === 0 || renderedCount === 0}
          size="lg"
          aria-busy={isBusy}
        >
          {buttonLabel}
        </Button>

        {isBusy ? (
          <p className="text-sm text-muted-foreground" aria-live="polite">
            Export is running. This button stays locked until it finishes.
          </p>
        ) : null}

        {error ? (
          <p className="text-sm text-red-400" role="alert">
            {error}
          </p>
        ) : null}

        {(isBusy || isComplete || job?.status === "failed") && job ? (
          <div className="space-y-3 rounded-lg border border-neutral-800 bg-neutral-950/70 p-4">
            <div className="flex items-center justify-between gap-3 text-sm">
              <span className="text-muted-foreground" aria-live="polite">
                {statusText}
              </span>
              <span className="tabular-nums text-foreground">{progressPct}%</span>
            </div>

            <div className="h-2.5 overflow-hidden rounded-full bg-neutral-800">
              <div
                className={cn(
                  "h-full transition-all duration-300",
                  job.status === "failed" ? "bg-red-500" : "bg-primary",
                  (starting || job.id === "__starting__") && "animate-pulse"
                )}
                style={{
                  width: `${
                    starting || job.id === "__starting__"
                      ? Math.max(progressPct, 4)
                      : progressPct
                  }%`,
                }}
              />
            </div>

            {job.currentFrame != null &&
            job.totalFrames != null &&
            job.id !== "__starting__" ? (
              <p className="text-xs tabular-nums text-muted-foreground">
                Frame {Math.min(job.currentFrame, job.totalFrames)} of{" "}
                {job.totalFrames}
              </p>
            ) : isBusy ? (
              <p className="text-xs text-muted-foreground">
                {starting || job.id === "__starting__"
                  ? "Queuing the encode job…"
                  : job.status === "queued"
                    ? "Waiting for the background worker to pick this up…"
                    : "Encoding frames and mixing audio…"}
              </p>
            ) : null}

            {isComplete && job.outputPath ? (
              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  disabled={opening !== null}
                  onClick={() => void handleReveal("open")}
                >
                  {opening === "open" ? "Opening…" : "Open file"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={opening !== null}
                  onClick={() => void handleReveal("reveal")}
                >
                  {opening === "reveal" ? "Opening…" : "Show in folder"}
                </Button>
              </div>
            ) : null}

            {isComplete
              ? (() => {
                  const meta = parseOutputMeta(job.outputMetaJson);
                  if (!meta) return null;
                  const parts: string[] = [];
                  if (meta.width && meta.height) {
                    parts.push(`${meta.width}x${meta.height}`);
                  }
                  if (meta.durationSeconds != null) {
                    parts.push(`${meta.durationSeconds.toFixed(1)}s`);
                  }
                  parts.push(
                    meta.overlayCount
                      ? `${meta.overlayCount} overlay${meta.overlayCount === 1 ? "" : "s"} burned in`
                      : "no overlays"
                  );
                  parts.push(`audio: ${audioSourceLabel(meta.audioSource)}`);

                  return (
                    <div className="space-y-1 pt-1">
                      <p className="text-xs text-muted-foreground">
                        {parts.join(" · ")}
                      </p>
                    </div>
                  );
                })()
              : null}

            {isComplete && job.outputPath ? (
              <p className="break-all text-xs text-muted-foreground">
                {job.outputPath}
              </p>
            ) : null}
          </div>
        ) : null}
      </Card>

      <Card className="overflow-hidden p-0">
        <div className="border-b border-neutral-800 px-4 py-3">
          <h3 className="text-sm font-medium">Preview</h3>
          <p className="text-xs text-muted-foreground">
            {isBusy
              ? starting || job?.id === "__starting__"
                ? "Starting export…"
                : "Updating every 10 frames while encoding"
              : isComplete
                ? "Final export"
                : "Frame preview appears during export"}
          </p>
        </div>
        <div className="aspect-video bg-black">
          {outputSrc && isComplete ? (
            <video
              key={outputSrc}
              src={outputSrc}
              controls
              className="h-full w-full object-contain"
            />
          ) : previewSrc ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={previewSrc}
              alt="Export frame preview"
              className="h-full w-full object-contain"
            />
          ) : (
            <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
              {isBusy
                ? starting || job?.id === "__starting__"
                  ? "Starting export…"
                  : "Waiting for the next preview frame…"
                : "Start an export to see progress here."}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
