import { InputFile, InlineKeyboard, type Context } from "grammy";
import prisma from "@/lib/prisma";
import { requireFinance, hasRole, requireUser } from "@/lib/auth";
import { formatPrDetails, formatPrListItem } from "../formatters";
import {
  mainMenuKeyboard,
  cancelKeyboard,
  financeConfirmPaymentKeyboard,
  paymentReceiptKeyboard,
  paymentHistoryMethodKeyboard,
  paymentHistoryDateKeyboard,
} from "../keyboards";
import {
  setDraftStep,
  clearDraft,
  upsertDraft,
  getDraft,
  getDraftData,
  updateDraftData,
} from "../drafts";
import { decimalToNumber, formatMoney, formatDate, getRequesterDisplayName, roundMoney, WITHHOLDING_RATE } from "@/lib/calculations";
import { notifyPaymentCompleted } from "@/lib/notifications";
import { upsertPurchaseRequestRows } from "@/lib/google-sheets";
import { generatePaymentOrderReceiptPdf, generatePaymentReceiptPdf } from "@/lib/export/pdf";
import { createPaymentOrder } from "@/lib/payment-order";

function esc(str: string | null | undefined): string {
  if (!str) return "";
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function requestedMethodLabel(method: string | null | undefined): string {
  if (method === "CASH") return "Cash";
  if (method === "CHECK") return "Check";
  if (method === "CARD") return "Credit (Loan)";
  return "Not selected";
}

type PendingPaymentGroup = {
  key: string;
  groupType?: "requester" | "supplier";
  supplierName: string;
  requestedMethod: "CASH" | "CHECK" | "CARD" | null;
  prIds: string[];
  totalAmount: number;
};

function categoryLabel(method: "CASH" | "CHECK" | "CARD" | null) {
  return method === "CASH" ? "💵 Cash" : method === "CHECK" ? "📝 Check" : method === "CARD" ? "💳 Credit" : "⚠️ Method not selected";
}

function withholdingLabel(method: "CASH" | "CHECK" | "CARD") {
  return method === "CASH"
    ? "Withholding (3% at ≥ ETB 20,000 before VAT; otherwise 0%)"
    : "Withholding (3% before VAT)";
}

function calculateWithholdingTotals(prs: Array<{
  subtotal: any;
  grandTotal: any;
  items?: Array<{ amount: any; vatAmount: any }>;
}>, method?: "CASH" | "CHECK" | "CARD") {
  let grossAmount = 0;
  let withholdingAmount = 0;
  let netAmount = 0;
  for (const pr of prs) {
    const beforeVat = pr.items?.length
      ? roundMoney(pr.items.reduce((sum, item) => sum + decimalToNumber(item.amount) - decimalToNumber(item.vatAmount), 0))
      : roundMoney(decimalToNumber(pr.subtotal));
    const withholdingRate = method === "CASH" && beforeVat < 20_000 ? 0 : WITHHOLDING_RATE;
    const rowWithholding = roundMoney(beforeVat * withholdingRate);
    grossAmount += decimalToNumber(pr.grandTotal);
    withholdingAmount += rowWithholding;
    netAmount += roundMoney(decimalToNumber(pr.grandTotal) - rowWithholding);
  }
  return {
    grossAmount: roundMoney(grossAmount),
    withholdingAmount: roundMoney(withholdingAmount),
    netAmount: roundMoney(netAmount),
  };
}

async function showPaymentCategoryMenu(ctx: Context, groups: PendingPaymentGroup[]) {
  const methods: Array<"CASH" | "CHECK" | "CARD" | null> = ["CASH", "CHECK", "CARD", null];
  const keyboard = new InlineKeyboard();
  for (const method of methods) {
    const methodGroups = groups.filter((group) => group.requestedMethod === method);
    const count = methodGroups.reduce((sum, group) => sum + group.prIds.length, 0);
    if (count === 0) continue;
    const total = methodGroups.reduce((sum, group) => sum + group.totalAmount, 0);
    const callbackMethod = method ?? "UNSPECIFIED";
    keyboard.text(`${categoryLabel(method)} · ${count} PRs · ETB ${formatMoney(total)}`, `finance_payment_category:${callbackMethod}`).row();
  }
  await ctx.reply("💳 <b>Pending Payments by Method</b>\nChoose a payment category to view its unpaid PRs:", {
    parse_mode: "HTML",
    reply_markup: keyboard,
  });
}

export async function handlePendingPayments(ctx: Context) {
  const from = ctx.from;
  if (!from) return;

  const user = await requireFinance(BigInt(from.id));
  await clearDraft(BigInt(from.id));

  const pendingPrs = await prisma.purchaseRequest.findMany({
    where: {
      status: { in: ["APPROVED", "ORDERED", "COMPLETED"] },
      paymentStatus: "UNPAID",
    },
    include: {
      items: true,
      purchaser: true,
      approvedBy: true,
      materialRequest: {
        include: { requestedBy: true },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 80,
  });

  if (pendingPrs.length === 0) {
    await ctx.reply("✅ <b>No pending payments!</b>\n\nAll approved purchase requests have been paid.", {
      parse_mode: "HTML",
      reply_markup: mainMenuKeyboard(user),
    });
    return;
  }

  const groups = new Map<string, { groupType: "requester" | "supplier"; supplierName: string; requestedMethod: "CASH" | "CHECK" | "CARD" | null; prs: typeof pendingPrs }>();
  for (const pr of pendingPrs) {
    const requestedMethod = pr.requestedPaymentMethod as "CASH" | "CHECK" | "CARD" | null;
    const isCash = requestedMethod === "CASH";
    const requesterName = getRequesterDisplayName(pr.materialRequest);
    const groupType: "requester" | "supplier" = isCash ? "requester" : "supplier";
    const groupKeyPart = isCash
      ? `req:${requesterName.trim().toLocaleLowerCase()}`
      : `sup:${pr.supplierId || pr.supplierName.trim().toLocaleLowerCase()}`;
    const groupLabel = isCash ? requesterName : pr.supplierName;
    const key = `${groupKeyPart}:${requestedMethod ?? "UNSPECIFIED"}`;
    const group = groups.get(key) ?? { groupType, supplierName: groupLabel, requestedMethod, prs: [] };
    group.prs.push(pr);
    groups.set(key, group);
  }

  const paymentGroups: PendingPaymentGroup[] = [...groups.entries()].map(([key, group]) => ({
    key,
    groupType: group.groupType,
    supplierName: group.supplierName,
    requestedMethod: group.requestedMethod,
    prIds: group.prs.map((pr) => pr.id),
    totalAmount: group.prs.reduce((sum, pr) => sum + decimalToNumber(pr.grandTotal), 0),
  }));
  await upsertDraft(BigInt(from.id), "finance_batch_choose_supplier", {
    flowType: "finance",
    _financeAllPaymentGroups: paymentGroups,
    _financePaymentGroups: paymentGroups,
  } as any, user.id, "finance");
  await showPaymentCategoryMenu(ctx, paymentGroups);
}

export async function handleFinancePaymentCategoryCallback(ctx: Context, method: "CASH" | "CHECK" | "CARD" | "UNSPECIFIED" | null) {
  const from = ctx.from;
  if (!from) return;
  await requireFinance(BigInt(from.id));
  const telegramId = BigInt(from.id);
  const draft = await getDraft(telegramId);
  const data = getDraftData(draft) as any;
  const allGroups = (data._financeAllPaymentGroups ?? data._financePaymentGroups ?? []) as PendingPaymentGroup[];
  if (!allGroups.length) {
    await ctx.answerCallbackQuery({ text: "Payment list expired. Reopen Pending Payments." });
    return;
  }

  if (method === null) {
    await ctx.answerCallbackQuery();
    await showPaymentCategoryMenu(ctx, allGroups);
    return;
  }

  const selectedMethod = method === "UNSPECIFIED" ? null : method;
  const groups = allGroups.filter((group) => group.requestedMethod === selectedMethod);
  if (!groups.length) {
    await ctx.answerCallbackQuery({ text: "No unpaid PRs in that category." });
    return;
  }
  await updateDraftData(telegramId, {
    _financePaymentGroups: groups,
    _financePaymentCategory: method,
  } as any);
  await setDraftStep(telegramId, "finance_batch_choose_supplier");
  await ctx.answerCallbackQuery();
  const isRequesterView = selectedMethod === "CASH";
  await ctx.reply(
    `${categoryLabel(selectedMethod)} <b>Pending PRs</b>\nChoose a ${isRequesterView ? "requester" : "supplier"} or select PRs to pay together:`,
    { parse_mode: "HTML" }
  );

  for (const [index, group] of groups.entries()) {
    const prs = await getBatchPaymentPrs(group.prIds);
    const total = prs.reduce((sum, pr) => sum + decimalToNumber(pr.grandTotal), 0);
    const paymentTotals = calculateWithholdingTotals(prs, group.requestedMethod ?? undefined);
    const groupIsRequester = group.groupType === "requester" || group.requestedMethod === "CASH";
    const prList = prs.map((pr) => {
      const prTotals = calculateWithholdingTotals([pr], group.requestedMethod ?? undefined);
      return `• <b>${esc(pr.prNumber)}</b> — ${esc(pr.materialRequest.projectName)} — ETB ${formatMoney(pr.grandTotal)}\n` +
        (groupIsRequester ? `   Supplier: <b>${esc(pr.supplierName)}</b>\n` : "") +
        `   Withholding: <b>ETB ${formatMoney(prTotals.withholdingAmount)}</b> · ` +
        `Net Payment: <b>ETB ${formatMoney(prTotals.netAmount)}</b>`;
    }).join("\n");
    const keyboard = new InlineKeyboard()
      .text(`☑️ Select PRs · ETB ${formatMoney(total)}`, `finance_batch_group:${index}`)
      .row();
    if (group.requestedMethod) {
      keyboard.text(`➡️ Pay using ${requestedMethodLabel(group.requestedMethod)} · ETB ${formatMoney(total)}`, `finance_batch_pay:${group.requestedMethod}:${index}`);
    } else {
      keyboard.text("💵 Cash", `finance_batch_pay:CASH:${index}`)
        .text("📝 Check", `finance_batch_pay:CHECK:${index}`)
        .text("💳 Credit", `finance_batch_pay:CARD:${index}`);
    }
    const groupIcon = groupIsRequester ? "👤" : "🎯";
    await ctx.reply(
      `${groupIcon} <b>${esc(group.supplierName)}</b>\n${prList}\n\n` +
      `PRs: <b>${prs.length}</b>\n` +
      `Total: <b>ETB ${formatMoney(total)}</b>\n` +
      `Withholding: <b>ETB ${formatMoney(paymentTotals.withholdingAmount)}</b>\n` +
      `Net Payment: <b>ETB ${formatMoney(paymentTotals.netAmount)}</b>`,
      { parse_mode: "HTML", reply_markup: keyboard }
    );
  }
  await ctx.reply("Return to payment categories:", {
    reply_markup: new InlineKeyboard().text("⬅️ Payment Categories", "finance_payment_categories"),
  });
}

async function getBatchPaymentPrs(prIds: string[]) {
  if (prIds.length === 0) return [];
  return prisma.purchaseRequest.findMany({
    where: {
      id: { in: prIds },
      status: { in: ["APPROVED", "ORDERED", "COMPLETED"] },
      paymentStatus: "UNPAID",
    },
    include: { items: true, materialRequest: { select: { projectName: true } } },
    orderBy: { createdAt: "asc" },
  });
}

function batchSelectionKeyboard(
  prs: Awaited<ReturnType<typeof getBatchPaymentPrs>>,
  selectedIds: string[],
  requestedMethod?: "CASH" | "CHECK" | "CARD"
) {
  const selected = new Set(selectedIds);
  const keyboard = new InlineKeyboard();
  for (const pr of prs) {
    keyboard.row().text(
      `${selected.has(pr.id) ? "✅" : "⬜"} ${pr.prNumber} · ${pr.materialRequest.projectName} · ETB ${formatMoney(pr.grandTotal)} · ${requestedMethodLabel(pr.requestedPaymentMethod)}`,
      `finance_batch_toggle:${pr.id}`
    );
  }
  keyboard.row().text("✅ Select All", "finance_batch_select_all").text("Clear", "finance_batch_clear");
  keyboard.row().text(requestedMethod ? "➡️ Pay Selected PRs" : "➡️ Choose Payment Method", "finance_batch_choose_method");
  keyboard.row().text("❌ Cancel", "finance_cancel");
  return keyboard;
}

function batchSelectionText(
  supplierName: string,
  prs: Awaited<ReturnType<typeof getBatchPaymentPrs>>,
  selectedIds: string[],
  groupType?: "requester" | "supplier"
) {
  const selected = new Set(selectedIds);
  const total = prs.reduce((sum, pr) => selected.has(pr.id) ? sum + decimalToNumber(pr.grandTotal) : sum, 0);
  const icon = groupType === "requester" ? "👤" : "🎯";
  return `${icon} <b>${esc(supplierName)}</b>\nSelect PRs to include in this payment.\n\n` +
    `Selected: <b>${selected.size}</b> · Total: <b>ETB ${formatMoney(total)}</b>`;
}

export async function handleFinanceBatchSupplierCallback(ctx: Context, groupIndex: number) {
  const from = ctx.from;
  if (!from) return;
  const user = await requireFinance(BigInt(from.id));
  const draft = await getDraft(BigInt(from.id));
  const data = getDraftData(draft) as any;
  const group = data._financePaymentGroups?.[groupIndex];
  if (!group) {
    await ctx.answerCallbackQuery({ text: "Group expired. Reopen Pending Payments." });
    return;
  }
  const prs = await getBatchPaymentPrs(group.prIds ?? []);
  if (prs.length === 0) {
    await ctx.answerCallbackQuery({ text: "No unpaid PRs remain in this group." });
    await ctx.reply("✅ Those PRs are already paid. Reopen Pending Payments for the current list.");
    return;
  }
  const prIds = prs.map((pr) => pr.id);
  const groupType: "requester" | "supplier" = group.groupType ?? (group.requestedMethod === "CASH" ? "requester" : "supplier");
  const nextData = {
    ...data,
    _financeBatchSupplierName: group.supplierName,
    _financeBatchGroupType: groupType,
    _financeBatchPrIds: prIds,
    _financeBatchSelectedPrIds: prIds,
    _financeBatchMethod: group.requestedMethod ?? undefined,
    paymentReference: undefined,
  };
  await upsertDraft(BigInt(from.id), "finance_batch_select_prs", nextData, user.id, "finance");
  await ctx.answerCallbackQuery();
  await ctx.reply(batchSelectionText(group.supplierName, prs, prIds, groupType), {
    parse_mode: "HTML",
    reply_markup: batchSelectionKeyboard(prs, prIds, group.requestedMethod),
  });
}

export async function handleFinanceBatchSupplierMethodCallback(
  ctx: Context,
  groupIndex: number,
  method: "CASH" | "CHECK" | "CARD"
) {
  const from = ctx.from;
  if (!from) return;
  const user = await requireFinance(BigInt(from.id));
  const telegramId = BigInt(from.id);
  const draft = await getDraft(telegramId);
  const data = getDraftData(draft) as any;
  const group = data._financePaymentGroups?.[groupIndex];
  if (!group) {
    await ctx.answerCallbackQuery({ text: "Supplier group expired. Reopen Pending Payments." });
    return;
  }
  if (group.requestedMethod && group.requestedMethod !== method) {
    await ctx.answerCallbackQuery({ text: "This PR group requested a different payment method." });
    return;
  }
  const prs = await getBatchPaymentPrs(group.prIds ?? []);
  if (prs.length === 0) {
    await ctx.answerCallbackQuery({ text: "No unpaid PRs remain for this supplier." });
    await ctx.reply("✅ Those PRs are already paid. Reopen Pending Payments for the current list.");
    return;
  }
  const prIds = prs.map((pr) => pr.id);
  const groupType: "requester" | "supplier" = group.groupType ?? (group.requestedMethod === "CASH" ? "requester" : "supplier");
  const partyLabel = groupType === "requester" ? "Requester" : "Supplier";
  const batchData = {
    ...data,
    _financeBatchSupplierName: group.supplierName,
    _financeBatchGroupType: groupType,
    _financeBatchPrIds: prIds,
    _financeBatchSelectedPrIds: prIds,
    _financeBatchMethod: method,
    paymentReference: undefined,
  };
  const totals = calculateWithholdingTotals(prs, method);
  if (method === "CHECK") {
    await upsertDraft(telegramId, "awaiting_batch_check_reference", batchData, user.id, "finance");
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `📝 <b>Check payment for ${prs.length} PRs</b>\n${partyLabel}: <b>${esc(group.supplierName)}</b>\n` +
      `PRs: ${prs.map((pr) => esc(pr.prNumber)).join(", ")}\nInvoice Total: <b>ETB ${formatMoney(totals.grossAmount)}</b>\n` +
      `${withholdingLabel(method)}: <b>ETB ${formatMoney(totals.withholdingAmount)}</b>\nNet Payment: <b>ETB ${formatMoney(totals.netAmount)}</b>\n\n` +
      `Enter one shared check/bank reference. Payment will be recorded only after confirmation.`,
      { parse_mode: "HTML", reply_markup: cancelKeyboard() }
    );
    return;
  }
  await upsertDraft(telegramId, "awaiting_batch_payment_confirmation", batchData, user.id, "finance");
  await ctx.answerCallbackQuery();
  await ctx.reply(
    `💳 <b>Confirm one payment for ${prs.length} PRs</b>\n` +
    `${partyLabel}: <b>${esc(group.supplierName)}</b>\n` +
    `PRs: ${prs.map((pr) => esc(pr.prNumber)).join(", ")}\n` +
    `Invoice Total: <b>ETB ${formatMoney(totals.grossAmount)}</b>\n` +
    `${withholdingLabel(method)}: <b>ETB ${formatMoney(totals.withholdingAmount)}</b>\n` +
    `Net Payment: <b>ETB ${formatMoney(totals.netAmount)}</b>\n` +
    `Method: <b>${method === "CASH" ? "Cash" : "Credit"}</b>\n\n` +
    `No PR will be marked Paid until you confirm below.`,
    { parse_mode: "HTML", reply_markup: financeBatchConfirmKeyboard(method) }
  );
}

export async function handleFinanceBatchSelectionCallback(ctx: Context, action: string, prId?: string) {
  const from = ctx.from;
  if (!from) return;
  await requireFinance(BigInt(from.id));
  const telegramId = BigInt(from.id);
  const draft = await getDraft(telegramId);
  const data = getDraftData(draft) as any;
  if (draft?.flowType !== "finance" || !Array.isArray(data._financeBatchPrIds)) {
    await ctx.answerCallbackQuery({ text: "Payment selection expired. Reopen Pending Payments." });
    return;
  }
  const allIds: string[] = data._financeBatchPrIds;
  let selectedIds: string[] = Array.isArray(data._financeBatchSelectedPrIds) ? data._financeBatchSelectedPrIds : allIds;
  if (action === "toggle" && prId && allIds.includes(prId)) {
    selectedIds = selectedIds.includes(prId) ? selectedIds.filter((id) => id !== prId) : [...selectedIds, prId];
  } else if (action === "all") {
    selectedIds = allIds;
  } else if (action === "clear") {
    selectedIds = [];
  } else if (action === "methods") {
    const currentPrs = await getBatchPaymentPrs(allIds);
    const currentIds = new Set(currentPrs.map((pr) => pr.id));
    selectedIds = selectedIds.filter((id) => currentIds.has(id));
    if (selectedIds.length === 0) {
      await ctx.answerCallbackQuery({ text: "Select at least one PR." });
      return;
    }
    await updateDraftData(telegramId, { _financeBatchSelectedPrIds: selectedIds } as any);
    const requestedMethod = data._financeBatchMethod as "CASH" | "CHECK" | "CARD" | undefined;
    if (requestedMethod) {
      await handleFinanceBatchMethodCallback(ctx, requestedMethod);
      return;
    }
    await setDraftStep(telegramId, "finance_batch_choose_method");
    const prs = await getBatchPaymentPrs(selectedIds);
    const total = prs.reduce((sum, pr) => sum + decimalToNumber(pr.grandTotal), 0);
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `💳 <b>Pay ${prs.length} PRs for ${esc(data._financeBatchSupplierName)}</b>\n` +
      `Total: <b>ETB ${formatMoney(total)}</b>\n\nChoose one method for this payment:`,
      { parse_mode: "HTML", reply_markup: new InlineKeyboard()
        .text("💵 Cash", "finance_batch_method:CASH")
        .text("📝 Check", "finance_batch_method:CHECK")
        .row()
        .text("💳 Credit", "finance_batch_method:CARD")
        .row()
        .text("⬅️ Back", "finance_batch_back_selection")
        .text("❌ Cancel", "finance_cancel") }
    );
    return;
  }

  await updateDraftData(telegramId, { _financeBatchSelectedPrIds: selectedIds } as any);
  const prs = await getBatchPaymentPrs(allIds);
  await ctx.answerCallbackQuery();
  const text = batchSelectionText(data._financeBatchSupplierName, prs, selectedIds, data._financeBatchGroupType);
  const keyboard = batchSelectionKeyboard(prs, selectedIds, data._financeBatchMethod);
  try {
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard });
  } catch {
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: keyboard });
  }
}

