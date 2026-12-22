import { Bot, InlineKeyboard } from "grammy";
import prisma from "./prisma";
import { getAdminTelegramIds, getNotificationGroupChatId } from "./config";
import {
  formatDate,
  formatMoney,
  decimalToNumber,
  statusLabel,
  getRequesterDisplayName,
  roundMoney,
} from "./calculations";
import { getCompanyName } from "./config";

let notifyBot: Bot | null = null;

function getBot(): Bot {
  if (notifyBot) return notifyBot;
  const token = process.env.BOT_TOKEN;
  if (!token) throw new Error("BOT_TOKEN is not configured");
  notifyBot = new Bot(token);
  return notifyBot;
}

function esc(str: string | null | undefined): string {
  if (!str) return "";
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function cleanMrNumber(mrNumber: string): string {
  return mrNumber.replace(/^MR-/i, "");
}

function cleanPrNumber(prNumber: string): string {
  return prNumber.replace(/^PR-/i, "");
}

function splitBoqItem(itemName: string) {
  const match = itemName.match(/^\[([^\]]+)\]\s*(.*)$/);
  return match
    ? { section: match[1].trim(), name: match[2].trim() }
    : { section: "", name: itemName };
}

function appendGroupedItems<T extends { itemName: string; quantity: unknown; unit: string }>(
  text: string,
  items: T[],
  fallbackSection: string,
  renderItem: (item: T, index: number, name: string) => string
) {
  const sections = new Map<string, T[]>();
  items.forEach((item) => {
    const { section } = splitBoqItem(item.itemName);
    const name = section || fallbackSection;
    if (!sections.has(name)) sections.set(name, []);
    sections.get(name)!.push(item);
  });
  for (const [section, sectionItems] of sections) {
    text += `📦 <b>BOQ — ${esc(section)}</b>\n\n`;
    sectionItems.forEach((item, index) => {
      text += renderItem(item, index, splitBoqItem(item.itemName).name);
    });
    text += "\n";
  }
  return text;
}

async function getUsersByRole(role: "ADMINISTRATOR" | "PURCHASER" | "REQUESTER" | "FINANCE") {
  return prisma.user.findMany({ where: { role } });
}

async function sendMessage(telegramId: bigint | number, text: string, replyMarkup?: any) {
  try {
    await getBot().api.sendMessage(Number(telegramId), text, {
      parse_mode: "HTML",
      reply_markup: replyMarkup,
    });
  } catch (err) {
    console.error(`Failed to send message to ${telegramId}:`, err);
  }
}

type GroupMessageDetails = { chatId: string; messageIds: number[] };

async function resolveNotificationGroupChatId(): Promise<bigint | null> {
  let candidate = getNotificationGroupChatId();

  if (!candidate) {
    const previous = await prisma.activityLog.findFirst({
      where: { action: "GROUP_STATUS_MESSAGE" },
      orderBy: { createdAt: "desc" },
    });
    const chatId = (previous?.details as GroupMessageDetails | null)?.chatId;
    if (chatId && /^-?\d+$/.test(chatId)) {
      candidate = BigInt(chatId);
    }
  }

  if (!candidate) return null;

  // If Telegram upgraded the group to a supergroup, follow the recorded migration.
  const migration = await prisma.activityLog.findFirst({
    where: {
      action: "GROUP_CHAT_MIGRATION",
      entityType: "TelegramGroup",
      entityId: candidate.toString(),
    },
    orderBy: { createdAt: "desc" },
  });
  const newChatId = (migration?.details as { toChatId?: string } | null)?.toChatId;
  if (newChatId && /^-?\d+$/.test(newChatId)) {
    return BigInt(newChatId);
  }

  return candidate;
}

/**
 * Posts the initial group status and edits that same Telegram message as the
 * request progresses. The mapping is stored in ActivityLog so it survives a
 * bot restart without a new database table.
 */
