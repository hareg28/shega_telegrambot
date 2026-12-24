import { InputFile, InlineKeyboard, type Context } from "grammy";
import prisma from "@/lib/prisma";
import { requireFinance, hasRole, requireUser } from "@/lib/auth";
import { formatPrDetails, formatPrListItem } from "../formatters";
import {
  mainMenuKeyboard,
  cancelKeyboard,
  financePaymentActionKeyboard,
  financeConfirmPaymentKeyboard,
  paymentReceiptKeyboard,
} from "../keyboards";
import {
  setDraftStep,
  clearDraft,
  upsertDraft,
  getDraft,
  getDraftData,
} from "../drafts";
import { decimalToNumber, formatMoney, formatDate } from "@/lib/calculations";
import { notifyPaymentCompleted } from "@/lib/notifications";
import { upsertPurchaseRequestRows } from "@/lib/google-sheets";
import { generatePaymentReceiptPdf } from "@/lib/export/pdf";

function esc(str: string | null | undefined): string {
  if (!str) return "";
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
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
    take: 15,
  });

  if (pendingPrs.length === 0) {
    await ctx.reply("✅ <b>No pending payments!</b>\n\nAll approved purchase requests have been paid.", {
      parse_mode: "HTML",
      reply_markup: mainMenuKeyboard(user),
    });
    return;
  }

  await ctx.reply(`💳 <b>Pending Payments (${pendingPrs.length}):</b>\n\nPlease select a payment action for each purchase:`, {
    parse_mode: "HTML",
  });

  for (const pr of pendingPrs) {
    const total = decimalToNumber(pr.grandTotal);
    const text =
      `${formatPrDetails(pr)}\n\n` +
      `Choose how this payment was made:`;

    await ctx.reply(text, {
      parse_mode: "HTML",
      reply_markup: financePaymentActionKeyboard(pr.id, total),
    });
  }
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

  const paidPrs = await prisma.purchaseRequest.findMany({
    where: { paymentStatus: "PAID" },
    include: {
      items: true,
      purchaser: true,
      paidBy: true,
      materialRequest: {
        include: { requestedBy: true },
      },
    },
    orderBy: { paidAt: "desc" },
    take: 15,
  });

  if (paidPrs.length === 0) {
    await ctx.reply("📜 No paid purchases found yet.", {
      reply_markup: mainMenuKeyboard(user),
    });
    return;
  }

  await ctx.reply(`📜 <b>Payment History (Last ${paidPrs.length}):</b>`, { parse_mode: "HTML" });

  for (const pr of paidPrs) {
    await ctx.reply(formatPrDetails(pr), {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard()
        .text("🧾 Download Receipt", `payment_receipt:${pr.id}`)
        .row()
        .text("📋 View Details", `pr_view:${pr.id}`),
    });
  }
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
    include: { materialRequest: { select: { mrNumber: true, projectName: true } } },
  });

  if (!pr) {
    await ctx.reply("❌ Purchase request not found.");
    return;
  }

  if (pr.paymentStatus === "PAID") {
    const paidMethod = pr.paymentMethod === "CASH" ? "💵 Cash" : pr.paymentMethod === "CHECK" ? "📝 Check" : "💳 Credit (Loan)";
    await ctx.reply(`ℹ️ PR *${pr.prNumber}* has already been paid via ${paidMethod}.`, {
      parse_mode: "Markdown",
    });
    return;
  }

  const total = decimalToNumber(pr.grandTotal);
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
      `💰 Amount: <b>ETB ${formatMoney(total)}</b>\n\n` +
      `Please enter the <b>Check Number</b> or <b>Bank Reference Number</b>:\n` +
      `<i>(or type /skip if there is no reference)</i>`,
      {
        parse_mode: "HTML",
        reply_markup: cancelKeyboard(),
      }
    );
    return;
  }

  const methodLabel = method === "CASH" ? "💵 Cash" : "💳 Credit (Loan)";
  await ctx.reply(
    `${methodLabel} <b>Payment Confirmation</b>\n\n` +
    `PR No.: <b>${esc(pr.prNumber)}</b>\n` +
    `📁 Project: <b>${esc(pr.materialRequest?.projectName || "—")}</b>\n` +
    `🎯 Supplier: <b>${esc(pr.supplierName)}</b>\n` +
    `💰 Total: <b>ETB ${formatMoney(total)}</b>\n\n` +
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
    include: { materialRequest: { select: { mrNumber: true, projectName: true, id: true } } },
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
  let paymentReference = reference?.trim() || undefined;
  if (method === "CHECK" && !paymentReference) {
    const draft = await getDraft(BigInt(from.id));
    const data = getDraftData(draft);
    if (data.prId === prId && data.method === "CHECK") paymentReference = data.paymentReference?.trim() || undefined;
  }

  const now = new Date();
  const updatedPr = await prisma.purchaseRequest.update({
    where: { id: prId },
    data: {
      paymentStatus: "PAID",
      paymentMethod: method,
      paidAt: now,
      paidById: user.id,
      paymentReference: paymentReference ?? null,
    },
    include: {
      items: true,
      purchaser: true,
      approvedBy: true,
      paidBy: true,
      materialRequest: { include: { requestedBy: true, items: true } },
    },
  });

  await clearDraft(BigInt(from.id));

  const methodText = method === "CASH" ? "💵 Cash" : method === "CHECK" ? "📝 Check" : "💳 Credit (Loan)";
  const refText = paymentReference ? ` (Ref: <code>${esc(paymentReference)}</code>)` : "";
  await ctx.reply(
    `✅ <b>Payment Recorded Successfully!</b>\n\n` +
    `PR No.: <b>${esc(pr.prNumber)}</b>\n` +
    `Amount: <b>ETB ${formatMoney(total)}</b>\n` +
    `Method: <b>${methodText}</b>${refText}\n` +
    `Date: ${formatDate(now)}\n\n` +
    `Purchaser and Administrators have been notified.`,
    {
      parse_mode: "HTML",
      reply_markup: paymentReceiptKeyboard(prId),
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
  const prId = draftData?.prId;
  const method = (draftData?.method || "CHECK") as "CASH" | "CHECK" | "CARD";

  if (!prId) {
    await clearDraft(BigInt(from.id));
    return;
  }

  if (text.trim() === "❌ Cancel" || text.trim().toLowerCase() === "/cancel") {
    await clearDraft(BigInt(from.id));
    const user = await requireFinance(BigInt(from.id));
    await ctx.reply("❌ Payment cancelled.", { reply_markup: mainMenuKeyboard(user) });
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
  const referenceText = paymentReference ? `\nReference: <b>${esc(paymentReference)}</b>` : "\nReference: <i>Not provided</i>";
  await ctx.reply(
    `📝 <b>Confirm Check Payment</b>\n\n` +
      `PR No.: <b>${esc(pr.prNumber)}</b>\n` +
      `Project: <b>${esc(pr.materialRequest.projectName)}</b>\n` +
      `Amount: <b>ETB ${formatMoney(pr.grandTotal)}</b>${referenceText}\n\n` +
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
