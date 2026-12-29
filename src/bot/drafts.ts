import prisma from "@/lib/prisma";
import type { DraftData } from "@/lib/calculations";
import type { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";

export type SavedMrDraft = { id: string; savedAt: string; data: DraftData };
export type SavedPurchaseDraft = { id: string; savedAt: string; data: DraftData };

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

function savedPurchaseDraftsFromRow(draft: Awaited<ReturnType<typeof getDraft>>): SavedPurchaseDraft[] {
  if (!draft) return [];
  const data = (draft.data as DraftData) ?? {};
  return Array.isArray(data._savedPurchaseDrafts) ? data._savedPurchaseDrafts : [];
}

export async function getSavedMrDrafts(telegramId: bigint): Promise<SavedMrDraft[]> {
  return savedMrDraftsFromRow(await getDraft(telegramId));
}

export async function getSavedPurchaseDrafts(telegramId: bigint): Promise<SavedPurchaseDraft[]> {
  return savedPurchaseDraftsFromRow(await getDraft(telegramId));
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
  const savedPurchaseDrafts = data._savedPurchaseDrafts ?? savedPurchaseDraftsFromRow(existing);
  const json = toJson({ ...data, _savedMrDrafts: savedMrDrafts, _savedPurchaseDrafts: savedPurchaseDrafts, flowType });
  return prisma.formDraft.upsert({
    where: { telegramId },
    create: { telegramId, step, data: json, userId, flowType },
    update: { step, data: json, userId, flowType },
  });
}

export async function savePurchaseDraftSnapshot(telegramId: bigint) {
  const draft = await getDraft(telegramId);
  if (!draft || draft.flowType !== "purchase") throw new Error("NO_PURCHASE_DRAFT");
  const snapshot = { ...getDraftData(draft) };
  delete snapshot._savedMrDrafts;
  delete snapshot._savedPurchaseDrafts;
  const activeId = snapshot._activePurchaseDraftId;
  delete snapshot._activePurchaseDraftId;
  const savedPurchaseDrafts = savedPurchaseDraftsFromRow(draft);
  const savedDraft: SavedPurchaseDraft = {
    id: activeId ?? randomUUID(),
    savedAt: new Date().toISOString(),
    data: snapshot,
  };
  const existingIndex = savedPurchaseDrafts.findIndex((item) => item.id === savedDraft.id);
  const nextSaved = [...savedPurchaseDrafts];
  if (existingIndex >= 0) nextSaved[existingIndex] = savedDraft;
  else nextSaved.push(savedDraft);

  const savedMrDrafts = savedMrDraftsFromRow(draft);
  await prisma.formDraft.update({
    where: { telegramId },
    data: {
      step: "idle",
      flowType: savedMrDrafts.length ? "mr" : "purchase",
      data: toJson({ _savedMrDrafts: savedMrDrafts, _savedPurchaseDrafts: nextSaved }),
    },
  });
  return savedDraft;
}

export async function resumeSavedPurchaseDraft(telegramId: bigint, draftId: string) {
  const existing = await getDraft(telegramId);
  const savedPurchaseDrafts = savedPurchaseDraftsFromRow(existing);
  const selected = savedPurchaseDrafts.find((item) => item.id === draftId);
  if (!selected) return null;
  const savedMrDrafts = savedMrDraftsFromRow(existing);
  const data = {
    ...selected.data,
    _savedMrDrafts: savedMrDrafts,
    _savedPurchaseDrafts: savedPurchaseDrafts,
    _activePurchaseDraftId: selected.id,
  };
  return prisma.formDraft.upsert({
    where: { telegramId },
    create: { telegramId, flowType: "purchase", step: "purchase_review", data: toJson(data) },
    update: { flowType: "purchase", step: "purchase_review", data: toJson(data) },
  });
}

export async function deleteSavedPurchaseDraft(telegramId: bigint, draftId: string) {
  const existing = await getDraft(telegramId);
  if (!existing) return false;
  const savedPurchaseDrafts = savedPurchaseDraftsFromRow(existing);
  const nextSaved = savedPurchaseDrafts.filter((item) => item.id !== draftId);
  if (nextSaved.length === savedPurchaseDrafts.length) return false;
  const savedMrDrafts = savedMrDraftsFromRow(existing);
  const currentData = getDraftData(existing);
  const isActive = currentData._activePurchaseDraftId === draftId;
  const nextData = isActive || existing.step === "idle"
    ? { _savedMrDrafts: savedMrDrafts, _savedPurchaseDrafts: nextSaved }
    : { ...currentData, _savedMrDrafts: savedMrDrafts, _savedPurchaseDrafts: nextSaved };
  await prisma.formDraft.update({
    where: { telegramId },
    data: {
      ...(isActive ? { step: "idle", flowType: savedMrDrafts.length ? "mr" : "purchase" } : {}),
      data: toJson(nextData),
    },
  });
  return true;
}

export async function saveMrDraftSnapshot(telegramId: bigint) {
  const draft = await getDraft(telegramId);
  if (!draft || draft.flowType !== "mr") throw new Error("NO_MR_DRAFT");
  const data = getDraftData(draft);
  const snapshot = { ...data };
  delete snapshot._savedMrDrafts;
  delete snapshot._savedPurchaseDrafts;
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
  const savedPurchaseDrafts = savedPurchaseDraftsFromRow(draft);
  return prisma.formDraft.update({
    where: { telegramId },
    data: {
      step: "idle",
      flowType: "mr",
      data: toJson({ _savedMrDrafts: nextSaved, _savedPurchaseDrafts: savedPurchaseDrafts }),
    },
  });
}

/** Save an administrator-returned MR in the requester's persistent draft list. */
export async function saveReturnedMrDraft(
  telegramId: bigint,
  userId: string,
  draftId: string,
  data: DraftData,
) {
  const existing = await getDraft(telegramId);
  const savedMrDrafts = savedMrDraftsFromRow(existing);
  const savedPurchaseDrafts = savedPurchaseDraftsFromRow(existing);
  const savedDraft: SavedMrDraft = { id: draftId, savedAt: new Date().toISOString(), data };
  const index = savedMrDrafts.findIndex((item) => item.id === draftId);
  if (index >= 0) savedMrDrafts[index] = savedDraft;
  else savedMrDrafts.push(savedDraft);

  const currentData = existing ? getDraftData(existing) : {};
  const dataToStore = existing && existing.step !== "idle" && existing.step !== "mr_saved"
    ? { ...currentData, _savedMrDrafts: savedMrDrafts, _savedPurchaseDrafts: savedPurchaseDrafts }
    : { _savedMrDrafts: savedMrDrafts, _savedPurchaseDrafts: savedPurchaseDrafts };
  return prisma.formDraft.upsert({
    where: { telegramId },
    create: {
      telegramId,
      userId,
      step: "idle",
      flowType: savedMrDrafts.length ? "mr" : "purchase",
      data: toJson(dataToStore),
    },
    update: {
      ...(existing && existing.step !== "idle" && existing.step !== "mr_saved"
        ? {}
        : { step: "idle", flowType: savedMrDrafts.length ? "mr" : "purchase" }),
      userId,
      data: toJson(dataToStore),
    },
  });
}

export async function resumeSavedMrDraft(telegramId: bigint, draftId: string) {
  const existing = await getDraft(telegramId);
  const savedMrDrafts = savedMrDraftsFromRow(existing);
  const selected = savedMrDrafts.find((item) => item.id === draftId);
  if (!selected) return null;
  const savedPurchaseDrafts = savedPurchaseDraftsFromRow(existing);
  const data = { ...selected.data, _savedMrDrafts: savedMrDrafts, _savedPurchaseDrafts: savedPurchaseDrafts, _activeMrDraftId: selected.id };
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
  const savedPurchaseDrafts = savedPurchaseDraftsFromRow(existing);
  const nextSaved = savedMrDrafts.filter((item) => item.id !== draftId);
  if (nextSaved.length === savedMrDrafts.length) return false;
  const currentData = getDraftData(existing);
  const isLegacySavedRow = existing.step === "mr_saved" && !Array.isArray(currentData._savedMrDrafts);
  const data = isLegacySavedRow
    ? { _savedMrDrafts: nextSaved, _savedPurchaseDrafts: savedPurchaseDrafts }
    : { ...currentData, _savedMrDrafts: nextSaved, _savedPurchaseDrafts: savedPurchaseDrafts };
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

export async function clearDraft(telegramId: bigint, options: { consumeResumedMrDraft?: boolean; consumeResumedPurchaseDraft?: boolean } = {}) {
  const draft = await getDraft(telegramId);
  const currentData: DraftData = draft ? getDraftData(draft) : {};
  let savedMrDrafts = savedMrDraftsFromRow(draft);
  if (options.consumeResumedMrDraft && currentData._activeMrDraftId) {
    savedMrDrafts = savedMrDrafts.filter((item) => item.id !== currentData._activeMrDraftId);
  }
  let savedPurchaseDrafts = savedPurchaseDraftsFromRow(draft);
  if (options.consumeResumedPurchaseDraft && currentData._activePurchaseDraftId) {
    savedPurchaseDrafts = savedPurchaseDrafts.filter((item) => item.id !== currentData._activePurchaseDraftId);
  }
  if (draft && (savedMrDrafts.length > 0 || savedPurchaseDrafts.length > 0)) {
    await prisma.formDraft.update({
      where: { telegramId },
      data: {
        step: "idle",
        flowType: savedMrDrafts.length ? "mr" : "purchase",
        data: toJson({ _savedMrDrafts: savedMrDrafts, _savedPurchaseDrafts: savedPurchaseDrafts }),
      },
    });
    return;
  }
  await prisma.formDraft.deleteMany({ where: { telegramId } });
}

export function getDraftData(draft: { data: unknown } | null): DraftData {
  return (draft?.data as DraftData) ?? {};
}