async function sendGroupUpdate(entityType: "MaterialRequest" | "PurchaseRequest", entityId: string, text: string) {
  const groupId = await resolveNotificationGroupChatId();
  if (!groupId) {
    console.warn(`Group notification skipped for ${entityType} ${entityId}: TELEGRAM_NOTIFICATION_GROUP_ID is not configured`);
    return;
  }
  // Telegram caps a message at 4,096 characters. Split between complete lines so
  // large requests retain all item details and valid HTML formatting.
  const lines = text.split("\n");
  const chunks: string[] = [];
  let chunk = "";
  for (const line of lines) {
    const next = chunk ? `${chunk}\n${line}` : line;
    if (next.length > 3900 && chunk) {
      chunks.push(chunk);
      chunk = line;
    } else {
      chunk = next;
    }
  }
  if (chunk) chunks.push(chunk);

  const previous = await prisma.activityLog.findFirst({
    where: { action: "GROUP_STATUS_MESSAGE", entityType, entityId },
    orderBy: { createdAt: "desc" },
  });
  const previousDetails = previous?.details as GroupMessageDetails | null;
  const canEdit = previousDetails?.chatId === groupId.toString()
    && previousDetails.messageIds.length === chunks.length;

  if (canEdit) {
    try {
      await Promise.all(chunks.map((message, index) =>
        getBot().api.editMessageText(Number(groupId), previousDetails.messageIds[index], message, {
          parse_mode: "HTML",
        })
      ));
      return;
    } catch (error: any) {
      const errText = String(error?.description ?? error?.message ?? error);
      // "message is not modified" already means the saved status is correct.
      if (errText.includes("message is not modified")) return;
      // Do not post a duplicate if Telegram rate-limited or transiently errored;
      // only post a replacement if the original message was deleted/not found.
      if (!errText.includes("message to edit not found") && !errText.includes("MESSAGE_ID_INVALID")) {
        console.error("Failed to edit group status message in place:", error);
        return;
      }
      console.warn("Original group message no longer exists; posting a replacement:", errText);
    }
  }

  let activeGroupId = groupId;
  const messageIds: number[] = [];
  for (const message of chunks) {
    try {
      const sent = await getBot().api.sendMessage(Number(activeGroupId), message, { parse_mode: "HTML" });
      messageIds.push(sent.message_id);
    } catch (error: any) {
      const migratedTo = error?.parameters?.migrate_to_chat_id;
      if (migratedTo && messageIds.length === 0) {
        const oldChatIdStr = activeGroupId.toString();
        activeGroupId = BigInt(migratedTo);
        await prisma.activityLog.create({
          data: {
            action: "GROUP_CHAT_MIGRATION",
            entityType: "TelegramGroup",
            entityId: oldChatIdStr,
            details: { fromChatId: oldChatIdStr, toChatId: activeGroupId.toString() },
          },
        }).catch(console.error);
        try {
          const sent = await getBot().api.sendMessage(Number(activeGroupId), message, { parse_mode: "HTML" });
          messageIds.push(sent.message_id);
          continue;
        } catch (retryError) {
          console.error(`Failed to send group update to migrated chat ${activeGroupId}:`, retryError);
          return;
        }
      }
      console.error(`Failed to send group update to ${activeGroupId}:`, error);
      return;
    }
  }
  const details: GroupMessageDetails = { chatId: activeGroupId.toString(), messageIds };
  if (previous) {
    await prisma.activityLog.update({ where: { id: previous.id }, data: { details } });
  } else {
    await prisma.activityLog.create({
      data: { action: "GROUP_STATUS_MESSAGE", entityType, entityId, details },
    });
  }
}

async function createNotification(
  userId: string,
  message: string,
  materialRequestId?: string
) {
  await prisma.notification.create({
    data: { userId, message, materialRequestId },
  });
}

function formatMrSummaryHtml(
  mr: {
    mrNumber: string;
    projectName: string;
    projectType?: string | null;
    requestDate: Date;
    status: string;
    requesterName?: string | null;
    requestedBy: { fullName: string };
    boq?: string | null;
    items: { itemName: string; quantity: unknown; unit: string }[];
  },
  decision?: { label: "Approved By" | "Rejected By"; name?: string | null }
) {
  const company = getCompanyName();
  const boqName = mr.boq?.trim() || "Material List";
  const requester = getRequesterDisplayName(mr);

  let text = `<b>${esc(company)}</b>\n\n`;
  text += `📅 Date: <b>${formatDate(mr.requestDate)}</b>\n`;
  text += `👤 Requested By: <b>${esc(requester)}</b>\n`;
  text += `🏗 Project Type: <b>${esc(mr.projectType ?? "—")}</b>\n`;
  text += `📁 Project: <b>${esc(mr.projectName)}</b>\n`;
  text += `📄 MR No. : <b>${esc(cleanMrNumber(mr.mrNumber))}</b>\n`;
  text += `📄 PR No. : <b>—</b>\n\n`;

  text = appendGroupedItems(text, mr.items, boqName, (item, i, name) =>
    `${i + 1}. <b>${esc(name)}</b> — <b>${decimalToNumber(item.quantity as any)} ${esc(item.unit)}</b>\n`
  );

  text += `\n📌 Status: <b>${esc(statusLabel(mr.status))}</b>`;
  if (decision?.name) {
    text += `\n👤 ${decision.label}: <b>${esc(decision.name)}</b>`;
  }
  return text;
}

