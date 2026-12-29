import type { Context } from "grammy";
import { InlineKeyboard } from "grammy";
import { requireUser, hasRole } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { formatDate, formatMoney, decimalToNumber } from "@/lib/calculations";
import { mainMenuKeyboard } from "../keyboards";

function escapeMd(str: string | null | undefined): string {
  if (!str) return "";
  return str.replace(/[_*`\[]/g, "\\$&");
}

function escapeHtml(value: string | null | undefined): string {
  return (value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function getPurchaseStatusLabel(status: string): string {
  switch (status) {
    case "DRAFT": return "📝 Draft";
    case "PENDING_APPROVAL": return "⏳ Pending Approval";
    case "APPROVED": return "✅ Approved";
    case "REJECTED": return "❌ Rejected";
    case "ORDERED": return "💳 Purchased";
    case "COMPLETED": return "🎉 Completed";
    case "CANCELLED": return "🚫 Cancelled";
    default: return status;
  }
}

function purchaseStatusUpdateKeyboard(prId: string, status: string): InlineKeyboard | undefined {
  if (status === "APPROVED") {
    return new InlineKeyboard()
      .text("💵 Pay with Petty Cash", `delivery_petty_cash:${prId}`)
      .row()
      .text("💳 Mark Purchased", `delivery_purchased:${prId}`);
  }
  if (status === "ORDERED") {
    return new InlineKeyboard().text("✅ Mark Completed", `delivery_completed:${prId}`);
  }
  return undefined;
}

export async function handleDeliveryPettyCashCallback(ctx: Context, prId: string) {
  const from = ctx.from;
  if (!from) return;
  const user = await requireUser(BigInt(from.id));
  if (!hasRole(user, "PURCHASER", "ADMINISTRATOR")) {
    await ctx.answerCallbackQuery({ text: "Access denied" });
    return;
  }

  const { payPurchaseRequestWithPettyCash } = await import("@/lib/purchase-request");
  try {
    const result = await payPurchaseRequestWithPettyCash(prId, user.id, user.role === "ADMINISTRATOR");
    await ctx.answerCallbackQuery({ text: "Recorded under petty cash" });
    await ctx.reply(
      `✅ <b>Paid from petty cash</b>\n` +
      `POI No.: <b>${result.order.poiNumber}</b>\n` +
      `PR No.: <b>${result.purchase?.prNumber ?? "—"}</b>\n` +
      `Total with VAT: <b>ETB ${formatMoney(result.amount)}</b>\n` +
      `Withholding (${result.purchase?.subtotal && Number(result.purchase.subtotal) >= 20000 ? "3%" : "0%"} before VAT): <b>ETB ${formatMoney(result.withholdingAmount)}</b>\n` +
      `Net Payment: <b>ETB ${formatMoney(result.netPaymentAmount)}</b>\n` +
      `POI Total: <b>ETB ${formatMoney(Number(result.order.total))} / ETB 50,000.00</b>\n` +
      `Remaining: <b>ETB ${formatMoney(Math.max(0, result.pettyCashLimit - Number(result.order.total)))}</b>`,
      { parse_mode: "HTML" }
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "PETTY_CASH_LIMIT") {
      await ctx.answerCallbackQuery({ text: "Petty cash limit reached" }).catch(() => {});
      await ctx.reply("❌ The purchaser's petty cash POI has reached its ETB 50,000 limit. This PR remains Unpaid and is available for Finance to pay.");
      return;
    }
    if (code === "NOT_OWNER") {
      await ctx.answerCallbackQuery({ text: "This PR belongs to another purchaser" }).catch(() => {});
      return;
    }
    if (code === "INVALID_STATUS") {
      await ctx.answerCallbackQuery({ text: "PR is not approved or is already paid" }).catch(() => {});
      await ctx.reply("❌ Only an unpaid approved PR can be recorded in petty cash.");
      return;
    }
    if (code === "PETTY_CASH_NOT_REQUESTED") {
      await ctx.answerCallbackQuery({ text: "This PR requested Finance payment" }).catch(() => {});
      await ctx.reply("❌ This PR requested payment by Finance. Petty cash is available only when Cash was selected in the request.");
      return;
    }
    console.error("Petty cash payment failed:", error);
    await ctx.answerCallbackQuery({ text: "Failed to record petty cash" }).catch(() => {});
    await ctx.reply("❌ Could not record this petty cash payment. Please try again.");
  }
}

export async function handlePettyCashOrders(ctx: Context) {
  const from = ctx.from;
  if (!from) return;
  const user = await requireUser(BigInt(from.id));
  if (!hasRole(user, "PURCHASER", "ADMINISTRATOR")) {
    await ctx.reply("❌ Access denied.");
    return;
  }
  const orders = await prisma.pettyCashOrder.findMany({
    where: user.role === "PURCHASER" ? { purchaserId: user.id } : undefined,
    include: {
      purchaser: true,
      purchaseRequests: { include: { materialRequest: { select: { projectName: true } } }, orderBy: { createdAt: "asc" } },
    },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  const eligiblePrs = await prisma.purchaseRequest.findMany({
    where: {
      ...(user.role === "PURCHASER" ? { purchaserId: user.id } : {}),
      status: { in: ["PENDING_APPROVAL", "APPROVED"] },
      paymentStatus: "UNPAID",
      requestedPaymentMethod: "CASH",
    },
    include: { materialRequest: { select: { projectName: true, mrNumber: true } } },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  if (orders.length === 0 && eligiblePrs.length === 0) {
    await ctx.reply(
      "🧾 No petty cash orders yet. Approved unpaid PRs submitted with Cash will appear here so you can record them under a POI.",
      { reply_markup: mainMenuKeyboard(user) }
    );
    return;
  }
  if (eligiblePrs.length > 0) {
    await ctx.reply(
      `💵 <b>Cash PRs (${eligiblePrs.length})</b>\n` +
      `Approved PRs can be recorded here. PRs awaiting approval are shown without a payment button.`,
      { parse_mode: "HTML" }
    );
    for (const pr of eligiblePrs) {
      const prText =
        `📄 <b>${escapeHtml(pr.prNumber)}</b> — ${escapeHtml(pr.materialRequest.projectName)}\n` +
        `MR: <b>${escapeHtml(pr.materialRequest.mrNumber)}</b>\n` +
        `Amount: <b>ETB ${formatMoney(Number(pr.grandTotal))}</b>`;
      if (pr.status === "APPROVED") {
        await ctx.reply(prText, {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard().text("💵 Record Petty Cash", `delivery_petty_cash:${pr.id}`),
        });
      } else {
        await ctx.reply(`${prText}\nStatus: ⏳ Waiting for approval`, { parse_mode: "HTML" });
      }
    }
  }
  if (orders.length === 0) return;
  await ctx.reply(`🧾 <b>Petty Cash Payment Orders (${orders.length})</b>`, { parse_mode: "HTML" });
  for (const order of orders) {
    const prLines = order.purchaseRequests.map((pr) =>
      `• <b>${escapeHtml(pr.prNumber)}</b> — ${escapeHtml(pr.materialRequest.projectName)} — ETB ${formatMoney(Number(pr.grandTotal))}`
    ).join("\n");
    await ctx.reply(
      `💵 <b>Petty Cash Payment Order</b>\n` +
      `POI No.: <b>${escapeHtml(order.poiNumber)}</b>\n` +
      `Purchaser: <b>${escapeHtml(order.purchaser.fullName)}</b>\n` +
      `${prLines}\n\n` +
      `Total: <b>ETB ${formatMoney(Number(order.total))}</b>\n` +
      `Remaining: <b>ETB ${formatMoney(Math.max(0, 50_000 - Number(order.total)))}</b>`,
      { parse_mode: "HTML" }
    );
  }
}

export async function handleDeliveryTracking(ctx: Context) {
  const from = ctx.from;
  if (!from) return;

  const user = await requireUser(BigInt(from.id));
  if (!hasRole(user, "PURCHASER", "ADMINISTRATOR", "VIEWER")) {
    await ctx.reply("❌ Access denied.");
    return;
  }

  // Purchasers see their own PRs; Admins/Viewers see all
  const whereClause =
    user.role === "PURCHASER"
      ? { purchaserId: user.id }
      : {};

  const prs = await prisma.purchaseRequest.findMany({
    where: {
      ...whereClause,
      status: { in: ["APPROVED", "ORDERED", "COMPLETED"] },
    },
    include: {
      materialRequest: true,
      purchaser: true,
    },
    orderBy: { updatedAt: "desc" },
    take: 15,
  });

  if (prs.length === 0) {
    await ctx.reply("📭 No approved, purchased, or completed purchase requests to track yet.", {
      reply_markup: mainMenuKeyboard(user),
    });
    return;
  }

  await ctx.reply(`🚚 *Purchase & Delivery Tracking* — ${prs.length} record(s)`, {
    parse_mode: "Markdown",
  });

  for (const pr of prs) {
    const mr = pr.materialRequest;
    let text = `📄 *${pr.prNumber}*\n`;
    text += `└ MR: ${mr.mrNumber} — ${escapeMd(mr.projectName)}\n`;
    text += `└ Supplier: ${escapeMd(pr.supplierName)}\n`;
    text += `└ Grand Total: ETB ${formatMoney(decimalToNumber(pr.grandTotal))}\n`;
    text += `└ Status: ${getPurchaseStatusLabel(pr.status)}\n`;
    text += `└ Expected Delivery: ${(pr as any).expectedDeliveryDate ? formatDate((pr as any).expectedDeliveryDate) : "—"}\n`;
    text += `└ Actual Delivery: ${pr.actualDeliveryDate ? formatDate(pr.actualDeliveryDate) : "—"}\n`;
    if ((pr as any).deliveryRemarks) {
      text += `└ Remarks: ${escapeMd((pr as any).deliveryRemarks)}\n`;
    }

    const canUpdate = hasRole(user, "PURCHASER", "ADMINISTRATOR");
    await ctx.reply(text, {
      parse_mode: "Markdown",
      reply_markup:
        canUpdate
          ? purchaseStatusUpdateKeyboard(pr.id, pr.status)
          : undefined,
    });
  }
}

export async function handleDeliveryPurchasedCallback(ctx: Context, prId: string) {
  const from = ctx.from;
  if (!from) return;

  const user = await requireUser(BigInt(from.id));
  if (!hasRole(user, "PURCHASER", "ADMINISTRATOR")) {
    await ctx.answerCallbackQuery({ text: "Access denied" });
    return;
  }

  const { markPurchaseRequestAsPurchased } = await import("@/lib/purchase-request");

  try {
    const pr = await markPurchaseRequestAsPurchased(prId, user.id);
    await ctx.answerCallbackQuery({ text: "Marked as Purchased" });
    if (pr) {
      await ctx.reply(
        `💳 *${pr.prNumber}* marked as *Purchased*.\nSupabase and Google Sheets updated successfully.`,
        { parse_mode: "Markdown" }
      );
    }
  } catch (err) {
    console.error("Mark purchased callback error:", err);
    await ctx.answerCallbackQuery({ text: "Failed to update" });
    await ctx.reply("❌ Failed to update status. Please try again.");
  }
}

export async function handleDeliveryCompletedCallback(ctx: Context, prId: string) {
  const from = ctx.from;
  if (!from) return;

  const user = await requireUser(BigInt(from.id));
  if (!hasRole(user, "PURCHASER", "ADMINISTRATOR")) {
    await ctx.answerCallbackQuery({ text: "Access denied" });
    return;
  }

  const { markPurchaseRequestAsCompleted } = await import("@/lib/purchase-request");

  try {
    const pr = await markPurchaseRequestAsCompleted(prId, user.id);
    await ctx.answerCallbackQuery({ text: "Marked as Completed" });
    if (pr) {
      await ctx.reply(
        `✅ *${pr.prNumber}* marked as *Completed*.\nSupabase, Google Sheets, and Price History updated successfully.`,
        { parse_mode: "Markdown" }
      );
    }
  } catch (err) {
    console.error("Mark completed callback error:", err);
    await ctx.answerCallbackQuery({ text: "Failed to update" });
    await ctx.reply("❌ Failed to update status. Please try again.");
  }
}

// Legacy callbacks kept for compatibility
export async function handleDeliveryDeliveredCallback(ctx: Context, prId: string) {
  await handleDeliveryCompletedCallback(ctx, prId);
}

export async function handleDeliveryDelayedCallback(ctx: Context, prId: string) {
  const from = ctx.from;
  if (!from) return;

  const user = await requireUser(BigInt(from.id));
  if (!hasRole(user, "PURCHASER", "ADMINISTRATOR")) {
    await ctx.answerCallbackQuery({ text: "Access denied" });
    return;
  }

  const pr = await prisma.purchaseRequest.findUnique({ where: { id: prId } });
  if (!pr) {
    await ctx.answerCallbackQuery({ text: "Not found" });
    return;
  }

  await prisma.purchaseRequest.update({
    where: { id: prId },
    data: { deliveryStatus: "DELAYED" },
  });

  await ctx.answerCallbackQuery({ text: "⚠️ Marked as Delayed" });
  await ctx.reply(
    `⚠️ *${pr.prNumber}* marked as *Delayed*.\nContact the supplier to reschedule.`,
    { parse_mode: "Markdown" }
  );
}
