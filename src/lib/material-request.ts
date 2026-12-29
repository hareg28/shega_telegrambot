import prisma from "@/lib/prisma";
import {
  type DraftData,
  type MaterialDraftItem,
  generateMrNumber,
} from "@/lib/calculations";
import {
  notifyMrSubmitted,
  notifyMrApproved,
  notifyMrRejected,
  notifyMrReturnedForEdit,
  notifyMrVoided,
} from "@/lib/notifications";
import { logActivity } from "@/lib/activity-log";
import type { RequestStatus } from "@prisma/client";
import { clearDraft, saveReturnedMrDraft } from "@/bot/drafts";
import { deleteMaterialRequestRows } from "@/lib/google-sheets";

export async function submitMaterialRequest(
  userId: string,
  telegramId: bigint,
  data: DraftData
) {
  const items = (data.items ?? []) as MaterialDraftItem[];
  if (items.length === 0) {
    throw new Error("NO_ITEMS");
  }
  if (!data.projectName?.trim()) {
    throw new Error("NO_PROJECT");
  }
  if (!data.requestedBy?.trim()) {
    throw new Error("NO_REQUESTER");
  }

  const mrNumber = await generateMrNumber();
  const now = new Date();

  const project = await prisma.project.findFirst({
    where: { name: { equals: data.projectName.trim(), mode: "insensitive" } },
  });
  if (!project) {
    throw new Error("INVALID_PROJECT");
  }

  const mr = await prisma.materialRequest.create({
    data: {
      mrNumber,
      projectName: data.projectName.trim(),
      projectType: data.projectType?.trim() || null,
      boq: data.boq?.trim() || null,
      projectId: project.id,
      requestedById: userId,
      requesterName: data.requestedBy.trim(),
      prNumber: data.prNumber?.trim() || null,
      requestDate: now,
      status: "PENDING_APPROVAL",
      items: {
        create: items.map((item, index) => {
          const sectionPrefix = item.boqSection ? `[${item.boqSection}] ` : "";
          const fullName = item.itemName.startsWith("[") ? item.itemName : `${sectionPrefix}${item.itemName}`;
          return {
            lineId: `${mrNumber}/${String(index + 1).padStart(3, "0")}`,
            itemName: fullName,
            quantity: item.quantity,
            unit: item.unit,
            sortOrder: index,
          };
        }),
      },
      approvalHistory: {
        create: {
          action: "MR_SUBMITTED",
          performedById: userId,
        },
      },
    },
    include: {
      items: true,
      requestedBy: true,
    },
  });

  await clearDraft(telegramId, { consumeResumedMrDraft: true });

  // Sync to Google Sheets Sheet 1 (Material Requests) and notify simultaneously
  const { upsertMaterialRequestRows } = await import("@/lib/google-sheets");
  await Promise.allSettled([
    upsertMaterialRequestRows(mr as any).catch(console.error),
    notifyMrSubmitted(mr.id).catch(console.error),
    logActivity("MR_SUBMITTED", "MaterialRequest", mr.id, userId, {
      mrNumber,
    }),
  ]);

  return mr;
}

export async function resubmitReturnedMaterialRequest(userId: string, telegramId: bigint, data: DraftData) {
  const mrId = data._editingMrId;
  if (!mrId) throw new Error("INVALID_EDIT");
  const items = (data.items ?? []) as MaterialDraftItem[];
  if (!items.length) throw new Error("NO_ITEMS");
  const mr = await prisma.materialRequest.findUnique({
    where: { id: mrId },
    include: { items: { include: { purchaseItems: { include: { purchase: true } } } } },
  });
  if (!mr || mr.requestedById !== userId || !["RETURNED_FOR_EDIT", "PENDING_APPROVAL"].includes(mr.status)) throw new Error("INVALID_EDIT");
  const editable = mr.items.filter((item) => getItemFulfillment(item).purchasedQty === 0);
  const nextSort = mr.items.reduce((max, item) => Math.max(max, item.sortOrder), -1) + 1;
  const project = await prisma.project.findFirst({ where: { name: { equals: data.projectName?.trim() ?? mr.projectName, mode: "insensitive" } } });
  if (!project) throw new Error("INVALID_PROJECT");

  const updated = await prisma.$transaction(async (tx) => {
    await tx.purchaseRequestItem.updateMany({
      where: { materialRequestItemId: { in: editable.map((item) => item.id) } },
      data: { materialRequestItemId: null },
    });
    await tx.materialRequestItem.deleteMany({ where: { id: { in: editable.map((item) => item.id) } } });
    await tx.materialRequest.update({
      where: { id: mrId },
      data: {
        projectId: project.id,
        projectName: project.name,
        projectType: data.projectType?.trim() || null,
        boq: data.boq?.trim() || null,
        status: "PENDING_APPROVAL",
        items: {
          create: items.map((item, index) => ({
            lineId: `${mr.mrNumber}/${String(nextSort + index + 1).padStart(3, "0")}`,
            itemName: item.itemName.startsWith("[") ? item.itemName : `${item.boqSection ? `[${item.boqSection}] ` : ""}${item.itemName}`,
            quantity: item.quantity,
            unit: item.unit,
            sortOrder: nextSort + index,
          })),
        },
      },
    });
    await tx.approvalHistory.create({ data: { materialRequestId: mrId, action: "MR_SUBMITTED", performedById: userId } });
    return tx.materialRequest.findUniqueOrThrow({ where: { id: mrId }, include: { items: true, requestedBy: true } });
  });
  await clearDraft(telegramId);
  const { upsertMaterialRequestRows } = await import("@/lib/google-sheets");
  await Promise.allSettled([
    upsertMaterialRequestRows(updated as any).catch(console.error),
    notifyMrSubmitted(mrId).catch(console.error),
    logActivity("MR_RESUBMITTED", "MaterialRequest", mrId, userId),
  ]);
  return updated;
}