function formatPurchaseStatusDetails(
  mr: any,
  pr: any,
  heading: string,
  remarks?: string,
  decision?: { label: "Approved By" | "Rejected By"; name?: string | null }
): string {
  let text = `${heading}\n\n`;
  text += `<b>${esc(getCompanyName())}</b>\n\n`;
  text += `📌 Status: <b>${esc(statusLabel(pr.status))}</b>\n`;
  if (decision?.name) {
    text += `👤 ${decision.label}: <b>${esc(decision.name)}</b>\n`;
  }
  text += `📅 Date: <b>${formatDate(pr.createdAt)}</b>\n`;
  text += `📄 MR No.: <b>${esc(mr.mrNumber)}</b>\n`;
  text += `📄 PR No.: <b>${esc(pr.prNumber)}</b>\n`;
  text += `📁 Project: <b>${esc(mr.projectName)}</b>\n`;
  text += `🏗 Project Type: <b>${esc(mr.projectType ?? "—")}</b>\n`;
  text += `👤 Requested By: <b>${esc(getRequesterDisplayName(mr))}</b>\n\n`;
  text += `🎯 <b>Supplier Information</b>\n`;
  text += `Name: <b>${esc(pr.supplierName)}</b>\n`;
  text += `Phone: <b>${esc(pr.supplierPhone ?? "—")}</b>\n`;
  text += `Account: <b>${esc(pr.accountNumber ?? "—")}</b>\n\n`;
  text += `📦 <b>Purchased Materials</b>\n`;
  text = appendGroupedItems(text, pr.items, mr.boq?.trim() || "Material List", (item: any, index, name) =>
    `${index + 1}. <b>${esc(name)}</b> — <b>${decimalToNumber(item.quantity)} ${esc(item.unit)}</b> × ETB <b>${formatMoney(item.unitPrice)}</b> = ETB <b>${formatMoney(item.amount)}</b>\n`
  );
  text += `\n💰 Subtotal: <b>ETB ${formatMoney(pr.subtotal)}</b>\n`;
  text += `VAT (${esc(pr.vatStatus)}): <b>ETB ${formatMoney(pr.vatAmount)}</b>\n`;
  text += `Grand Total: <b>ETB ${formatMoney(pr.grandTotal)}</b>`;
  if (remarks) text += `\n\n📝 Reason: <b>${esc(remarks)}</b>`;
  return text;
}

export async function notifyMrSubmitted(mrId: string) {
  const mr = await prisma.materialRequest.findUnique({
    where: { id: mrId },
    include: { items: true, requestedBy: true },
  });
  if (!mr) return;

  const summary = formatMrSummaryHtml(mr);

  await createNotification(
    mr.requestedById,
    `Material Request ${mr.mrNumber} submitted`,
    mrId
  );

  const adminIds = new Set([
    ...getAdminTelegramIds().map(Number),
    ...(await getUsersByRole("ADMINISTRATOR")).map((a) => Number(a.telegramId)),
  ]);

  const adminMsg = `🔔 <b>New Material Request</b>\n\n${summary}`;
  const inlineKb = new InlineKeyboard()
    .text("✅ Approve MR", `mr_approve:${mrId}`)
    .text("❌ Reject MR", `mr_reject:${mrId}`);

  await Promise.allSettled([
    ...Array.from(adminIds).map((adminId) => sendMessage(adminId, adminMsg, inlineKb)),
    sendGroupUpdate("MaterialRequest", mr.id, `🔔 <b>Material Request Pending Approval</b>\n\n${summary}`),
  ]);
}