export async function handleFinanceBatchMethodCallback(ctx: Context, method: "CASH" | "CHECK" | "CARD") {
  const from = ctx.from;
  if (!from) return;
  const telegramId = BigInt(from.id);
  await requireFinance(telegramId);
  const draft = await getDraft(telegramId);
  const data = getDraftData(draft) as any;
  const selectedIds: string[] = data._financeBatchSelectedPrIds ?? [];
  if (data._financeBatchMethod && data._financeBatchMethod !== method) {
    await ctx.answerCallbackQuery({ text: "This PR group requested a different payment method." }).catch(() => {});
    return;
  }
  const prs = await getBatchPaymentPrs(selectedIds);
  if (prs.length === 0) {
    await ctx.answerCallbackQuery({ text: "No unpaid PRs remain in this selection." });
    await clearDraft(telegramId);
    return;
  }
  const totals = calculateWithholdingTotals(prs, method);
  await updateDraftData(telegramId, { _financeBatchMethod: method, paymentReference: undefined } as any);
  const partyLabel = data._financeBatchGroupType === "requester" || method === "CASH" ? "Requester" : "Supplier";
  if (method === "CHECK") {
    await setDraftStep(telegramId, "awaiting_batch_check_reference");
    await ctx.answerCallbackQuery();
    await ctx.reply(
      `📝 <b>Check payment for ${prs.length} PRs</b>\n${partyLabel}: <b>${esc(data._financeBatchSupplierName)}</b>\n` +
      `PRs: ${prs.map((pr) => esc(pr.prNumber)).join(", ")}\nInvoice Total: <b>ETB ${formatMoney(totals.grossAmount)}</b>\n` +
      `${withholdingLabel(method)}: <b>ETB ${formatMoney(totals.withholdingAmount)}</b>\nNet Payment: <b>ETB ${formatMoney(totals.netAmount)}</b>\n\n` +
      `Enter the shared check/bank reference, or /skip if none.`,
      { parse_mode: "HTML", reply_markup: cancelKeyboard() }
    );
    return;
  }
  await setDraftStep(telegramId, "awaiting_batch_payment_confirmation");
  await ctx.answerCallbackQuery();
  await ctx.reply(
    `💳 <b>Confirm one payment for ${prs.length} PRs</b>\n` +
    `${partyLabel}: <b>${esc(data._financeBatchSupplierName)}</b>\n` +
    `PRs: ${prs.map((pr) => esc(pr.prNumber)).join(", ")}\n` +
    `Invoice Total: <b>ETB ${formatMoney(totals.grossAmount)}</b>\n` +
    `${withholdingLabel(method)}: <b>ETB ${formatMoney(totals.withholdingAmount)}</b>\n` +
    `Net Payment: <b>ETB ${formatMoney(totals.netAmount)}</b>\n` +
    `Method: <b>${method === "CASH" ? "Cash" : "Credit"}</b>\n\n` +
    `Confirm that this total was paid in one transaction.`,
    { parse_mode: "HTML", reply_markup: financeBatchConfirmKeyboard(method) }
  );
}