async function removeMaterialRequest(mrId: string, actorId: string, mrNumber: string) {
  await deleteMaterialRequestRows(mrNumber);
  await prisma.$transaction(async (tx) => {
    await tx.materialRequestItem.deleteMany({ where: { requestId: mrId } });
    await tx.materialRequest.delete({ where: { id: mrId } });
  });
  await logActivity("MR_DELETED", "MaterialRequest", mrId, actorId, { mrNumber });
}

/** A requester may delete their own request before its first approval. */
export async function deleteRequesterMaterialRequest(mrId: string, userId: string) {
  const mr = await prisma.materialRequest.findUnique({
    where: { id: mrId },
    include: { purchaseRequests: { select: { id: true } } },
  });
  if (!mr || mr.requestedById !== userId || !["PENDING_APPROVAL", "REJECTED"].includes(mr.status)) {
    throw new Error("REQUEST_NOT_DELETABLE");
  }
  if (mr.purchaseRequests.length > 0) throw new Error("REQUEST_HAS_PURCHASES");

  await removeMaterialRequest(mr.id, userId, mr.mrNumber);
  return mr;
}

/** Admins may delete an approved MR only before purchasing has begun. */
export async function deleteApprovedMaterialRequest(mrId: string, adminId: string) {
  const mr = await prisma.materialRequest.findUnique({
    where: { id: mrId },
    include: { purchaseRequests: { select: { id: true } } },
  });
  if (!mr || mr.status !== "APPROVED_FOR_PURCHASING") throw new Error("REQUEST_NOT_DELETABLE");
  if (mr.purchaseRequests.length > 0) throw new Error("PURCHASE_ALREADY_STARTED");

  await removeMaterialRequest(mr.id, adminId, mr.mrNumber);
  return mr;
}

export async function approveMaterialRequest(
  mrId: string,
  adminId: string,
  remarks?: string
) {
  const mr = await prisma.materialRequest.findUnique({ where: { id: mrId } });
  if (!mr || (mr.status !== "PENDING_APPROVAL" && mr.status !== "REJECTED")) {
    throw new Error("INVALID_STATUS");
  }

  const updated = await prisma.materialRequest.update({
    where: { id: mrId },
    data: { status: "APPROVED_FOR_PURCHASING" },
    include: { items: true, requestedBy: true },
  });

  await prisma.approvalHistory.create({
    data: {
      materialRequestId: mrId,
      action: "MR_APPROVED",
      performedById: adminId,
    },
  });

  const [{ upsertMaterialRequestRows }, admin] = await Promise.all([
    import("@/lib/google-sheets"),
    prisma.user.findUnique({ where: { id: adminId } }),
  ]);

  await Promise.allSettled([
    notifyMrApproved(mrId).catch(console.error),
    upsertMaterialRequestRows(updated, { approvedByName: admin?.fullName ?? undefined }).catch(console.error),
    logActivity("MR_APPROVED", "MaterialRequest", mrId, adminId),
  ]);

  return updated;
}

