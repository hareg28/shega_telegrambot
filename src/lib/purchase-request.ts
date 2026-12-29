import prisma from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import {
  type DraftData,
  type PurchaseDraftItem,
  calculateTotals,
  generatePrNumber,
  roundMoney,
  WITHHOLDING_RATE,
} from "@/lib/calculations";
import {
  notifyPurchaseSubmitted,
  notifyPurchaseApproved,
  notifyPurchaseRejected,
  notifyPaymentCompleted,
  syncEntityToGroup,
} from "@/lib/notifications";
import {
  upsertPurchaseRequestRows,
  appendPriceHistoryRows,
  appendSupplierRow,
  deletePurchaseRequestRows,
} from "@/lib/google-sheets";
import { logActivity } from "@/lib/activity-log";
import { clearDraft } from "@/bot/drafts";

// ──────────────────────────────────────────────────────────────────────────────
// Save as Draft
// ──────────────────────────────────────────────────────────────────────────────

export async function savePurchaseRequestDraft(
  purchaserId: string,
  telegramId: bigint,
  data: DraftData
) {
  const items = (data.items ?? []) as PurchaseDraftItem[];
  const activeItems = items.filter((item) => !item.waitingList && item.quantity > 0 && item.unitPrice > 0);
  if (activeItems.length === 0) throw new Error("NO_ITEMS");
  if (!data.materialRequestId) throw new Error("NO_MR");
  if (!data.supplierName?.trim()) throw new Error("NO_SUPPLIER");

  const mr = await prisma.materialRequest.findUnique({
    where: { id: data.materialRequestId },
  });
  if (!mr) throw new Error("INVALID_MR_STATUS");

  const totals = calculateTotals(activeItems);
  const existingDraft = data._prId
    ? await prisma.purchaseRequest.findFirst({
        where: { id: data._prId, purchaserId, status: "DRAFT" },
        select: { id: true, prNumber: true },
      })
    : null;
  if (data._prId && !existingDraft) throw new Error("DRAFT_NOT_FOUND");
  const prNumber = existingDraft?.prNumber ?? await generatePrNumber();

  let supplier = await prisma.supplier.findFirst({
    where: { name: { equals: data.supplierName.trim(), mode: "insensitive" } },
  });
  if (!supplier && data.supplierId) {
    supplier = await prisma.supplier.findUnique({ where: { id: data.supplierId } });
  }
  if (!supplier) {
    supplier = await prisma.supplier.create({
      data: {
        name: data.supplierName.trim(),
        phone: data.supplierPhone,
      },
    });
    appendSupplierRow(supplier).catch(console.error);
  }

  const pr = await prisma.$transaction(async (tx) => {
    const purchaseData = {
      materialRequestId: mr.id,
      purchaserId,
      supplierId: supplier?.id,
      supplierName: data.supplierName!.trim(),
      supplierCompanyName: data.supplierCompanyName,
      supplierPhone: data.supplierPhone,
      supplierBankName: data.supplierBankName,
      accountNumber: data.accountNumber,
      subtotal: totals.subtotal,
      vatAmount: totals.vatAmount,
      grandTotal: totals.grandTotal,
      vatStatus: totals.computedVatStatus,
      status: "DRAFT" as const,
      requestedPaymentMethod: data.requestedPaymentMethod ?? null,
      items: {
        create: activeItems.map((item) => ({
          itemName: item.itemName,
          quantity: item.quantity,
          unit: item.unit,
          unitPrice: item.unitPrice,
          priceType: item.priceType,
          discountPct: item.discountPct,
          discountAmount: item.discountAmount,
          vatPct: item.vatPct,
          vatAmount: item.vatAmount,
          amount: item.amount,
          materialRequestItemId: item.materialItemId,
          lineId: item.lineId,
        })),
      },
    };

    if (existingDraft) {
      await tx.purchaseRequestItem.deleteMany({ where: { purchaseId: existingDraft.id } });
      return tx.purchaseRequest.update({
        where: { id: existingDraft.id },
        data: purchaseData,
        include: { items: true, purchaser: true },
      });
    }
    return tx.purchaseRequest.create({
      data: { prNumber, ...purchaseData },
      include: { items: true, purchaser: true },
    });
  });

  await clearDraft(telegramId);
  return pr;
}