function financeBatchConfirmKeyboard(method: "CASH" | "CHECK" | "CARD") {
  return new InlineKeyboard()
    .text("✅ Confirm Batch Payment", `finance_batch_confirm:${method}`)
    .row()
    .text("❌ Cancel", "finance_cancel");
}

export async function handleFinanceConfirmBatchPayment(ctx: Context, method: "CASH" | "CHECK" | "CARD") {
  const from = ctx.from;
  if (!from) return;
  const user = await requireFinance(BigInt(from.id));
  await ctx.answerCallbackQuery().catch(() => {});
  const telegramId = BigInt(from.id);
  const draft = await getDraft(telegramId);
  const data = getDraftData(draft) as any;
  const selectedIds: string[] = data._financeBatchSelectedPrIds ?? [];
  if (draft?.flowType !== "finance" || selectedIds.length === 0 || data._financeBatchMethod !== method) {
    await ctx.reply("❌ Batch payment selection expired. Reopen Pending Payments and try again.");
    return;
  }

  const now = new Date();
  const paymentReference = String(data.paymentReference ?? "").trim() || null;
  const paymentOrder = await prisma.$transaction(async (tx) => {
    const eligible = await tx.purchaseRequest.findMany({
      where: {
        id: { in: selectedIds },
        status: { in: ["APPROVED", "ORDERED", "COMPLETED"] },
        paymentStatus: "UNPAID",
      },
      select: { id: true, grandTotal: true, subtotal: true, items: { select: { amount: true, vatAmount: true } } },
    });
    if (eligible.length === 0) return null;
    const totals = calculateWithholdingTotals(eligible, method);
    const order = await createPaymentOrder(tx, {
      method,
      supplierName: String(data._financeBatchSupplierName ?? "Unknown supplier"),
      total: totals.grossAmount,
      withholdingAmount: totals.withholdingAmount,
      netAmount: totals.netAmount,
      paymentReference,
      createdById: user.id,
    });
    const updatedIds: string[] = [];
    for (const pr of eligible) {
      const withholdingAmount = calculateWithholdingTotals([pr], method).withholdingAmount;
      const netPaymentAmount = roundMoney(decimalToNumber(pr.grandTotal) - withholdingAmount);
      const updateResult = await tx.purchaseRequest.updateMany({
        where: { id: pr.id, paymentStatus: "UNPAID" },
        data: {
          paymentStatus: "PAID",
          paymentMethod: method,
          paidAt: now,
          paidById: user.id,
          paymentReference,
          paymentOrderNumber: order.orderNumber,
          withholdingAmount,
          netPaymentAmount,
        },
      });
      if (updateResult.count !== 1) throw new Error("PAYMENT_CONFLICT");
      updatedIds.push(pr.id);
    }
    return { orderNumber: order.orderNumber, prIds: updatedIds, withholdingAmount: totals.withholdingAmount, netAmount: totals.netAmount };
  }, { isolationLevel: "Serializable" });

  const updatedPrs = await prisma.purchaseRequest.findMany({
    where: { id: { in: paymentOrder?.prIds ?? [] } },
    include: { items: true, purchaser: true, approvedBy: true, paidBy: true, materialRequest: { include: { requestedBy: true, items: true } } },
  });
  await clearDraft(telegramId);
  if (updatedPrs.length === 0) {
    await ctx.reply("❌ None of the selected PRs could be marked paid. Reopen Pending Payments and refresh the list.", {
      reply_markup: mainMenuKeyboard(user),
    });
    return;
  }

  const total = updatedPrs.reduce((sum, pr) => sum + decimalToNumber(pr.grandTotal), 0);
  const methodText = method === "CASH" ? "Cash" : method === "CHECK" ? "Check" : "Credit";
  const orderNumber = updatedPrs.find((pr) => pr.paymentOrderNumber)?.paymentOrderNumber ?? paymentOrder?.orderNumber ?? "—";
  const partyLabel = data._financeBatchGroupType === "requester" || method === "CASH" ? "Requester" : "Supplier";
  await ctx.reply(
    `✅ <b>Batch payment recorded</b>\n${partyLabel}: <b>${esc(data._financeBatchSupplierName)}</b>\n` +
    `PRs: ${updatedPrs.map((pr) => esc(pr.prNumber)).join(", ")}\n` +
    `Paid: <b>${updatedPrs.length}</b> · Invoice Total: <b>ETB ${formatMoney(total)}</b>\n` +
    `${withholdingLabel(method)}: <b>ETB ${formatMoney(paymentOrder?.withholdingAmount ?? 0)}</b>\n` +
    `Net Payment: <b>ETB ${formatMoney(paymentOrder?.netAmount ?? 0)}</b>\n` +
    `Method: <b>${methodText}</b>\nPO No.: <b>${esc(orderNumber)}</b>${paymentReference ? `\nReference: <b>${esc(paymentReference)}</b>` : ""}`,
    {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard().text("🧾 Download Payment Order Receipt", `payment_order_receipt:${orderNumber}`),
    }
  );
  await ctx.reply("Finance menu:", { reply_markup: mainMenuKeyboard(user) });

  await Promise.allSettled(updatedPrs.map(async (pr) => {
    await upsertPurchaseRequestRows(pr as any);
    await notifyPaymentCompleted(pr.id, user.id);
  }));
}