export async function reopenMaterialRequest(
  mrId: string,
  adminId: string
) {
  const mr = await prisma.materialRequest.findUnique({ where: { id: mrId } });
  if (!mr) {
    throw new Error("NOT_FOUND");
  }

  const updated = await prisma.materialRequest.update({
    where: { id: mrId },
    data: { status: "PENDING_APPROVAL" },
    include: { items: true, requestedBy: true },
  });

  await prisma.approvalHistory.create({
    data: {
      materialRequestId: mrId,
      action: "MR_SUBMITTED",
      performedById: adminId,
    },
  });

  const { upsertMaterialRequestRows } = await import("@/lib/google-sheets");
  await upsertMaterialRequestRows(updated).catch(console.error);

  await logActivity("MR_REOPENED", "MaterialRequest", mrId, adminId);
  return updated;
}

export async function returnMaterialRequestForEdit(mrId: string, adminId: string) {
  const mr = await prisma.materialRequest.findUnique({
    where: { id: mrId },
    include: {
      requestedBy: true,
      items: { orderBy: { sortOrder: "asc" }, include: { purchaseItems: { include: { purchase: true } } } },
    },
  });
  if (!mr || mr.status !== "APPROVED_FOR_PURCHASING") throw new Error("INVALID_STATUS");
  if (!mr.items.some((item) => getItemFulfillment(item).remainingQty > 0)) throw new Error("NO_REMAINING_ITEMS");
  const updated = await prisma.materialRequest.update({ where: { id: mrId }, data: { status: "RETURNED_FOR_EDIT" }, include: { items: true, requestedBy: true } });
  const editableItems = mr.items
    .filter((item) => getItemFulfillment(item).purchasedQty === 0)
    .map((item) => {
      const match = item.itemName.match(/^\[([^\]]+)\]\s*(.*)$/);
      return {
        itemName: match ? match[2].trim() : item.itemName,
        quantity: Number(item.quantity),
        unit: item.unit,
        boqSection: match?.[1] ?? undefined,
      };
    });
  await saveReturnedMrDraft(mr.requestedBy.telegramId, mr.requestedById, `returned-${mr.id}`, {
    flowType: "mr",
    _editingMrId: mr.id,
    mrNumber: mr.mrNumber,
    projectId: mr.projectId,
    projectName: mr.projectName,
    projectType: mr.projectType ?? undefined,
    boq: mr.boq ?? undefined,
    requestDate: mr.requestDate.toISOString(),
    requestedBy: mr.requesterName ?? mr.requestedBy.fullName,
    items: editableItems,
  });
  await logActivity("MR_RETURNED_FOR_EDIT", "MaterialRequest", mrId, adminId);
  await notifyMrReturnedForEdit(mrId).catch(console.error);
  const { upsertMaterialRequestRows } = await import("@/lib/google-sheets");
  await upsertMaterialRequestRows(updated).catch(console.error);
  return updated;
}

export async function voidMaterialRequest(mrId: string, adminId: string) {
  const mr = await prisma.materialRequest.findUnique({
    where: { id: mrId },
    include: { items: { include: { purchaseItems: { include: { purchase: true } } } } },
  });
  if (!mr || mr.status !== "APPROVED_FOR_PURCHASING") throw new Error("INVALID_STATUS");
  const hasPurchases = mr.items.some((item) => getItemFulfillment(item).purchasedQty > 0);
  if (hasPurchases) throw new Error("HAS_PURCHASES");
  const updated = await prisma.materialRequest.update({ where: { id: mrId }, data: { status: "VOIDED" }, include: { items: true, requestedBy: true } });
  await logActivity("MR_VOIDED", "MaterialRequest", mrId, adminId);
  await notifyMrVoided(mrId).catch(console.error);
  const { upsertMaterialRequestRows } = await import("@/lib/google-sheets");
  await upsertMaterialRequestRows(updated).catch(console.error);
  return updated;
}

export async function rejectMaterialRequest(
  mrId: string,
  adminId: string,
  remarks?: string
) {
  const mr = await prisma.materialRequest.findUnique({ where: { id: mrId } });
  if (!mr || mr.status !== "PENDING_APPROVAL") {
    throw new Error("INVALID_STATUS");
  }

  const updated = await prisma.materialRequest.update({
    where: { id: mrId },
    data: { status: "REJECTED" },
    include: { items: true, requestedBy: true },
  });

  await prisma.approvalHistory.create({
    data: {
      materialRequestId: mrId,
      action: "MR_REJECTED",
      performedById: adminId,
    },
  });

  const { upsertMaterialRequestRows } = await import("@/lib/google-sheets");
  await Promise.allSettled([
    notifyMrRejected(mrId, remarks).catch(console.error),
    upsertMaterialRequestRows(updated, { rejectionReason: remarks ?? "" }).catch(console.error),
    logActivity("MR_REJECTED", "MaterialRequest", mrId, adminId, { remarks }),
  ]);

  return updated;
}