export async function notifyMrApproved(mrId: string) {
  const mr = await prisma.materialRequest.findUnique({
    where: { id: mrId },
    include: {
      items: true,
      requestedBy: true,
      approvalHistory: {
        where: { action: "MR_APPROVED" },
        orderBy: { createdAt: "desc" },
        take: 1,
        include: { performedBy: true },
      },
    },
  });
  if (!mr) return;

  const approvedByName = mr.approvalHistory[0]?.performedBy?.fullName;
  const summary = formatMrSummaryHtml(mr, approvedByName ? { label: "Approved By", name: approvedByName } : undefined);

  await sendMessage(
    mr.requestedBy.telegramId,
    `✅ <b>Material Request Approved</b>\n\n${summary}\n\nYour request has been approved for purchasing.`
  );
  await createNotification(
    mr.requestedById,
    `Material Request ${mr.mrNumber} approved`,
    mrId
  );

  const purchasers = await getUsersByRole("PURCHASER");
  const admins = await getUsersByRole("ADMINISTRATOR");

  const recipientMap = new Map<string, typeof purchasers[0]>();
  for (const u of [...purchasers, ...admins]) {
    recipientMap.set(u.id, u);
  }

  const msg = `🛒 <b>New Approved Material Request</b>\n\n${summary}\n\nClick the button below to start purchasing directly:`;
  const inlineKb = new InlineKeyboard().text("🛒 Start Purchase", `purchase_start:${mr.id}`);

  await Promise.allSettled([
    ...Array.from(recipientMap.values()).map(async (recipient) => {
      await sendMessage(recipient.telegramId, msg, inlineKb);
      await createNotification(
        recipient.id,
        `New approved MR ${mr.mrNumber} ready for purchasing`,
        mrId
      );
    }),
    sendGroupUpdate("MaterialRequest", mr.id, `✅ <b>Material Request Approved</b>\n\n${summary}`),
  ]);
}

export async function notifyMrRejected(mrId: string, remarks?: string) {
  const mr = await prisma.materialRequest.findUnique({
    where: { id: mrId },
    include: {
      items: true,
      requestedBy: true,
      approvalHistory: {
        where: { action: "MR_REJECTED" },
        orderBy: { createdAt: "desc" },
        take: 1,
        include: { performedBy: true },
      },
    },
  });
  if (!mr) return;

  const rejectedByName = mr.approvalHistory[0]?.performedBy?.fullName;
  const summary = formatMrSummaryHtml(mr, rejectedByName ? { label: "Rejected By", name: rejectedByName } : undefined);
  let msg = `❌ <b>Material Request Rejected</b>\n\n${summary}`;
  if (remarks) msg += `\n\n📝 Reason: <b>${esc(remarks)}</b>`;

  await sendMessage(mr.requestedBy.telegramId, msg);
  await createNotification(
    mr.requestedById,
    `Material Request ${mr.mrNumber} rejected`,
    mrId
  );
  await sendGroupUpdate("MaterialRequest", mr.id, msg);
}

export async function notifyPurchaseSubmitted(mrId: string, prId: string) {
  const mr = await prisma.materialRequest.findUnique({
    where: { id: mrId },
    include: { requestedBy: true, items: true },
  });
  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: { purchaser: true, items: true },
  });
  if (!mr || !pr) return;

  const company = getCompanyName();
  const boqName = mr.boq?.trim() || "Material List";
  const requester = getRequesterDisplayName(mr);

  // Find who approved the MR (Site Engineer)
  const approvals = await prisma.approvalHistory.findMany({
    where: { materialRequestId: mrId, action: "MR_APPROVED" },
    include: { performedBy: true },
  });
  const siteEngineer = approvals[0]?.performedBy?.fullName || "—";

  let summary = `<b>${esc(company)}</b>\n\n`;
  summary += `📅 Date: <b>${formatDate(mr.requestDate)}</b>\n`;
  summary += `👤 Requested By: <b>${esc(requester)}</b>\n`;
  summary += `🏗 Project Type: <b>${esc(mr.projectType ?? "—")}</b>\n`;
  summary += `📁 Project: <b>${esc(mr.projectName)}</b>\n`;
  summary += `📄 MR No. : <b>${esc(cleanMrNumber(mr.mrNumber))}</b>\n`;
  summary += `📄 PR No. : <b>${esc(cleanPrNumber(pr.prNumber))}</b>\n\n`;

  summary += `🎯 <b>Supplier Information</b>\n`;
  summary += `👤 Name: <b>${esc(pr.supplierName)}</b>\n`;
  summary += `📞 Phone No.: <b>${esc(pr.supplierPhone ?? "—")}</b>\n`;
  summary += `🏦 Account Number: <b>${esc(pr.accountNumber ?? "—")}</b>\n\n`;

  summary = appendGroupedItems(summary, pr.items, boqName, (item, i, name) => {
    const qty = decimalToNumber(item.quantity);
    const price = decimalToNumber(item.unitPrice);
    const total = roundMoney(qty * price);
    return `${i + 1}. <b>${esc(name)}</b> — <b>${qty} ${esc(item.unit)}</b>\n` +
      `    💰 Price: ${qty} × ${formatMoney(price)} = ETB <b>${formatMoney(total)}</b>\n`;
  });

  summary += `\n💰 <b>Cost Summary</b>\n\n`;
  summary += `👉Total Amount =   <b>ETB ${formatMoney(decimalToNumber(pr.subtotal))}</b>\n`;
  summary += `👉VAT =            <b>ETB ${formatMoney(decimalToNumber(pr.vatAmount))}</b>\n`;
  summary += `👉Total with VAT = <b>ETB ${formatMoney(decimalToNumber(pr.grandTotal))}</b>\n\n`;

  summary += `✅ <b>Approvals:</b>\n`;
  summary += `• Site Engineer: <b>${esc(siteEngineer)}</b>\n`;
  summary += `• Project Manager: <i>Pending</i>`;

  await createNotification(
    pr.purchaserId,
    `Purchase Request ${pr.prNumber} submitted for final approval`,
    mrId
  );

  const adminIds = new Set([
    ...getAdminTelegramIds().map(Number),
    ...(await getUsersByRole("ADMINISTRATOR")).map((a) => Number(a.telegramId)),
  ]);

  const adminMsg = `🔔 <b>Purchase Waiting for Final Approval</b>\n\n${summary}`;
  const inlineKb = new InlineKeyboard()
    .text("✅ Approve PR", `pr_approve:${pr.id}`)
    .text("❌ Reject PR", `pr_reject:${pr.id}`);

  await Promise.allSettled([
    ...Array.from(adminIds).map((adminId) => sendMessage(adminId, adminMsg, inlineKb)),
    sendGroupUpdate("PurchaseRequest", pr.id, formatPurchaseStatusDetails(mr, pr, "🔔 <b>Purchase Request Pending Approval</b>")),
  ]);
}