export async function handlePaymentHistory(ctx: Context) {
  const from = ctx.from;
  if (!from) return;

  const user = await requireUser(BigInt(from.id));
  if (!hasRole(user, "FINANCE", "ADMINISTRATOR", "VIEWER", "PURCHASER")) {
    await ctx.reply("❌ Access denied.");
    return;
  }
  await clearDraft(BigInt(from.id));
  await ctx.reply("📜 <b>Payment History</b>\nChoose a payment method to filter:", {
    parse_mode: "HTML",
    reply_markup: paymentHistoryMethodKeyboard(),
  });
}

export async function handlePaymentHistoryMethodFilter(ctx: Context, method: "CASH" | "CHECK" | "CARD" | "ALL") {
  const from = ctx.from;
  if (!from) return;
  const user = await requireUser(BigInt(from.id));
  if (!hasRole(user, "FINANCE", "ADMINISTRATOR", "VIEWER", "PURCHASER")) {
    await ctx.answerCallbackQuery({ text: "Access denied" });
    return;
  }
  await ctx.answerCallbackQuery();
  const label = method === "ALL" ? "all payment methods" : requestedMethodLabel(method);
  await ctx.reply(`📅 <b>${label}</b> — choose a payment date range:`, {
    parse_mode: "HTML",
    reply_markup: paymentHistoryDateKeyboard(method),
  });
}