export interface SearchFilters {
  status?: RequestStatus | RequestStatus[];
  projectName?: string;
  supplierName?: string;
  requesterId?: string;
  purchaserId?: string;
  dateFrom?: Date;
  dateTo?: Date;
  search?: string;
}

export async function searchMaterialRequests(
  filters: SearchFilters,
  page = 1,
  pageSize = 5
) {
  const where: Record<string, unknown> = {};

  if (filters.status) {
    if (Array.isArray(filters.status)) {
      where.status = { in: filters.status };
    } else {
      where.status = filters.status;
    }
  }
  if (filters.projectName) {
    where.projectName = { contains: filters.projectName, mode: "insensitive" };
  }
  if (filters.requesterId) where.requestedById = filters.requesterId;
  if (filters.dateFrom || filters.dateTo) {
    where.requestDate = {
      ...(filters.dateFrom ? { gte: filters.dateFrom } : {}),
      ...(filters.dateTo ? { lte: filters.dateTo } : {}),
    };
  }
  if (filters.search) {
    where.OR = [
      { mrNumber: { contains: filters.search, mode: "insensitive" } },
      { projectName: { contains: filters.search, mode: "insensitive" } },
      {
        items: {
          some: { itemName: { contains: filters.search, mode: "insensitive" } },
        },
      },
      {
        purchaseRequests: {
          some: {
            OR: [
              { prNumber: { contains: filters.search, mode: "insensitive" } },
              { supplierName: { contains: filters.search, mode: "insensitive" } },
            ],
          },
        },
      },
    ];
  }
  if (filters.supplierName) {
    where.purchaseRequests = {
      some: {
        supplierName: { contains: filters.supplierName, mode: "insensitive" },
      },
    };
  }
  if (filters.purchaserId) {
    where.purchaseRequests = {
      some: {
        purchaserId: filters.purchaserId,
      },
    };
  }

  const [results, total] = await prisma.$transaction([
    prisma.materialRequest.findMany({
      where,
      include: {
        requestedBy: true,
        items: true,
        purchaseRequests: {
          include: { items: true, purchaser: true, approvedBy: true },
        },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.materialRequest.count({ where }),
  ]);

  return {
    results,
    total,
    totalPages: Math.ceil(total / pageSize),
    page,
    pageSize,
  };
}

export async function getMaterialRequestById(id: string) {
  return prisma.materialRequest.findUnique({
    where: { id },
    include: {
      requestedBy: true,
      items: {
        orderBy: { sortOrder: "asc" },
        include: {
          purchaseItems: {
            include: {
              purchase: true,
              materialRequestItem: true,
            }
          }
        }
      },
      purchaseRequests: {
        include: {
          items: { orderBy: { sortOrder: "asc" } },
          purchaser: true,
          approvedBy: true,
        },
        orderBy: { createdAt: "desc" },
      },
      approvalHistory: {
        include: { performedBy: true },
        orderBy: { createdAt: "desc" },
      },
    },
  });
}

export async function getMaterialRequestByMrNumber(mrNumber: string) {
  let searchNumber = mrNumber.trim().toUpperCase();
  if (/^\d+$/.test(searchNumber)) {
    searchNumber = `MR-${searchNumber.padStart(6, "0")}`;
  } else if (/^MR-\d+$/i.test(searchNumber)) {
    const numPart = searchNumber.replace(/^MR-/i, "");
    searchNumber = `MR-${numPart.padStart(6, "0")}`;
  }

  return prisma.materialRequest.findUnique({
    where: { mrNumber: searchNumber },
    include: {
      requestedBy: true,
      items: {
        orderBy: { sortOrder: "asc" },
        include: {
          purchaseItems: {
            include: {
              purchase: true,
              materialRequestItem: true,
            }
          }
        }
      },
      purchaseRequests: {
        include: {
          items: { orderBy: { sortOrder: "asc" } },
          purchaser: true,
          approvedBy: true,
        },
        orderBy: { createdAt: "desc" },
      },
      approvalHistory: {
        include: { performedBy: true },
        orderBy: { createdAt: "desc" },
      },
    },
  });
}

export async function getUserMaterialRequests(
  userId: string, 
  limit = 20,
  options?: { 
    status?: string | string[], 
    dateFrom?: Date, 
    dateTo?: Date 
  }
) {
  const where: any = { requestedById: userId };
  
  if (options?.status) {
    if (Array.isArray(options.status)) {
      where.status = { in: options.status };
    } else {
      where.status = options.status;
    }
  }
  
  if (options?.dateFrom || options?.dateTo) {
    where.requestDate = {};
    if (options.dateFrom) where.requestDate.gte = options.dateFrom;
    if (options.dateTo) where.requestDate.lte = options.dateTo;
  }
  
  return prisma.materialRequest.findMany({
    where,
    include: {
      requestedBy: true,
      items: true,
      purchaseRequests: { include: { purchaser: true } },
    },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
}

export function getItemFulfillment(item: any) {
  const requestedQty = Number(item.quantity ?? 0);
  const purchasedQty = (item.purchaseItems ?? [])
    .filter((pi: any) => pi.purchase?.status !== "REJECTED")
    .reduce((sum: number, pi: any) => sum + Number(pi.quantity ?? 0), 0);
  
  const remainingQty = Math.max(0, requestedQty - purchasedQty);
  let statusBadge = "🔴 Pending";
  if (purchasedQty >= requestedQty && requestedQty > 0) {
    statusBadge = "🟢 Purchased";
  } else if (purchasedQty > 0) {
    statusBadge = `🟡 Partial (${purchasedQty}/${requestedQty} ${item.unit})`;
  }

  return {
    requestedQty,
    purchasedQty,
    remainingQty,
    statusBadge,
    isFullyPurchased: purchasedQty >= requestedQty,
  };
}

export function hasRemainingItems(mr: any): boolean {
  for (const item of mr.items) {
    const fulfillment = getItemFulfillment(item);
    if (fulfillment.remainingQty > 0) {
      return true;
    }
  }
  return false;
}

export async function getApprovedMaterialRequests(
  limit = 20,
  options?: { status?: string | string[]; dateFrom?: Date; dateTo?: Date; onlyRemaining?: boolean; onlyNotStarted?: boolean }
) {
  const where: any = {};
  if (options?.status) {
    where.status = Array.isArray(options.status) ? { in: options.status } : options.status;
  } else {
    where.status = { in: ["APPROVED_FOR_PURCHASING", "WAITING_FINAL_APPROVAL"] };
  }
  
  if (options?.dateFrom) {
    where.updatedAt = where.updatedAt || {};
    where.updatedAt.gte = options.dateFrom;
  }
  
  if (options?.dateTo) {
    where.updatedAt = where.updatedAt || {};
    where.updatedAt.lt = options.dateTo;
  }
  if (options?.onlyNotStarted) {
    where.purchaseRequests = { none: {} };
  }
  
  const allApproved = await prisma.materialRequest.findMany({
    where,
    include: {
      requestedBy: true,
      purchaseRequests: true,
      items: {
        orderBy: { sortOrder: "asc" },
        include: {
          purchaseItems: {
            include: {
              purchase: true,
              materialRequestItem: true,
            }
          }
        }
      },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
  
  if (options?.onlyRemaining) {
    return allApproved.filter(mr => hasRemainingItems(mr));
  }

  return allApproved;
}

export async function getPurchaserHistory(purchaserId: string, limit = 20) {
  return prisma.materialRequest.findMany({
    where: {
      purchaseRequests: { some: { purchaserId } },
    },
    include: {
      requestedBy: true,
      items: true,
      purchaseRequests: { include: { items: true } },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
}

export async function getReportData(
  type: "daily" | "weekly" | "monthly" | "project" | "supplier" | "requester",
  filter?: string,
  status?: RequestStatus,
  page = 1,
  pageSize = 100
) {
  const now = new Date();
  let dateFrom: Date | undefined;

  switch (type) {
    case "daily":
      dateFrom = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      break;
    case "weekly":
      dateFrom = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      break;
    case "monthly":
      dateFrom = new Date(now.getFullYear(), now.getMonth(), 1);
      break;
  }

  const filters: SearchFilters = { 
    dateFrom 
  };
  
  if (status) {
    filters.status = status;
  }

  if (type === "project" && filter) filters.projectName = filter;
  if (type === "requester" && filter) {
    // Search for user by name or username
    const users = await prisma.user.findMany({
      where: {
        OR: [
          { fullName: { contains: filter, mode: "insensitive" } },
          { telegramUsername: { contains: filter, mode: "insensitive" } }
        ]
      }
    });
    if (users.length > 0) {
      filters.requesterId = users[0].id;
    }
  }
  if (type === "supplier" && filter) filters.supplierName = filter;

  const searchResult = await searchMaterialRequests(filters, page, pageSize);
  return searchResult.results;
}