// ──────────────────────────────────────────────────────────────────────────────
// Get draft PRs for a purchaser
// ──────────────────────────────────────────────────────────────────────────────

export async function getDraftPurchaseRequests(purchaserId: string) {
  return prisma.purchaseRequest.findMany({
    where: { purchaserId, status: "DRAFT" },
    include: {
      items: true,
      materialRequest: { select: { mrNumber: true, projectName: true } },
    },
    orderBy: { updatedAt: "desc" },
  });
}

export async function getPurchaseRequestsByPurchaser(
  userId: string,
  limit = 20,
  options?: { status?: string | string[]; dateFrom?: Date; dateTo?: Date }
) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  const isAdmin = user?.role === "ADMINISTRATOR";
  
  const where: any = {};
  
  if (!isAdmin) {
    where.purchaserId = userId;
  }
  
  if (options?.status) {
    if (Array.isArray(options.status)) {
      where.status = { in: options.status };
    } else {
      where.status = options.status;
    }
  }
  
  if (options?.dateFrom) {
    where.createdAt = where.createdAt || {};
    where.createdAt.gte = options.dateFrom;
  }
  
  if (options?.dateTo) {
    where.createdAt = where.createdAt || {};
    where.createdAt.lt = options.dateTo;
  }
  
  return prisma.purchaseRequest.findMany({
    where,
    include: {
      items: true,
      materialRequest: { include: { requestedBy: true } },
    },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
}

/** Move an unapproved submitted PR back to draft editing for its purchaser. */
export async function preparePendingPurchaseRequestForEdit(prId: string, purchaserId: string) {
  const pr = await prisma.purchaseRequest.findUnique({ where: { id: prId } });
  if (!pr || pr.purchaserId !== purchaserId || !["PENDING_APPROVAL", "REJECTED"].includes(pr.status) || pr.paymentStatus !== "UNPAID") {
    throw new Error("PR_NOT_EDITABLE");
  }
  await deletePurchaseRequestRows(pr.prNumber);
  const result = await prisma.purchaseRequest.updateMany({
    where: { id: prId, purchaserId, status: { in: ["PENDING_APPROVAL", "REJECTED"] }, paymentStatus: "UNPAID" },
    data: { status: "DRAFT" },
  });
  if (result.count !== 1) throw new Error("PR_NOT_EDITABLE");
  return pr;
}

async function permanentlyDeletePurchaseRequest(pr: { id: string; prNumber: string; materialRequestId: string }, actorId: string) {
  await deletePurchaseRequestRows(pr.prNumber);
  await prisma.$transaction(async (tx) => {
    const otherRequests = await tx.purchaseRequest.count({
      where: { materialRequestId: pr.materialRequestId, id: { not: pr.id } },
    });
    await tx.purchaseRequestItem.deleteMany({ where: { purchaseId: pr.id } });
    await tx.purchaseRequest.delete({ where: { id: pr.id } });
    if (otherRequests === 0) {
      await tx.materialRequest.updateMany({
        where: { id: pr.materialRequestId, status: "WAITING_FINAL_APPROVAL" },
        data: { status: "APPROVED_FOR_PURCHASING" },
      });
    }
  });
  await logActivity("PURCHASE_DELETED", "PurchaseRequest", pr.id, actorId, { prNumber: pr.prNumber });
}

/** The purchaser can delete their PR only while it is awaiting approval. */
export async function deletePendingPurchaseRequest(prId: string, purchaserId: string) {
  const pr = await prisma.purchaseRequest.findUnique({ where: { id: prId } });
  if (!pr || pr.purchaserId !== purchaserId || !["PENDING_APPROVAL", "REJECTED"].includes(pr.status) || pr.paymentStatus !== "UNPAID") {
    throw new Error("PR_NOT_DELETABLE");
  }
  await permanentlyDeletePurchaseRequest(pr, purchaserId);
  return pr;
}

/** Admins may return an approved PR to its purchaser before purchasing or payment begins. */
export async function returnApprovedPurchaseRequestForEdit(prId: string, adminId: string) {
  const pr = await prisma.purchaseRequest.findUnique({ where: { id: prId } });
  if (!pr || pr.status !== "APPROVED" || pr.paymentStatus !== "UNPAID" || pr.purchasedDate) {
    throw new Error("PR_NOT_RETURNABLE");
  }
  await deletePurchaseRequestRows(pr.prNumber);
  const result = await prisma.purchaseRequest.updateMany({
    where: { id: prId, status: "APPROVED", paymentStatus: "UNPAID", purchasedDate: null },
    data: { status: "DRAFT" },
  });
  if (result.count !== 1) throw new Error("PR_NOT_RETURNABLE");
  await logActivity("PURCHASE_RETURNED_FOR_EDIT", "PurchaseRequest", prId, adminId, { prNumber: pr.prNumber });
  const { notifyPurchaseReturnedForEdit } = await import("@/lib/notifications");
  await notifyPurchaseReturnedForEdit(prId).catch(console.error);
  return pr;
}

/** Admins may delete an approved PR only while it remains unpaid and unpurchased. */
export async function deleteApprovedPurchaseRequest(prId: string, adminId: string) {
  const pr = await prisma.purchaseRequest.findUnique({ where: { id: prId } });
  if (!pr || pr.status !== "APPROVED" || pr.paymentStatus !== "UNPAID" || pr.purchasedDate) {
    throw new Error("PR_NOT_DELETABLE");
  }
  await permanentlyDeletePurchaseRequest(pr, adminId);
  return pr;
}

/** Delete an existing PR draft and restore MR purchasing state if it was the last PR. */
export async function deletePurchaseRequestDraft(prId: string, purchaserId: string) {
  const pr = await prisma.purchaseRequest.findUnique({ where: { id: prId } });
  if (!pr || pr.purchaserId !== purchaserId || pr.status !== "DRAFT") throw new Error("PR_DRAFT_NOT_FOUND");
  await permanentlyDeletePurchaseRequest(pr, purchaserId);
  return pr;
}

// ──────────────────────────────────────────────────────────────────────────────
// Submit Purchase Request
// ──────────────────────────────────────────────────────────────────────────────

export async function submitPurchaseRequest(
  purchaserId: string,
  telegramId: bigint,
  data: DraftData
) {
  const items = (data.items ?? []) as PurchaseDraftItem[];
  const activeItems = items.filter((item) => !item.waitingList && item.quantity > 0 && item.unitPrice > 0);
  if (activeItems.length === 0) throw new Error("NO_ITEMS");
  if (!data.materialRequestId) throw new Error("NO_MR");
  if (!data.supplierName?.trim()) throw new Error("NO_SUPPLIER");

  const mr = await prisma.materialRequest.findUnique({
    where: { id: data.materialRequestId },
    include: { items: true },
  });

  if (!mr || (mr.status !== "APPROVED_FOR_PURCHASING" && mr.status !== "WAITING_FINAL_APPROVAL")) {
    throw new Error("INVALID_MR_STATUS");
  }

  const totals = calculateTotals(activeItems);
  const existingDraft = data._prId
    ? await prisma.purchaseRequest.findFirst({
        where: { id: data._prId, purchaserId, status: "DRAFT" },
        select: { id: true, prNumber: true },
      })
    : null;
  if (data._prId && !existingDraft) throw new Error("DRAFT_NOT_FOUND");
  const prNumber = existingDraft?.prNumber ?? await generatePrNumber();

  let supplier = await prisma.supplier.findFirst({
    where: { name: { equals: data.supplierName.trim(), mode: "insensitive" } },
  });
  if (!supplier && data.supplierId) {
    supplier = await prisma.supplier.findUnique({ where: { id: data.supplierId } });
  }
  if (!supplier) {
    supplier = await prisma.supplier.create({
      data: {
        name: data.supplierName.trim(),
        phone: data.supplierPhone,
      },
    });
    appendSupplierRow(supplier).catch(console.error);
  }

  const purchase = await prisma.$transaction(async (tx) => {
    const purchaseData = {
      materialRequestId: mr.id,
      purchaserId,
      supplierId: supplier!.id,
      supplierName: data.supplierName!.trim(),
      supplierCompanyName: data.supplierCompanyName,
      supplierPhone: data.supplierPhone,
      supplierBankName: data.supplierBankName,
      accountNumber: data.accountNumber,
      subtotal: totals.subtotal,
      vatAmount: totals.vatAmount,
      grandTotal: totals.grandTotal,
      vatStatus: totals.computedVatStatus,
      status: "PENDING_APPROVAL" as const,
      approvedById: null,
      approvalDate: null,
      rejectionReason: null,
      purchasedDate: null,
      paymentStatus: "UNPAID" as const,
      paymentMethod: null,
      requestedPaymentMethod: data.requestedPaymentMethod ?? null,
      paidAt: null,
      paidById: null,
      paymentReference: null,
      items: {
        create: activeItems.map((item) => ({
          itemName: item.itemName,
          quantity: item.quantity,
          unit: item.unit,
          unitPrice: item.unitPrice,
          priceType: item.priceType,
          discountPct: item.discountPct,
          discountAmount: item.discountAmount,
          vatPct: item.vatPct,
          vatAmount: item.vatAmount,
          amount: item.amount,
          materialRequestItemId: item.materialItemId,
          lineId: item.lineId,
        })),
      },
    };

    let pr;
    if (existingDraft) {
      await tx.purchaseRequestItem.deleteMany({ where: { purchaseId: existingDraft.id } });
      pr = await tx.purchaseRequest.update({
        where: { id: existingDraft.id },
        data: purchaseData,
        include: { items: true, purchaser: true },
      });
    } else {
      pr = await tx.purchaseRequest.create({
        data: { prNumber, ...purchaseData },
        include: { items: true, purchaser: true },
      });
    }

    await tx.materialRequest.update({
      where: { id: mr.id },
      data: { status: "WAITING_FINAL_APPROVAL" },
    });

    await tx.approvalHistory.create({
      data: {
        materialRequestId: mr.id,
        purchaseRequestId: pr.id,
        action: "PURCHASE_SUBMITTED",
        performedById: purchaserId,
      },
    });

    return pr;
  }, { timeout: 20000 });

  await clearDraft(telegramId, { consumeResumedPurchaseDraft: true });

  const full = await getPurchaseRequestById(purchase.id);
  await Promise.allSettled([
    notifyPurchaseSubmitted(mr.id, purchase.id).catch(console.error),
    full ? upsertPurchaseRequestRows(full as any).catch(console.error) : Promise.resolve(),
    logActivity("PURCHASE_SUBMITTED", "PurchaseRequest", purchase.id, purchaserId),
  ]);

  return purchase;
}

// ──────────────────────────────────────────────────────────────────────────────
// Approve Purchase Request
// ──────────────────────────────────────────────────────────────────────────────

export async function approvePurchaseRequest(
  prId: string,
  adminId: string,
  remarks?: string
) {
  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: {
      items: true,
      purchaser: true,
      materialRequest: {
        include: {
          requestedBy: true,
          items: {
            include: {
              purchaseItems: {
                include: {
                  purchase: true,
                  materialRequestItem: true,
                },
              },
            },
          },
        },
      },
    },
  });

  if (!pr || (pr.status !== "PENDING_APPROVAL" && pr.status !== "REJECTED")) {
    throw new Error("INVALID_STATUS");
  }

  const mr = pr.materialRequest;
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    await tx.purchaseRequest.update({
      where: { id: prId },
      data: {
        status: "APPROVED",
        approvalDate: now,
        approvedById: adminId,
      },
    });

    await tx.materialRequest.update({
      where: { id: mr.id },
      data: { status: "APPROVED_FOR_PURCHASING" },
    });

    await tx.approvalHistory.create({
      data: {
        materialRequestId: mr.id,
        purchaseRequestId: prId,
        action: "PURCHASE_APPROVED",
        performedById: adminId,
      },
    });
  }, { timeout: 20000 });

  const completed = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: {
      items: true,
      purchaser: true,
      approvedBy: true,
      materialRequest: {
        include: { requestedBy: true, items: true },
      },
    },
  });

  if (completed) {
    const [updatedMr, admin, { upsertMaterialRequestRows }] = await Promise.all([
      prisma.materialRequest.findUnique({
        where: { id: mr.id },
        include: { items: true, requestedBy: true },
      }),
      prisma.user.findUnique({ where: { id: adminId } }),
      import("@/lib/google-sheets"),
    ]);

    await Promise.allSettled([
      notifyPurchaseApproved(mr.id, prId).catch(console.error),
      upsertPurchaseRequestRows(completed as any).catch(console.error),
      updatedMr
        ? upsertMaterialRequestRows(updatedMr as any, {
            approvedByName: admin?.fullName,
          }).catch(console.error)
        : Promise.resolve(),
      logActivity("PURCHASE_APPROVED", "PurchaseRequest", prId, adminId),
    ]);
  }

  return completed;
}