export async function handlePaymentHistoryFilter(
  ctx: Context,
  method: "CASH" | "CHECK" | "CARD" | "ALL",
  period: string
) {
  const from = ctx.from;
  if (!from) return;

  const user = await requireUser(BigInt(from.id));
  if (!hasRole(user, "FINANCE", "ADMINISTRATOR", "VIEWER", "PURCHASER")) {
    await ctx.answerCallbackQuery({ text: "Access denied" });
    return;
  }
  await ctx.answerCallbackQuery();

  const now = new Date();
  let paidAt: { gte?: Date; lt?: Date } | undefined;
  let periodLabel = "All Dates";
  if (period === "today") {
    paidAt = { gte: new Date(now.getFullYear(), now.getMonth(), now.getDate()), lt: new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1) };
    periodLabel = "Today";
  } else if (period === "week") {
    paidAt = { gte: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000), lt: new Date(now.getTime() + 1) };
    periodLabel = "This Week";
  } else if (period === "month") {
    paidAt = { gte: new Date(now.getFullYear(), now.getMonth(), 1), lt: new Date(now.getFullYear(), now.getMonth() + 1, 1) };
    periodLabel = "This Month";
  }

  const where: any = { paymentStatus: "PAID" };
  if (method !== "ALL") where.paymentMethod = method;
  if (paidAt) where.paidAt = paidAt;
  const paidPrs = await prisma.purchaseRequest.findMany({
    where,
    include: {
      items: true,
      purchaser: true,
      paidBy: true,
      materialRequest: { include: { requestedBy: true } },
    },
    orderBy: { paidAt: "desc" },
    take: 30,
  });

  const methodLabel = method === "ALL" ? "All Methods" : requestedMethodLabel(method);
  if (paidPrs.length === 0) {
    await ctx.reply(`📜 No paid purchases found for <b>${methodLabel}</b> — <b>${periodLabel}</b>.`, {
      parse_mode: "HTML",
      reply_markup: paymentHistoryMethodKeyboard(),
    });
    return;
  }

  const orderGroups = new Map<string, typeof paidPrs>();
  const legacyPrs = paidPrs.filter((pr) => !pr.paymentOrderNumber);
  for (const pr of paidPrs) {
    if (!pr.paymentOrderNumber) continue;
    const group = orderGroups.get(pr.paymentOrderNumber) ?? [];
    group.push(pr);
    orderGroups.set(pr.paymentOrderNumber, group);
  }
  await ctx.reply(`📜 <b>Payment History — ${methodLabel} · ${periodLabel}</b>\n${orderGroups.size} payment order(s) · ${legacyPrs.length} older PR receipt(s)`, { parse_mode: "HTML" });
  for (const [orderNumber, prs] of orderGroups) {
    const first = prs[0];
    const total = prs.reduce((sum, pr) => sum + decimalToNumber(pr.grandTotal), 0);
    const withholding = prs.reduce((sum, pr) => sum + decimalToNumber(pr.withholdingAmount), 0);
    const netPayment = prs.reduce((sum, pr) => sum + decimalToNumber(pr.netPaymentAmount), 0);
    await ctx.reply(
      `📄 <b>Payment Order ${esc(orderNumber)}</b>\n` +
      `Supplier: <b>${esc(first.supplierName)}</b>\n` +
      `Method: <b>${requestedMethodLabel(first.paymentMethod)}</b>\n` +
      `PRs: <b>${prs.map((pr) => esc(pr.prNumber)).join(", ")}</b>\n` +
      `Invoice Total: <b>ETB ${formatMoney(total)}</b>\n` +
      `Withholding: <b>ETB ${formatMoney(withholding)}</b> · Net Payment: <b>ETB ${formatMoney(netPayment)}</b>\n` +
      `Paid: ${first.paidAt ? formatDate(first.paidAt) : "—"}`,
      {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard().text("🧾 Download Payment Order Receipt", `payment_order_receipt:${orderNumber}`),
      }
    );
  }
  for (const pr of legacyPrs) {
    await ctx.reply(formatPrDetails(pr), {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard()
        .text("🧾 Download Receipt", `payment_receipt:${pr.id}`)
        .row()
        .text("📋 View Details", `pr_view:${pr.id}`),
    });
  }
  await ctx.reply("Filter payment history again:", {
    reply_markup: paymentHistoryMethodKeyboard(),
  });
}

