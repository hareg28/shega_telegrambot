import prisma from "@/lib/prisma";
import type { DraftData } from "@/lib/calculations";
import type { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";

export type SavedMrDraft = { id: string; savedAt: string; data: DraftData };

function toJson(data: DraftData): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(data)) as Prisma.InputJsonValue;
}

export async function getDraft(telegramId: bigint) {
  return prisma.formDraft.findUnique({
    where: { telegramId },
  });
}

function savedMrDraftsFromRow(draft: Awaited<ReturnType<typeof getDraft>>): SavedMrDraft[] {
  if (!draft) return [];
  const data = (draft.data as DraftData) ?? {};
  if (Array.isArray(data._savedMrDrafts)) return data._savedMrDrafts;
  if (draft.flowType === "mr" && draft.step === "mr_saved") {
    const snapshot = { ...data };
    delete snapshot._savedMrDrafts;
    return [{ id: `legacy-${draft.id}`, savedAt: draft.updatedAt.toISOString(), data: snapshot }];
  }
  return [];
}

export async function getSavedMrDrafts(telegramId: bigint): Promise<SavedMrDraft[]> {
  return savedMrDraftsFromRow(await getDraft(telegramId));
}

export async function upsertDraft(
  telegramId: bigint,
  step: string,
  data: DraftData,
  userId?: string,
  flowType: "mr" | "purchase" | "supplier" | "finance" = "mr"
) {
  const existing = await getDraft(telegramId);
  const savedMrDrafts = data._savedMrDrafts ?? savedMrDraftsFromRow(existing);
  const json = toJson({ ...data, _savedMrDrafts: savedMrDrafts, flowType });
  return prisma.formDraft.upsert({
    where: { telegramId },
    create: { telegramId, step, data: json, userId, flowType },
    update: { step, data: json, userId, flowType },
  });
}

export async function saveMrDraftSnapshot(telegramId: bigint) {
  const draft = await getDraft(telegramId);
  if (!draft || draft.flowType !== "mr") throw new Error("NO_MR_DRAFT");
  const data = getDraftData(draft);
  const snapshot = { ...data };
  delete snapshot._savedMrDrafts;
  const activeId = snapshot._activeMrDraftId;
  delete snapshot._activeMrDraftId;
  const savedMrDrafts = savedMrDraftsFromRow(draft);
  const savedDraft: SavedMrDraft = {
    id: activeId ?? randomUUID(),
    savedAt: new Date().toISOString(),
    data: snapshot,
  };
  const existingIndex = savedMrDrafts.findIndex((item) => item.id === savedDraft.id);
  const nextSaved = [...savedMrDrafts];
  if (existingIndex >= 0) nextSaved[existingIndex] = savedDraft;
  else nextSaved.push(savedDraft);
  return prisma.formDraft.update({
    where: { telegramId },
    data: {
      step: "idle",
      flowType: "mr",
      data: toJson({ _savedMrDrafts: nextSaved }),
    },
  });
}

export async function resumeSavedMrDraft(telegramId: bigint, draftId: string) {
  const existing = await getDraft(telegramId);
  const savedMrDrafts = savedMrDraftsFromRow(existing);
  const selected = savedMrDrafts.find((item) => item.id === draftId);
  if (!selected) return null;
  const data = { ...selected.data, _savedMrDrafts: savedMrDrafts, _activeMrDraftId: selected.id };
  return prisma.formDraft.upsert({
    where: { telegramId },
    create: { telegramId, flowType: "mr", step: "review", data: toJson(data) },
    update: { flowType: "mr", step: "review", data: toJson(data) },
  });
}

export async function deleteSavedMrDraft(telegramId: bigint, draftId: string) {
  const existing = await getDraft(telegramId);
  if (!existing) return false;
  const savedMrDrafts = savedMrDraftsFromRow(existing);
  const nextSaved = savedMrDrafts.filter((item) => item.id !== draftId);
  if (nextSaved.length === savedMrDrafts.length) return false;
  const currentData = getDraftData(existing);
  const isLegacySavedRow = existing.step === "mr_saved" && !Array.isArray(currentData._savedMrDrafts);
  const data = isLegacySavedRow ? { _savedMrDrafts: nextSaved } : { ...currentData, _savedMrDrafts: nextSaved };
  await prisma.formDraft.update({
    where: { telegramId },
    data: {
      ...(isLegacySavedRow ? { step: "idle", flowType: "mr" } : {}),
      data: toJson(data),
    },
  });
  return true;
}

export async function updateDraftData(
  telegramId: bigint,
  partial: Partial<DraftData>
) {
  const draft = await getDraft(telegramId);
  const current = (draft?.data as DraftData) ?? {};
  const merged = { ...current, ...partial };
  
  if (draft) {
    return prisma.formDraft.update({
      where: { telegramId },
      data: { data: toJson(merged) }
    });
  }
  return upsertDraft(telegramId, "idle", merged);
}

export async function setDraftStep(telegramId: bigint, step: string) {
  const draft = await getDraft(telegramId);
  
  if (draft) {
    return prisma.formDraft.update({
      where: { telegramId },
      data: { step }
    });
  }
  return upsertDraft(telegramId, step, {});
}

export async function clearOldDrafts(olderThanDays: number = 7) {
  const cutoffDate = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
  return prisma.formDraft.deleteMany({
    where: { updatedAt: { lt: cutoffDate } }
  });
}

export async function clearDraft(telegramId: bigint, options: { consumeResumedMrDraft?: boolean } = {}) {
  const draft = await getDraft(telegramId);
  const currentData: DraftData = draft ? getDraftData(draft) : {};
  let savedMrDrafts = savedMrDraftsFromRow(draft);
  if (options.consumeResumedMrDraft && currentData._activeMrDraftId) {
    savedMrDrafts = savedMrDrafts.filter((item) => item.id !== currentData._activeMrDraftId);
  }
  if (draft && savedMrDrafts.length > 0) {
    await prisma.formDraft.update({
      where: { telegramId },
      data: { step: "idle", flowType: "mr", data: toJson({ _savedMrDrafts: savedMrDrafts }) },
    });
    return;
  }
  await prisma.formDraft.deleteMany({ where: { telegramId } });
}

export function getDraftData(draft: { data: unknown } | null): DraftData {
  return (draft?.data as DraftData) ?? {};
}