export async function notifyPurchaseApproved(mrId: string, prId: string) {
  const mr = await prisma.materialRequest.findUnique({
    where: { id: mrId },
    include: { requestedBy: true, items: true },
  });
  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: { purchaser: true, approvedBy: true, items: true },
  });
  if (!mr || !pr) return;

  const company = getCompanyName();
  const boqName = mr.boq?.trim() || "Material List";
  const requester = getRequesterDisplayName(mr);

  // Find who approved the MR (Site Engineer)
  const approvals = await prisma.approvalHistory.findMany({
    where: { materialRequestId: mrId, action: "MR_APPROVED" },
    include: { performedBy: true },
  });
  const siteEngineer = approvals[0]?.performedBy?.fullName || "—";

  let summary = `<b>${esc(company)}</b>\n\n`;
  summary += `📅 Date: <b>${formatDate(mr.requestDate)}</b>\n`;
  summary += `👤 Requested By: <b>${esc(requester)}</b>\n`;
  summary += `🏗 Project Type: <b>${esc(mr.projectType ?? "—")}</b>\n`;
  summary += `📁 Project: <b>${esc(mr.projectName)}</b>\n`;
  summary += `📄 MR No. : <b>${esc(cleanMrNumber(mr.mrNumber))}</b>\n`;
  summary += `📄 PR No. : <b>${esc(cleanPrNumber(pr.prNumber))}</b>\n\n`;

  summary += `🎯 <b>Supplier Information</b>\n`;
  summary += `👤 Name: <b>${esc(pr.supplierName)}</b>\n`;
  summary += `📞 Phone No.: <b>${esc(pr.supplierPhone ?? "—")}</b>\n`;
  summary += `🏦 Account Number: <b>${esc(pr.accountNumber ?? "—")}</b>\n\n`;

  summary = appendGroupedItems(summary, pr.items, boqName, (item, i, name) => {
    const qty = decimalToNumber(item.quantity);
    const price = decimalToNumber(item.unitPrice);
    const total = roundMoney(qty * price);
    return `${i + 1}. <b>${esc(name)}</b> — <b>${qty} ${esc(item.unit)}</b>\n` +
      `    💰 Price: ${qty} × ${formatMoney(price)} = ETB <b>${formatMoney(total)}</b>\n`;
  });

  summary += `\n💰 <b>Cost Summary</b>\n\n`;
  summary += `👉Total Amount =   <b>ETB ${formatMoney(decimalToNumber(pr.subtotal))}</b>\n`;
  summary += `👉VAT =            <b>ETB ${formatMoney(decimalToNumber(pr.vatAmount))}</b>\n`;
  summary += `👉Total with VAT = <b>ETB ${formatMoney(decimalToNumber(pr.grandTotal))}</b>\n\n`;

  summary += `✅ <b>Approvals:</b>\n`;
  summary += `• Site Engineer: <b>${esc(siteEngineer)}</b>\n`;
  summary += `• Project Manager: <b>${esc(pr.approvedBy?.fullName || "—")}</b>`;

  const msg = `✅ <b>Purchase Completed</b>\n\n${summary}\n\nRecorded in the system and Google Sheets.`;

  await Promise.allSettled([
    sendMessage(mr.requestedBy.telegramId, msg),
    createNotification(
      mr.requestedById,
      `Purchase completed for ${mr.mrNumber} (PR: ${pr.prNumber})`,
      mrId
    ),
    sendGroupUpdate(
      "PurchaseRequest",
      pr.id,
      formatPurchaseStatusDetails(
        mr,
        pr,
        "✅ <b>Purchase Request Approved</b>",
        undefined,
        pr.approvedBy?.fullName ? { label: "Approved By", name: pr.approvedBy.fullName } : undefined
      )
    ),
    sendMessage(pr.purchaser.telegramId, msg),
    createNotification(
      pr.purchaserId,
      `Purchase approved for ${mr.mrNumber} (PR: ${pr.prNumber})`,
      mrId
    ),
    notifyFinancePurchaseApproved(mrId, prId),
  ]);
}