export async function handleFinancePayCallback(ctx: Context, method: "CASH" | "CHECK" | "CARD", prId: string) {
  const from = ctx.from;
  if (!from) return;

  const user = await requireFinance(BigInt(from.id));
  // Telegram can reject an acknowledgement after a slow webhook delivery. That
  // must not prevent the selected payment method from reaching its handler.
  await ctx.answerCallbackQuery().catch(() => {});

  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: { items: true, materialRequest: { select: { mrNumber: true, projectName: true } } },
  });

  if (!pr) {
    await ctx.reply("❌ Purchase request not found.");
    return;
  }

  if (!["APPROVED", "ORDERED", "COMPLETED"].includes(pr.status)) {
    await ctx.reply("❌ This purchase request is not eligible for payment.");
    return;
  }

  if (pr.paymentStatus === "PAID") {
    const paidMethod = pr.paymentMethod === "CASH" ? "💵 Cash" : pr.paymentMethod === "CHECK" ? "📝 Check" : "💳 Credit";
    await ctx.reply(`ℹ️ PR *${pr.prNumber}* has already been paid via ${paidMethod}.`, {
      parse_mode: "Markdown",
    });
    return;
  }

  const total = decimalToNumber(pr.grandTotal);
  const totals = calculateWithholdingTotals([pr], method);
  if (method === "CHECK") {
    await upsertDraft(
      BigInt(from.id),
      "awaiting_check_reference",
      {
        prId: pr.id,
        method: "CHECK",
        prNumber: pr.prNumber,
        total,
      },
      user.id,
      "finance"
    );

    await ctx.reply(
      `📝 <b>Check Payment for ${esc(pr.prNumber)}</b>\n\n` +
      `📁 Project: <b>${esc(pr.materialRequest?.projectName || "—")}</b>\n` +
      `🎯 Supplier: <b>${esc(pr.supplierName)}</b>\n` +
      `Invoice Total: <b>ETB ${formatMoney(totals.grossAmount)}</b>\n` +
      `${withholdingLabel(method)}: <b>ETB ${formatMoney(totals.withholdingAmount)}</b>\n` +
      `Net Payment: <b>ETB ${formatMoney(totals.netAmount)}</b>\n\n` +
      `Please enter the <b>Check Number</b> or <b>Bank Reference Number</b>:\n` +
      `<i>(or type /skip if there is no reference)</i>`,
      {
        parse_mode: "HTML",
        reply_markup: cancelKeyboard(),
      }
    );
    return;
  }

  const methodLabel = method === "CASH" ? "💵 Cash" : "💳 Credit";
  await ctx.reply(
    `${methodLabel} <b>Payment Confirmation</b>\n\n` +
    `PR No.: <b>${esc(pr.prNumber)}</b>\n` +
    `📁 Project: <b>${esc(pr.materialRequest?.projectName || "—")}</b>\n` +
    `🎯 Supplier: <b>${esc(pr.supplierName)}</b>\n` +
    `Invoice Total: <b>ETB ${formatMoney(totals.grossAmount)}</b>\n` +
    `Withholding (3% before VAT): <b>ETB ${formatMoney(totals.withholdingAmount)}</b>\n` +
    `Net Payment: <b>ETB ${formatMoney(totals.netAmount)}</b>\n\n` +
    `Confirm that this purchase was paid via <b>${methodLabel}</b>.`,
    {
      parse_mode: "HTML",
      reply_markup: financeConfirmPaymentKeyboard(prId, method),
    }
  );
}

