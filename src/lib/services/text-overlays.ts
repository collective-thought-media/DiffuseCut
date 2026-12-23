import { and, asc, eq } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { nanoid, nowMs } from "@/lib/utils";
import { resolveSequenceId } from "@/lib/services/sequence-scope";

export type TextOverlayInput = {
  id?: string;
  text: string;
  startFrame: number;
  endFrame: number;
  shotId?: string | null;
};

export function listTextOverlays(
  projectId: string,
  sequenceId?: string | null
) {
  const db = getDb();
  const resolvedSequenceId = resolveSequenceId(projectId, sequenceId);
  return db
    .select()
    .from(schema.textOverlays)
    .where(
      and(
        eq(schema.textOverlays.projectId, projectId),
        eq(schema.textOverlays.sequenceId, resolvedSequenceId)
      )
    )
    .orderBy(asc(schema.textOverlays.sortOrder), asc(schema.textOverlays.createdAt))
    .all();
}

export function saveTextOverlays(
  projectId: string,
  overlays: TextOverlayInput[],
  sequenceId?: string | null
) {
  const db = getDb();
  const ts = nowMs();
  const resolvedSequenceId = resolveSequenceId(projectId, sequenceId);

  db.delete(schema.textOverlays)
    .where(
      and(
        eq(schema.textOverlays.projectId, projectId),
        eq(schema.textOverlays.sequenceId, resolvedSequenceId)
      )
    )
    .run();

  overlays.forEach((overlay, index) => {
    db.insert(schema.textOverlays)
      .values({
        id: overlay.id?.trim() || nanoid(),
        projectId,
        sequenceId: resolvedSequenceId,
        shotId: overlay.shotId ?? null,
        text: overlay.text.trim(),
        startFrame: overlay.startFrame,
        endFrame: overlay.endFrame,
        styleJson: "{}",
        sortOrder: index,
        createdAt: ts,
      })
      .run();
  });

  return listTextOverlays(projectId, resolvedSequenceId);
}