export async function voidApprovedPurchaseRequest(prId: string, adminId: string, reason?: string) {
  const pr = await prisma.purchaseRequest.findUnique({ where: { id: prId } });
  if (!pr || pr.status !== "APPROVED" || pr.paymentStatus !== "UNPAID" || pr.purchasedDate) {
    throw new Error("INVALID_STATUS");
  }

  const result = await prisma.purchaseRequest.updateMany({
    where: { id: prId, status: "APPROVED", paymentStatus: "UNPAID", purchasedDate: null },
    data: { status: "VOIDED", rejectionReason: reason?.trim() || "Voided by administrator" },
  });
  if (result.count !== 1) throw new Error("INVALID_STATUS");

  await logActivity("PURCHASE_VOIDED", "PurchaseRequest", prId, adminId, { reason: reason?.trim() || null });
  const updated = await getPurchaseRequestById(prId);
  if (updated) {
    await upsertPurchaseRequestRows(updated as any).catch(console.error);
    await syncEntityToGroup("MaterialRequest", updated.materialRequestId).catch(console.error);
  }
  return updated;
}

// ──────────────────────────────────────────────────────────────────────────────
// Reject Purchase Request
// ──────────────────────────────────────────────────────────────────────────────

export async function rejectPurchaseRequest(
  prId: string,
  adminId: string,
  remarks?: string
) {
  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: { materialRequest: true, items: true, purchaser: true, approvedBy: true },
  });

  if (!pr || (pr.status !== "PENDING_APPROVAL" && pr.status !== "REJECTED")) {
    throw new Error("INVALID_STATUS");
  }

  const mr = pr.materialRequest;

  await prisma.$transaction(async (tx) => {
    await tx.purchaseRequest.update({
      where: { id: prId },
      data: {
        status: "REJECTED",
        rejectionReason: remarks,
      },
    });

    const pendingPrs = await tx.purchaseRequest.count({
      where: {
        materialRequestId: mr.id,
        status: "PENDING_APPROVAL",
        id: { not: prId },
      },
    });

    await tx.materialRequest.update({
      where: { id: mr.id },
      data: { status: pendingPrs > 0 ? "WAITING_FINAL_APPROVAL" : "APPROVED_FOR_PURCHASING" },
    });

    await tx.approvalHistory.create({
      data: {
        materialRequestId: mr.id,
        purchaseRequestId: prId,
        action: "PURCHASE_REJECTED",
        performedById: adminId,
      },
    });
  }, { timeout: 20000 });

  await notifyPurchaseRejected(mr.id, prId, remarks);
  await logActivity("PURCHASE_REJECTED", "PurchaseRequest", prId, adminId, { remarks });

  // Sync rejection to Sheet 2
  const updated = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: {
      items: true,
      purchaser: true,
      approvedBy: true,
      materialRequest: { include: { requestedBy: true } },
    },
  });
  if (updated) {
    await upsertPurchaseRequestRows(updated as any, { rejectionReason: remarks }).catch(console.error);
  }

  return pr;
}