export async function handleFinanceConfirmPayment(
  ctx: Context,
  method: "CASH" | "CHECK" | "CARD",
  prId: string,
  reference?: string
) {
  const from = ctx.from;
  if (!from) return;

  const user = await requireFinance(BigInt(from.id));
  if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});

  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: { items: true, materialRequest: { select: { mrNumber: true, projectName: true, id: true } } },
  });

  if (!pr) {
    await ctx.reply("❌ Purchase request not found.");
    return;
  }

  if (pr.paymentStatus === "PAID") {
    await ctx.reply(`ℹ️ PR *${pr.prNumber}* is already recorded as Paid.`, { parse_mode: "Markdown" });
    return;
  }

  const total = decimalToNumber(pr.grandTotal);
  const totals = calculateWithholdingTotals([pr], method);
  let paymentReference = reference?.trim() || undefined;
  if (method === "CHECK" && !paymentReference) {
    const draft = await getDraft(BigInt(from.id));
    const data = getDraftData(draft);
    if (data.prId === prId && data.method === "CHECK") paymentReference = data.paymentReference?.trim() || undefined;
  }

  const now = new Date();
  const paymentOrder = await prisma.$transaction(async (tx) => {
    const current = await tx.purchaseRequest.findUnique({
      where: { id: prId },
      select: { paymentStatus: true, status: true },
    });
    if (!current || current.paymentStatus !== "UNPAID" || !["APPROVED", "ORDERED", "COMPLETED"].includes(current.status)) throw new Error("PAYMENT_CONFLICT");
    const order = await createPaymentOrder(tx, {
      method,
      supplierName: pr.supplierName,
      total: totals.grossAmount,
      withholdingAmount: totals.withholdingAmount,
      netAmount: totals.netAmount,
      paymentReference: paymentReference ?? null,
      createdById: user.id,
    });
    const updateResult = await tx.purchaseRequest.updateMany({
      where: { id: prId, paymentStatus: "UNPAID", status: { in: ["APPROVED", "ORDERED", "COMPLETED"] } },
      data: {
        paymentStatus: "PAID",
        paymentMethod: method,
        paidAt: now,
        paidById: user.id,
        paymentReference: paymentReference ?? null,
        paymentOrderNumber: order.orderNumber,
        withholdingAmount: totals.withholdingAmount,
        netPaymentAmount: totals.netAmount,
      },
    });
    if (updateResult.count !== 1) throw new Error("PAYMENT_CONFLICT");
    const updatedPr = await tx.purchaseRequest.findUniqueOrThrow({
      where: { id: prId },
      include: {
        items: true,
        purchaser: true,
        approvedBy: true,
        paidBy: true,
        materialRequest: { include: { requestedBy: true, items: true } },
      },
    });
    return { orderNumber: order.orderNumber, withholdingAmount: totals.withholdingAmount, netAmount: totals.netAmount, updatedPr };
  }, { isolationLevel: "Serializable" });
  const updatedPr = paymentOrder.updatedPr;

  await clearDraft(BigInt(from.id));

  const methodText = method === "CASH" ? "💵 Cash" : method === "CHECK" ? "📝 Check" : "💳 Credit";
  const refText = paymentReference ? ` (Ref: <code>${esc(paymentReference)}</code>)` : "";
  await ctx.reply(
    `✅ <b>Payment Recorded Successfully!</b>\n\n` +
    `PR No.: <b>${esc(pr.prNumber)}</b>\n` +
    `Invoice Total: <b>ETB ${formatMoney(total)}</b>\n` +
    `${withholdingLabel(method)}: <b>ETB ${formatMoney(paymentOrder.withholdingAmount)}</b>\n` +
    `Net Payment: <b>ETB ${formatMoney(paymentOrder.netAmount)}</b>\n` +
    `Method: <b>${methodText}</b>${refText}\n` +
    `Payment Order: <b>${esc(paymentOrder.orderNumber)}</b>\n` +
    `Date: ${formatDate(now)}\n\n` +
    `Purchaser and Administrators have been notified.`,
    {
      parse_mode: "HTML",
      reply_markup: paymentReceiptKeyboard(paymentOrder.orderNumber),
    }
  );
  await ctx.reply("Finance menu:", { reply_markup: mainMenuKeyboard(user) });

  await upsertPurchaseRequestRows(updatedPr as any).catch((error) => {
    console.error("Failed to sync PR payment statuses to Google Sheets:", error);
  });

  // Notify Purchaser and Admin
  await notifyPaymentCompleted(prId, user.id).catch(console.error);
}

