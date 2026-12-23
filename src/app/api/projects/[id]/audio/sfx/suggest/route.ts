import type { NextRequest } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import {
  jsonOk,
  jsonError,
  handleApiError,
  parseJson,
} from "@/lib/api-helpers";
import { getDb, schema } from "@/lib/db";
import { suggestSfxForShots } from "@/lib/services/shot-sfx-suggest";
import { isSfxGenerationConfigured } from "@/lib/services/sfx-audio-generation";
import { resolveComfyWooshEndpoint } from "@/lib/services/comfy-woosh-generation";
import { resolveSequenceId } from "@/lib/services/sequence-scope";

type RouteParams = { params: Promise<{ id: string }> };

export async function POST(req: NextRequest, { params }: RouteParams) {
  try {
    const { id: projectId } = await params;
    const db = getDb();

    const project = db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId))
      .get();
    if (!project) return jsonError("Project not found", 404);

    let sequenceIdParam: string | undefined;
    try {
      const body = await parseJson<{ sequenceId?: string }>(req);
      sequenceIdParam = body.sequenceId;
    } catch {
      sequenceIdParam = req.nextUrl.searchParams.get("sequenceId") ?? undefined;
    }

    const sequenceId = resolveSequenceId(projectId, sequenceIdParam);
    const shots = db
      .select()
      .from(schema.shots)
      .where(
        and(
          eq(schema.shots.projectId, projectId),
          eq(schema.shots.sequenceId, sequenceId)
        )
      )
      .orderBy(asc(schema.shots.sortOrder))
      .all();

    if (shots.length === 0) {
      return jsonError("Add storyboard shots before suggesting sound effects.", 400);
    }

    const suggestions = await suggestSfxForShots(shots);
    const usedLlm = suggestions.some((row) => row.usedLlm);
    const wooshUrl = await resolveComfyWooshEndpoint();
    const sfxReady = await isSfxGenerationConfigured();

    return jsonOk({
      suggestions,
      usedLlm,
      shotCount: shots.length,
      sfxGenerator: {
        ready: sfxReady,
        provider: wooshUrl ? "woosh_comfy" : "elevenlabs_or_none",
        wooshUrl,
      },
    });
  } catch (err) {
    return handleApiError(err);
  }
}