export async function notifyFinancePurchaseApproved(mrId: string, prId: string) {
  const mr = await prisma.materialRequest.findUnique({
    where: { id: mrId },
    include: { requestedBy: true, items: true },
  });
  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: { purchaser: true, approvedBy: true, items: true },
  });
  if (!mr || !pr) return;

  const financeUsers = await getUsersByRole("FINANCE");
  if (financeUsers.length === 0) return;

  const company = getCompanyName();
  const boqName = mr.boq?.trim() || "Material List";
  const requester = getRequesterDisplayName(mr);

  const approvals = await prisma.approvalHistory.findMany({
    where: { materialRequestId: mrId, action: "MR_APPROVED" },
    include: { performedBy: true },
  });
  const siteEngineer = approvals[0]?.performedBy?.fullName || "—";

  let summary = `<b>${esc(company)}</b>\n\n`;
  summary += `📅 Date: <b>${formatDate(mr.requestDate)}</b>\n`;
  summary += `👤 Requested By: <b>${esc(requester)}</b>\n`;
  summary += `🏗 Project Type: <b>${esc(mr.projectType ?? "—")}</b>\n`;
  summary += `📁 Project: <b>${esc(mr.projectName)}</b>\n`;
  summary += `📄 MR No. : <b>${esc(cleanMrNumber(mr.mrNumber))}</b>\n`;
  summary += `📄 PR No. : <b>${esc(cleanPrNumber(pr.prNumber))}</b>\n\n`;

  summary += `🎯 <b>Supplier Information</b>\n`;
  summary += `👤 Name: <b>${esc(pr.supplierName)}</b>\n`;
  if (pr.supplierCompanyName) {
    summary += `🏢 Company Name: <b>${esc(pr.supplierCompanyName)}</b>\n`;
  }
  if (pr.supplierBankName) {
    summary += `🏦 Bank Name: <b>${esc(pr.supplierBankName)}</b>\n`;
  }
  if (pr.accountNumber) {
    summary += `💳 Account Number: <b>${esc(pr.accountNumber)}</b>\n\n`;
  } else {
    summary += `\n`;
  }

  summary = appendGroupedItems(summary, pr.items, boqName, (item, i, name) => {
    const qty = decimalToNumber(item.quantity);
    const price = decimalToNumber(item.unitPrice);
    const total = roundMoney(qty * price);
    return `${i + 1}. <b>${esc(name)}</b> — <b>${qty} ${esc(item.unit)}</b>\n` +
      `    💰 Price: ${qty} × ${formatMoney(price)} = ETB <b>${formatMoney(total)}</b>\n`;
  });

  const grandTotal = decimalToNumber(pr.grandTotal);
  const isCash = grandTotal < 50000;

  summary += `\n💰 <b>Cost Summary</b>\n\n`;
  summary += `👉 Total Before VAT: <b>ETB ${formatMoney(decimalToNumber(pr.subtotal))}</b>\n`;
  summary += `👉 VAT Amount:       <b>ETB ${formatMoney(decimalToNumber(pr.vatAmount))}</b>\n`;
  summary += `👉 Total with VAT:   <b>ETB ${formatMoney(grandTotal)}</b>\n\n`;

  summary += `✅ <b>Approvals:</b>\n`;
  summary += `• Site Engineer: <b>${esc(siteEngineer)}</b>\n`;
  summary += `• Project Manager: <b>${esc(pr.approvedBy?.fullName || "—")}</b>\n\n`;

  summary += `💳 <b>Payment Required</b>\n`;
  if (isCash) {
    summary += `💡 Payment Rule: Total &lt; 50,000 ETB → Recommended: <b>💵 Cash</b>\n`;
  } else {
    summary += `💡 Payment Rule: Total ≥ 50,000 ETB → Recommended: <b>📝 Check</b>\n`;
  }

  const { financePaymentActionKeyboard } = await import("@/bot/keyboards");
  const kb = financePaymentActionKeyboard(pr.id, grandTotal);

  for (const fUser of financeUsers) {
    await sendMessage(fUser.telegramId, `💳 <b>New Payment Request</b>\n\n${summary}`, kb);
    await createNotification(fUser.id, `Payment required for PR: ${pr.prNumber} (${mr.projectName})`, mrId);
  }
}