export async function handleFinanceDraftMessage(ctx: Context, text: string) {
  const from = ctx.from;
  if (!from) return;

  const draft = await getDraft(BigInt(from.id));
  if (!draft) return;
  const draftData = getDraftData(draft);
  const batchPrIds = (draftData as any)._financeBatchSelectedPrIds as string[] | undefined;
  const prId = draftData?.prId;
  const method = (draftData?.method || "CHECK") as "CASH" | "CHECK" | "CARD";

  if (text.trim() === "❌ Cancel" || text.trim().toLowerCase() === "/cancel") {
    await clearDraft(BigInt(from.id));
    const user = await requireFinance(BigInt(from.id));
    await ctx.reply("❌ Payment cancelled.", { reply_markup: mainMenuKeyboard(user) });
    return;
  }

  if (batchPrIds) {
    if (draft.step === "awaiting_batch_payment_confirmation") {
      await ctx.reply("Use Confirm Batch Payment or Cancel to continue.");
      return;
    }
    if (draft.step !== "awaiting_batch_check_reference") {
      await ctx.reply("Use the payment buttons to continue this supplier payment.");
      return;
    }
    const paymentReference = text.trim().toLowerCase() === "/skip" ? "" : text.trim();
    const selectedPrs = await getBatchPaymentPrs(batchPrIds);
    if (selectedPrs.length === 0) {
      await clearDraft(BigInt(from.id));
      await ctx.reply("❌ None of these PRs are still awaiting payment. Reopen Pending Payments.");
      return;
    }
    await upsertDraft(
      BigInt(from.id),
      "awaiting_batch_payment_confirmation",
      { ...draftData, paymentReference },
      draft.userId ?? undefined,
      "finance"
    );
    const totals = calculateWithholdingTotals(selectedPrs, "CHECK");
    await ctx.reply(
      `📝 <b>Confirm one check payment</b>\nSupplier: <b>${esc((draftData as any)._financeBatchSupplierName)}</b>\n` +
      `PRs: ${selectedPrs.map((pr) => esc(pr.prNumber)).join(", ")}\n` +
      `Invoice Total: <b>ETB ${formatMoney(totals.grossAmount)}</b>\n` +
      `Withholding (3% before VAT): <b>ETB ${formatMoney(totals.withholdingAmount)}</b>\n` +
      `Net Payment: <b>ETB ${formatMoney(totals.netAmount)}</b>\n` +
      `Reference: <b>${paymentReference ? esc(paymentReference) : "Not provided"}</b>\n\n` +
      `Confirm to mark all selected PRs Paid.`,
      { parse_mode: "HTML", reply_markup: financeBatchConfirmKeyboard("CHECK") }
    );
    return;
  }

  if (!prId) {
    await clearDraft(BigInt(from.id));
    return;
  }

  if (draft.step === "awaiting_payment_confirmation") {
    await ctx.reply("Use the Confirm Payment or Cancel button to continue.");
    return;
  }

  const paymentReference = text.trim().toLowerCase() === "/skip" ? "" : text.trim();
  await upsertDraft(
    BigInt(from.id),
    "awaiting_payment_confirmation",
    { ...draftData, paymentReference },
    draft.userId ?? undefined,
    "finance"
  );
  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: { materialRequest: { select: { projectName: true } } },
  });
  if (!pr) {
    await clearDraft(BigInt(from.id));
    await ctx.reply("❌ Purchase request not found. Please reopen Pending Payments.");
    return;
  }
  const totals = calculateWithholdingTotals([pr], "CHECK");
  const referenceText = paymentReference ? `\nReference: <b>${esc(paymentReference)}</b>` : "\nReference: <i>Not provided</i>";
  await ctx.reply(
    `📝 <b>Confirm Check Payment</b>\n\n` +
      `PR No.: <b>${esc(pr.prNumber)}</b>\n` +
      `Project: <b>${esc(pr.materialRequest.projectName)}</b>\n` +
      `Invoice Total: <b>ETB ${formatMoney(totals.grossAmount)}</b>\n` +
      `Withholding (3% before VAT): <b>ETB ${formatMoney(totals.withholdingAmount)}</b>\n` +
      `Net Payment: <b>ETB ${formatMoney(totals.netAmount)}</b>${referenceText}\n\n` +
      `Confirm to record this payment as Paid.`,
    { parse_mode: "HTML", reply_markup: financeConfirmPaymentKeyboard(prId, "CHECK") }
  );
}

export async function handleDownloadPaymentReceipt(ctx: Context, prId: string) {
  const from = ctx.from;
  if (!from) return;
  const user = await requireUser(BigInt(from.id));
  if (!hasRole(user, "FINANCE", "ADMINISTRATOR", "VIEWER", "PURCHASER")) {
    await ctx.answerCallbackQuery({ text: "Access denied" }).catch(() => {});
    return;
  }
  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: {
      items: true,
      paidBy: true,
      materialRequest: { include: { requestedBy: true, items: true } },
    },
  });
  if (!pr || pr.paymentStatus !== "PAID") {
    await ctx.answerCallbackQuery({ text: "Paid receipt not found" }).catch(() => {});
    await ctx.reply("❌ A receipt is available after the payment is recorded as Paid.");
    return;
  }
  await ctx.answerCallbackQuery({ text: "Preparing receipt…" }).catch(() => {});
  const pdf = await generatePaymentReceiptPdf(pr);
  await ctx.replyWithDocument(new InputFile(pdf, `${pr.prNumber}-payment-receipt.pdf`), {
    caption: `🧾 Payment receipt for ${pr.prNumber}`,
  });
}

export async function handleDownloadPaymentOrderReceipt(ctx: Context, orderNumber: string) {
  const from = ctx.from;
  if (!from) return;
  const user = await requireUser(BigInt(from.id));
  if (!hasRole(user, "FINANCE", "ADMINISTRATOR", "VIEWER", "PURCHASER")) {
    await ctx.answerCallbackQuery({ text: "Access denied" }).catch(() => {});
    return;
  }
  const order = await prisma.paymentOrder.findUnique({
    where: { orderNumber },
    include: { createdBy: true },
  });
  const prs = await prisma.purchaseRequest.findMany({
    where: { paymentOrderNumber: orderNumber, paymentStatus: "PAID" },
    include: {
      items: true,
      paidBy: true,
      materialRequest: { include: { requestedBy: true, items: true } },
    },
    orderBy: { prNumber: "asc" },
  });
  if (!order || prs.length === 0) {
    await ctx.answerCallbackQuery({ text: "Payment order receipt not found" }).catch(() => {});
    await ctx.reply("❌ No paid PRs were found for this payment order.");
    return;
  }
  await ctx.answerCallbackQuery({ text: "Preparing payment order receipt…" }).catch(() => {});
  const pdf = await generatePaymentOrderReceiptPdf(order, prs);
  await ctx.replyWithDocument(new InputFile(pdf, `${order.orderNumber}-payment-receipt.pdf`), {
    caption: `🧾 Payment Order receipt ${order.orderNumber} · ${prs.length} PR(s)`,
  });
}