export async function reopenPurchaseRequest(
  prId: string,
  adminId: string
) {
  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: { materialRequest: true },
  });
  if (!pr) throw new Error("NOT_FOUND");

  await prisma.$transaction(async (tx) => {
    await tx.purchaseRequest.update({
      where: { id: prId },
      data: {
        status: "PENDING_APPROVAL",
        rejectionReason: null,
      },
    });

    await tx.materialRequest.update({
      where: { id: pr.materialRequestId },
      data: { status: "WAITING_FINAL_APPROVAL" },
    });

    await tx.approvalHistory.create({
      data: {
        materialRequestId: pr.materialRequestId,
        purchaseRequestId: prId,
        action: "PURCHASE_SUBMITTED",
        performedById: adminId,
      },
    });
  }, { timeout: 20000 });

  const updated = await getPurchaseRequestById(prId);
  if (updated) {
    const { upsertPurchaseRequestRows } = await import("@/lib/google-sheets");
    await upsertPurchaseRequestRows(updated as any).catch(console.error);
  }

  await logActivity("PURCHASE_REOPENED", "PurchaseRequest", prId, adminId);
  await syncEntityToGroup("MaterialRequest", pr.materialRequestId).catch(console.error);
  return updated;
}

// ──────────────────────────────────────────────────────────────────────────────
// Lookups
// ──────────────────────────────────────────────────────────────────────────────