export async function notifyPaymentCompleted(prId: string, paidByUserId: string) {
  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: {
      purchaser: true,
      paidBy: true,
      materialRequest: { select: { mrNumber: true, projectName: true, id: true } },
    },
  });
  if (!pr) return;

  const methodLabel = pr.paymentMethod === "CASH" ? "💵 Cash" : "📝 Check";
  const refText = pr.paymentReference ? `\n🔖 Reference/Check #: <b>${esc(pr.paymentReference)}</b>` : "";
  const payerName = pr.paidBy?.fullName || "Finance Team";

  const msg =
    `💳 <b>Payment Completed</b>\n\n` +
    `PR No.: <b>${esc(cleanPrNumber(pr.prNumber))}</b> (MR: ${esc(cleanMrNumber(pr.materialRequest.mrNumber))})\n` +
    `📁 Project: <b>${esc(pr.materialRequest.projectName)}</b>\n` +
    `🎯 Supplier: <b>${esc(pr.supplierName)}</b>\n` +
    `💰 Total Paid: <b>ETB ${formatMoney(decimalToNumber(pr.grandTotal))}</b>\n` +
    `💳 Method: <b>${methodLabel}</b>` +
    refText +
    `\n👤 Processed By: <b>${esc(payerName)}</b>\n\n` +
    `<i>The purchase can now proceed to delivery tracking.</i>`;

  // Notify Purchaser
  if (pr.purchaser?.telegramId) {
    await sendMessage(pr.purchaser.telegramId, msg);
    await createNotification(pr.purchaserId, `Payment completed for PR: ${pr.prNumber}`, pr.materialRequest.id);
  }

  // Notify Admins
  const admins = await getUsersByRole("ADMINISTRATOR");
  for (const admin of admins) {
    await sendMessage(admin.telegramId, msg);
  }
}

export async function notifyPurchaseRejected(mrId: string, prId: string, remarks?: string) {
  const mr = await prisma.materialRequest.findUnique({
    where: { id: mrId },
    include: { requestedBy: true, items: true },
  });
  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: prId },
    include: {
      purchaser: true,
      items: true,
      approvalHistory: {
        where: { action: "PURCHASE_REJECTED" },
        orderBy: { createdAt: "desc" },
        take: 1,
        include: { performedBy: true },
      },
    },
  });
  if (!mr || !pr) return;

  const rejectedByName = pr.approvalHistory[0]?.performedBy?.fullName;
  let msg = `❌ <b>Purchase Request Rejected</b>\n\n`;
  msg += `<b>${esc(mr.projectName)}</b> (MR: <b>${esc(cleanMrNumber(mr.mrNumber))}</b> | PR: <b>${esc(cleanPrNumber(pr.prNumber))}</b>)`;
  if (rejectedByName) msg += `\n👤 Rejected By: <b>${esc(rejectedByName)}</b>`;
  if (remarks) msg += `\n\n📝 Reason: <b>${esc(remarks)}</b>`;
  msg += `\n\nYou can revise and resubmit from <b>New Purchase Request</b>.`;

  await sendMessage(pr.purchaser.telegramId, msg);
  await createNotification(
    pr.purchaserId,
    `Purchase ${pr.prNumber} rejected for ${mr.mrNumber}`,
    mrId
  );
  await sendGroupUpdate(
    "PurchaseRequest",
    pr.id,
    formatPurchaseStatusDetails(
      mr,
      pr,
      "❌ <b>Purchase Request Rejected</b>",
      remarks,
      rejectedByName ? { label: "Rejected By", name: rejectedByName } : undefined
    )
  );
}

export function getWebhookSecret(): string | undefined {
  return process.env.WEBHOOK_SECRET;
}