export async function getPurchaseRequestById(id: string) {
  return prisma.purchaseRequest.findUnique({
    where: { id },
    include: {
      items: true,
      purchaser: true,
      approvedBy: true,
      pettyCashOrder: true,
      materialRequest: { include: { requestedBy: true, items: true } },
    },
  });
}

export async function getPurchaseRequestByPrNumber(prNumber: string) {
  return prisma.purchaseRequest.findUnique({
    where: { prNumber: prNumber.trim().toUpperCase() },
    include: {
      items: true,
      purchaser: true,
      approvedBy: true,
      materialRequest: { include: { requestedBy: true, items: true } },
    },
  });
}

// ──────────────────────────────────────────────────────────────────────────────
// Mark PR as Purchased (ORDERED)
// ──────────────────────────────────────────────────────────────────────────────

export async function markPurchaseRequestAsPurchased(
  prId: string,
  userId: string
) {
  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
  });

  if (!pr || pr.status !== "APPROVED") {
    throw new Error("INVALID_STATUS");
  }

  await prisma.purchaseRequest.update({
    where: { id: prId },
    data: {
      status: "ORDERED",
    },
  });

  const fullPr = await getPurchaseRequestById(prId);
  if (fullPr) {
    await logActivity("PURCHASE_ORDERED", "PurchaseRequest", prId, userId);
    // Sync to Sheet 2 (Purchase Requests)
    await upsertPurchaseRequestRows(fullPr as any).catch(console.error);
    await syncEntityToGroup("MaterialRequest", fullPr.materialRequestId).catch(console.error);
  }

  return fullPr;
}

export async function payPurchaseRequestWithPettyCash(prId: string, actorId: string, isAdmin = false) {
  const pettyCashLimit = 50_000;
  const result = await prisma.$transaction(async (tx) => {
    const pr = await tx.purchaseRequest.findUnique({
      where: { id: prId },
      select: { id: true, purchaserId: true, materialRequestId: true, status: true, paymentStatus: true, requestedPaymentMethod: true, subtotal: true, grandTotal: true },
    });
    if (!pr) throw new Error("NOT_FOUND");
    if (pr.purchaserId !== actorId && !isAdmin) throw new Error("NOT_OWNER");
    if (pr.status !== "APPROVED" || pr.paymentStatus !== "UNPAID") throw new Error("INVALID_STATUS");
    if (pr.requestedPaymentMethod && pr.requestedPaymentMethod !== "CASH") throw new Error("PETTY_CASH_NOT_REQUESTED");

    const amount = Number(pr.grandTotal);
    const beforeVat = Number(pr.subtotal);
    const withholdingAmount = beforeVat >= 20_000 ? roundMoney(beforeVat * WITHHOLDING_RATE) : 0;
    const netPaymentAmount = roundMoney(amount - withholdingAmount);
    const orderOwnerId = pr.purchaserId;
    const latestOrder = await tx.pettyCashOrder.findFirst({
      where: { purchaserId: orderOwnerId },
      orderBy: { createdAt: "desc" },
    });
    if (latestOrder?.status === "CAPPED") throw new Error("PETTY_CASH_LIMIT");
    const currentTotal = latestOrder ? Number(latestOrder.total) : 0;
    if (currentTotal + amount > pettyCashLimit) throw new Error("PETTY_CASH_LIMIT");

    let order = latestOrder;
    if (!order) {
      const existingOrders = await tx.pettyCashOrder.findMany({
        select: { poiNumber: true },
      });
      const maxNumber = existingOrders.reduce((max, item) => {
        const parsed = Number(item.poiNumber.replace(/^POI-0*/i, ""));
        return Number.isFinite(parsed) ? Math.max(max, parsed) : max;
      }, 0);
      order = await tx.pettyCashOrder.create({
        data: {
          poiNumber: `POI-${String(maxNumber + 1).padStart(3, "0")}`,
          purchaserId: orderOwnerId,
          total: 0,
          status: "OPEN",
        },
      });
    }

    const newTotal = Math.round((currentTotal + amount) * 100) / 100;
    await tx.purchaseRequest.update({
      where: { id: prId },
      data: {
        status: "ORDERED",
        purchasedDate: new Date(),
        paymentStatus: "PAID",
        paymentMethod: "CASH",
        paidAt: new Date(),
        paidById: actorId,
        paymentReference: order.poiNumber,
        pettyCashOrderId: order.id,
        withholdingAmount,
        netPaymentAmount,
      },
    });
    const updatedOrder = await tx.pettyCashOrder.update({
      where: { id: order.id },
      data: { total: newTotal, status: newTotal >= pettyCashLimit ? "CAPPED" : "OPEN" },
    });
    return { order: updatedOrder, amount, withholdingAmount, netPaymentAmount, materialRequestId: pr.materialRequestId };
  }, { timeout: 20000, isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  const purchase = await getPurchaseRequestById(prId);
  if (purchase) {
    await Promise.allSettled([
      upsertPurchaseRequestRows(purchase as any).catch(console.error),
      notifyPaymentCompleted(prId, actorId).catch(console.error),
      syncEntityToGroup("PurchaseRequest", prId).catch(console.error),
      syncEntityToGroup("MaterialRequest", result.materialRequestId).catch(console.error),
      logActivity("PETTY_CASH_PAYMENT", "PurchaseRequest", prId, actorId, {
        poiNumber: result.order.poiNumber,
        amount: result.amount,
      }),
    ]);
  }
  return {
    purchase,
    order: result.order,
    amount: result.amount,
    withholdingAmount: result.withholdingAmount,
    netPaymentAmount: result.netPaymentAmount,
    pettyCashLimit,
  };
}

// ──────────────────────────────────────────────────────────────────────────────
// Mark PR as Completed
// ──────────────────────────────────────────────────────────────────────────────

export async function markPurchaseRequestAsCompleted(
  prId: string,
  userId: string
) {
  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: {
      items: true,
      materialRequest: {
        include: {
          items: {
            include: {
              purchaseItems: {
                include: {
                  purchase: true,
                },
              },
            },
          },
        },
      },
    },
  });

  if (!pr || pr.status !== "ORDERED") {
    throw new Error("INVALID_STATUS");
  }

  const now = new Date();

  // Transaction to update PR status and check MR status
  await prisma.$transaction(async (tx) => {
    await tx.purchaseRequest.update({
      where: { id: prId },
      data: {
        status: "COMPLETED",
        actualDeliveryDate: now,
        deliveryStatus: "DELIVERED",
      },
    });

    const mr = pr.materialRequest;

    // Check if all items in MR are completed (fully purchased and delivered)
    let allItemsCompleted = true;
    for (const item of mr.items) {
      const completedQty = item.purchaseItems
        .filter((pi) =>
          pi.purchase?.id === prId
            ? true
            : pi.purchase?.status === "COMPLETED"
        )
        .reduce((sum, pi) => sum + Number(pi.quantity), 0);

      if (completedQty < Number(item.quantity)) {
        allItemsCompleted = false;
        break;
      }
    }

    if (allItemsCompleted) {
      await tx.materialRequest.update({
        where: { id: mr.id },
        data: { status: "COMPLETED" },
      });
    }
  }, { timeout: 20000 });

  const completedPr = await getPurchaseRequestById(prId);
  if (completedPr) {
    await logActivity("PURCHASE_COMPLETED", "PurchaseRequest", prId, userId);

    // Sync to Sheet 2 (Purchase Requests) and Sheet 4 (Price History)
    await upsertPurchaseRequestRows(completedPr as any).catch(console.error);
    await appendPriceHistoryRows(completedPr as any).catch(console.error);

    // If MR status updated to COMPLETED, sync MR to Sheet 1
    const mr = completedPr.materialRequest;
    const updatedMr = await prisma.materialRequest.findUnique({
      where: { id: mr.id },
      include: { items: true, requestedBy: true },
    });
    if (updatedMr && updatedMr.status === "COMPLETED") {
      const { upsertMaterialRequestRows } = await import("@/lib/google-sheets");
      const approver = completedPr.approvedBy;
      await upsertMaterialRequestRows(updatedMr as any, {
        approvedByName: approver?.fullName ?? undefined,
      }).catch(console.error);
    }
    await syncEntityToGroup("MaterialRequest", mr.id).catch(console.error);
  }

  return completedPr;
}