export function getWebhookUrl(): string {
  const base = process.env.WEBHOOK_URL ?? process.env.VERCEL_URL;
  if (!base) throw new Error("WEBHOOK_URL or VERCEL_URL must be set");
  const url = base.startsWith("http") ? base : `https://${base}`;
  return `${url.replace(/\/$/, "")}/api/webhook`;
}

export async function syncEntityToGroup(entityType: "MaterialRequest" | "PurchaseRequest", entityId: string) {
  if (entityType === "MaterialRequest") {
    const mr = await prisma.materialRequest.findUnique({
      where: { id: entityId },
      include: {
        items: true,
        requestedBy: true,
        approvalHistory: {
          where: { action: { in: ["MR_APPROVED", "MR_REJECTED"] } },
          orderBy: { createdAt: "desc" },
          take: 1,
          include: { performedBy: true },
        },
      },
    });
    if (!mr) return;
    const latestAction = mr.approvalHistory[0];
    const decision =
      mr.status === "REJECTED" && latestAction?.action === "MR_REJECTED"
        ? { label: "Rejected By" as const, name: latestAction.performedBy?.fullName }
        : mr.status !== "PENDING_APPROVAL" && latestAction?.action === "MR_APPROVED"
          ? { label: "Approved By" as const, name: latestAction.performedBy?.fullName }
          : undefined;
    const summary = formatMrSummaryHtml(mr, decision);
    const heading =
      mr.status === "APPROVED_FOR_PURCHASING" || mr.status === "WAITING_FINAL_APPROVAL" || mr.status === "COMPLETED"
        ? "✅ <b>Material Request Approved</b>"
        : mr.status === "REJECTED"
          ? "❌ <b>Material Request Rejected</b>"
          : "🔔 <b>Material Request Pending Approval</b>";
    const fullText = `${heading}\n\n${summary}`;
    await sendGroupUpdate("MaterialRequest", mr.id, fullText);
    return;
  }

  const pr = await prisma.purchaseRequest.findUnique({
    where: { id: entityId },
    include: {
      purchaser: true,
      approvedBy: true,
      items: true,
      materialRequest: { include: { requestedBy: true, items: true } },
      approvalHistory: {
        where: { action: { in: ["PURCHASE_APPROVED", "PURCHASE_REJECTED"] } },
        orderBy: { createdAt: "desc" },
        take: 1,
        include: { performedBy: true },
      },
    },
  });
  if (!pr || !pr.materialRequest) return;
  const latestAction = pr.approvalHistory[0];
  const decision =
    pr.status === "REJECTED"
      ? { label: "Rejected By" as const, name: latestAction?.performedBy?.fullName }
      : pr.status === "APPROVED" || pr.status === "ORDERED" || pr.status === "COMPLETED"
        ? { label: "Approved By" as const, name: pr.approvedBy?.fullName ?? latestAction?.performedBy?.fullName }
        : undefined;
  const heading =
    pr.status === "APPROVED" || pr.status === "ORDERED" || pr.status === "COMPLETED"
      ? "✅ <b>Purchase Request Approved</b>"
      : pr.status === "REJECTED"
        ? "❌ <b>Purchase Request Rejected</b>"
        : "🔔 <b>Purchase Request Pending Approval</b>";
  await sendGroupUpdate(
    "PurchaseRequest",
    pr.id,
    formatPurchaseStatusDetails(pr.materialRequest, pr, heading, pr.rejectionReason ?? undefined, decision)
  );
}

export async function notifyMrReturnedForEdit(mrId: string) {
  const mr = await prisma.materialRequest.findUnique({ where: { id: mrId }, include: { requestedBy: true } });
  if (!mr) return;
  await sendMessage(
    mr.requestedBy.telegramId,
    `✏️ <b>Material Request Returned for Editing</b>\n\nMR <b>${esc(mr.mrNumber)}</b> was returned by the administrator. Please edit the remaining unpurchased materials and resubmit it for approval.`
  );
  await createNotification(mr.requestedById, `MR ${mr.mrNumber} was returned for editing`, mrId);
}

export async function notifyMrVoided(mrId: string) {
  const mr = await prisma.materialRequest.findUnique({ where: { id: mrId }, include: { requestedBy: true } });
  if (!mr) return;
  await sendMessage(
    mr.requestedBy.telegramId,
    `🚫 <b>Material Request Voided</b>\n\nMR <b>${esc(mr.mrNumber)}</b> was voided by the administrator. You can start a new material request from the main menu.`
  );
  await createNotification(mr.requestedById, `MR ${mr.mrNumber} was voided; you can submit a new request`, mrId);
}

export { getCompanyName } from "./config";
