import type {
  MaterialRequest,
  MaterialRequestItem,
  PurchaseRequest,
  PurchaseRequestItem,
  User,
} from "@prisma/client";
import {
  formatDate,
  formatMoney,
  roundMoney,
  statusLabel,
  getRequesterDisplayName,
  type DraftData,
  type MaterialDraftItem,
  type PurchaseDraftItem,
} from "@/lib/calculations";
import { getCompanyName } from "@/lib/config";

// Safely converts Prisma Decimals, numbers, strings, or nulls to javascript numbers
function safeNumber(val: unknown): number {
  if (val === null || val === undefined) return 0;
  if (typeof val === "number") return val;
  if (typeof val === "string") return parseFloat(val) || 0;
  if (typeof val === "object" && val !== null) {
    if ("toNumber" in val && typeof (val as { toNumber: unknown }).toNumber === "function") {
      return (val as { toNumber: () => number }).toNumber();
    }
    if ("toString" in val && typeof (val as { toString: unknown }).toString === "function") {
      return parseFloat((val as { toString: () => string }).toString()) || 0;
    }
  }
  return 0;
}

type MRFull = MaterialRequest & {
  items: MaterialRequestItem[];
  requestedBy: User;
  approvalHistory?: any[];
  purchaseRequests?: (PurchaseRequest & {
    items: PurchaseRequestItem[];
    purchaser: User;
    approvedBy: User | null;
  })[];
};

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

export function cleanBoqItemName(itemName: string): string {
  return itemName.replace(/^\s*\[[^\]]+\]\s*/, "").trim();
}

// ──────────────────────────────────────────────────────────────────────────────
// MR Draft Review
// ──────────────────────────────────────────────────────────────────────────────

export function formatMrDraftReview(data: DraftData): string {
  const items = (data.items ?? []) as MaterialDraftItem[];
  const company = getCompanyName();

  let text = `<b>${esc(company)}</b>\n\n`;
  text += `📅 Date: <i>Auto-generated on submit</i>\n`;
  text += `👤 Requested By: <b>${esc(data.requestedBy ?? "—")}</b>\n`;
  text += `🏗 Project Type: <b>${esc(data.projectType ?? "—")}</b>\n`;
  text += `📁 Project: <b>${esc(data.projectName ?? "—")}</b>\n`;
  text += `📄 MR No. : <b><i>Auto-generated on submit</i></b>\n`;
  text += `📄 PR No. : <b>—</b>\n\n`;

  // Group items by boqSection if available
  const sectionsMap = new Map<string, MaterialDraftItem[]>();
  items.forEach((item) => {
    const sec = item.boqSection?.trim() || data.boq?.trim() || "Main Section";
    if (!sectionsMap.has(sec)) sectionsMap.set(sec, []);
    sectionsMap.get(sec)!.push(item);
  });

  sectionsMap.forEach((secItems, secName) => {
    text += `📦 <b>BOQ — ${esc(secName)}</b>\n\n`;
    secItems.forEach((item, i) => {
      text += `${i + 1}. <b>${esc(cleanBoqItemName(item.itemName))}</b> — ${safeNumber(item.quantity)} ${esc(item.unit ?? "pcs")}\n`;
    });
    text += `\n`;
  });

  text += `💳 <b>Purchase Status:</b> ⏳ Pending purchase\n`;
  text += `💳 <b>Payment Status:</b> ⏳ Pending Finance\n`;
  text += `\n`;
  text += `✅ <b>Approvals:</b>\n`;
  text += `• Project Coordinator: <i>Pending</i>\n`;
  text += `• Project Manager: <i>Pending</i>`;

  return text.trim();
}

// ──────────────────────────────────────────────────────────────────────────────
// Purchase Draft Review
// ──────────────────────────────────────────────────────────────────────────────

export function formatPurchaseDraftReview(data: DraftData): string {
  const allItems = (data.items ?? []) as PurchaseDraftItem[];
  const items = allItems.filter((i) => !i.waitingList && safeNumber(i.unitPrice) > 0 && safeNumber(i.quantity) > 0);
  const company = getCompanyName();

  // Use per-item amounts already computed via calculateItemTotals
  const grandTotal = roundMoney(items.reduce((sum, item) => sum + safeNumber(item.amount), 0));
  const vatAmount = roundMoney(items.reduce((sum, item) => sum + safeNumber(item.vatAmount), 0));
  const subtotal = roundMoney(grandTotal - vatAmount);

  let text = `<b>${esc(company)}</b>\n\n`;
  text += `📅 Date: <i>Auto-generated on submit</i>\n`;
  text += `👤 Requested By: <b>${esc(data.requestedBy ?? "—")}</b>\n`;
  text += `🏗 Project Type: <b>${esc(data.projectType ?? "—")}</b>\n`;
  text += `📁 Project: <b>${esc(data.projectName ?? "—")}</b>\n`;
  text += `📄 MR No. : <b>${esc(data.mrNumber ? cleanMrNumber(data.mrNumber) : "—")}</b>\n`;
  text += `📄 PR No. : <b><i>Auto-generated on submit</i></b>\n\n`;

  text += `🎯 <b>Supplier Information</b>\n`;
  text += `👤 Name: <b>${esc(data.supplierName ?? "—")}</b>\n`;
  text += `🏢 Company Name: <b>${esc(data.supplierCompanyName ?? "—")}</b>\n`;
  text += `🏦 Bank Name: <b>${esc(data.supplierBankName ?? "—")}</b>\n`;
  text += `🏦 Account Number: <b>${esc(data.accountNumber ?? data.supplierAccountNumber ?? "—")}</b>\n\n`;

  const sections = new Map<string, typeof items>();
  items.forEach((item) => {
    const section = item.boqSection?.trim() || data.boq?.trim() || "Material List";
    if (!sections.has(section)) sections.set(section, []);
    sections.get(section)!.push(item);
  });
  sections.forEach((sectionItems, section) => {
    text += `📦 <b>BOQ — ${esc(section)}</b>\n\n`;
    sectionItems.forEach((item, i) => {
    const qty = safeNumber(item.quantity);
    const price = safeNumber(item.unitPrice);
    const itemTotal = safeNumber(item.amount);
    const itemVat = safeNumber(item.vatAmount);
    const baseAmt = roundMoney(itemTotal - itemVat);

    text += `${i + 1}. <b>${esc(cleanBoqItemName(item.itemName))}</b> — ${qty} ${esc(item.unit ?? "pcs")}\n`;
    text += `   💰 Price: ${qty} × ${formatMoney(price)} = ETB <b>${formatMoney(baseAmt)}</b>\n`;
    });
    text += "\n";
  });

  if (allItems.length > items.length) {
  const excludedCount = allItems.filter((item) => item.waitingList || safeNumber(item.unitPrice) <= 0).length;
    text += `\n<i>ℹ️ ${items.length} materials are included with this supplier. ${excludedCount} material(s) are deferred and can be purchased later.</i>\n`;
  }

  text += `\n💰 <b>Cost Summary</b>\n\n`;
  text += `👉 Total Before VAT: <b>ETB ${formatMoney(subtotal)}</b>\n`;
  text += `👉 VAT Amount:     <b>ETB ${formatMoney(vatAmount)}</b>\n`;
  text += `👉 Total with VAT: <b>ETB ${grandTotal > 0 ? formatMoney(grandTotal) : "—"}</b>\n\n`;

  text += `💳 <b>Purchase Status:</b> ⏳ Pending purchase\n`;
  text += `💳 <b>Payment Status:</b> ⏳ Pending Finance\n`;
  const requestedMethod = data.requestedPaymentMethod === "CASH"
    ? "💵 Cash"
    : data.requestedPaymentMethod === "CHECK"
      ? "📝 Check"
      : data.requestedPaymentMethod === "CARD"
        ? "💳 Credit (Loan)"
        : "Not selected";
  text += `💳 <b>Payment Method:</b> ${requestedMethod}\n\n`;
  text += `✅ <b>Approvals:</b>\n`;
  text += `• Project Coordinator: <i>Pending</i>\n`;
  text += `• Project Manager: <i>Pending</i>`;

  return text;
}

// ──────────────────────────────────────────────────────────────────────────────
// Material item list for MR form
// ──────────────────────────────────────────────────────────────────────────────

export function formatMaterialItemList(items: MaterialDraftItem[]): string {
  if (items.length === 0) return "No items added yet.";
  return items
    .map(
      (item, i) =>
        `${i + 1}. <b>${esc(cleanBoqItemName(item.itemName))}</b>\n   📦 ${safeNumber(item.quantity)} ${esc(item.unit ?? "pcs")}`
    )
    .join("\n\n");
}

// ──────────────────────────────────────────────────────────────────────────────
// Purchase item list — shows pending/purchased status
// ──────────────────────────────────────────────────────────────────────────────

export function formatPurchaseItemList(items: PurchaseDraftItem[]): string {
  if (items.length === 0) return "No items.";
  return items
    .map((item, i) => {
      const qty = safeNumber(item.quantity);
      const price = safeNumber(item.unitPrice);
      const lineTotal = safeNumber(item.amount);
      const vatAmt = safeNumber(item.vatAmount);
      const baseAmt = roundMoney(lineTotal - vatAmt);
      const isPriced = price > 0;
      const statusIcon = item.waitingList ? "☐" : "☑";
      const priceType = item.priceType ?? "Excluding VAT";
      if (item.waitingList) {
        return `${statusIcon} ${i + 1}. <b>${esc(cleanBoqItemName(item.itemName))}</b> — ${qty} ${esc(item.unit ?? "pcs")}`;
      }
      return isPriced
        ? `${statusIcon} ${i + 1}. <b>${esc(cleanBoqItemName(item.itemName))}</b> — ${qty} ${esc(item.unit ?? "pcs")}\n` +
          `   💰 Price: ${qty} × ${formatMoney(price)} = ETB ${formatMoney(baseAmt)}`
        : `${statusIcon} ${i + 1}. <b>${esc(cleanBoqItemName(item.itemName))}</b> — ${qty} ${esc(item.unit ?? "pcs")} — <i>Price not set</i>`;
    })
    .join("\n\n");
}


function extractBoqSectionAndName(item: { itemName: string; boqSection?: string | null }): { section?: string; cleanName: string } {
  if (item.boqSection) {
    return { section: item.boqSection, cleanName: cleanBoqItemName(item.itemName) };
  }
  const match = item.itemName.match(/^\[(.*?)\]\s*(.+)$/);
  if (match) {
    return { section: match[1], cleanName: cleanBoqItemName(item.itemName) };
  }
  return { section: undefined, cleanName: item.itemName };
}

// ──────────────────────────────────────────────────────────────────────────────
// Full MR details
// ──────────────────────────────────────────────────────────────────────────────

export function formatMrDetails(mr: MRFull, hidePrices: boolean = false): string {
  const company = getCompanyName();
  const requester = getRequesterDisplayName(mr);

  // The MR approval record identifies the coordinator who reviewed the request.
  const mrApproval = mr.approvalHistory?.find((h: any) => h.action === "MR_APPROVED");
  const projectCoordinator = mrApproval?.performedBy?.fullName || "—";

  let text = `<b>${esc(company)}</b>\n\n`;
  text += `📅 Date: <b>${formatDate(mr.requestDate)}</b>\n`;
  text += `👤 Requested By: <b>${esc(requester)}</b>\n`;
  text += `🏗 Project Type: <b>${esc(mr.projectType ?? "—")}</b>\n`;
  text += `📁 Project: <b>${esc(mr.projectName)}</b>\n`;
  text += `📄 MR No. : <b>${esc(cleanMrNumber(mr.mrNumber))}</b>\n`;

  const prs = mr.purchaseRequests ?? [];
  const activePr = prs[0]; // Get the primary or latest PR

  if (activePr) {
    text += `📄 PR No. : <b>${esc(cleanPrNumber(activePr.prNumber))}</b>\n\n`;

    if (!hidePrices) {
      text += `🎯 <b>Supplier Information</b>\n`;
      text += `👤 Name: <b>${esc(activePr.supplierName)}</b>\n`;
      text += `🏢 Company Name: <b>${esc((activePr as any).supplierCompanyName ?? "—")}</b>\n`;
      text += `🏦 Bank Name: <b>${esc((activePr as any).supplierBankName ?? "—")}</b>\n`;
      text += `🏦 Account Number: <b>${esc(activePr.accountNumber ?? "—")}</b>\n\n`;
    }
  } else {
    text += `📄 PR No. : <b>—</b>\n\n`;
  }
  const prItems = activePr?.items ?? [];
  if (activePr && prItems.length > 0) {
    const sectionsMap = new Map<string, typeof prItems>();
    prItems.forEach((item) => {
      const { section } = extractBoqSectionAndName(item);
      const sectionName = section || mr.boq || "Material List";
      if (!sectionsMap.has(sectionName)) sectionsMap.set(sectionName, []);
      sectionsMap.get(sectionName)!.push(item);
    });
    sectionsMap.forEach((sectionItems, sectionName) => {
      text += `📦 <b>BOQ — ${esc(sectionName)}</b>\n\n`;
      sectionItems.forEach((item, i) => {
      const qty = safeNumber(item.quantity);
      const { cleanName } = extractBoqSectionAndName(item);
      text += `${i + 1}. <b>${esc(cleanName)}</b> — ${qty} ${esc(item.unit)}\n`;
      if (!hidePrices) {
        const price = safeNumber(item.unitPrice);
        const itemTotal = safeNumber(item.amount);
        const itemVat = safeNumber((item as any).vatAmount ?? 0);
        const baseAmt = roundMoney(itemTotal - itemVat);
        text += `   💰 Price: ${qty} × ${formatMoney(price)} = ETB <b>${formatMoney(baseAmt)}</b>\n`;
      }
      });
      text += "\n";
    });

    if (!hidePrices) {
      text += `\n💰 <b>Cost Summary</b>\n\n`;
      text += `👉 Total Before VAT: <b>ETB ${formatMoney(safeNumber(activePr.subtotal))}</b>\n`;
      text += `👉 VAT Amount:     <b>ETB ${formatMoney(safeNumber(activePr.vatAmount))}</b>\n`;
      text += `👉 Total with VAT: <b>ETB ${formatMoney(safeNumber(activePr.grandTotal))}</b>\n\n`;
    }
  } else {
    const sectionsMap = new Map<string, typeof mr.items>();
    (mr.items ?? []).forEach((item) => {
      const { section } = extractBoqSectionAndName(item);
      const secName = section || mr.boq || "Material List";
      if (!sectionsMap.has(secName)) sectionsMap.set(secName, []);
      sectionsMap.get(secName)!.push(item);
    });

    sectionsMap.forEach((secItems, secName) => {
      text += `📦 <b>BOQ — ${esc(secName)}</b>\n\n`;
      secItems.forEach((item, i) => {
        const { cleanName } = extractBoqSectionAndName(item);
        text += `${i + 1}. <b>${esc(cleanName)}</b> — ${safeNumber(item.quantity)} ${esc(item.unit)}\n`;
      });
      text += `\n`;
    });
  }

  const paid = activePr && (activePr as any).paymentStatus === "PAID";
  const activePaymentMethod = (activePr as any)?.paymentMethod;
  const payMethod = activePaymentMethod === "CASH" ? "💵 Cash" : activePaymentMethod === "CHECK" ? "📝 Check" : "💳 Credit (Loan)";
  const requestedMethod = (activePr as any)?.requestedPaymentMethod === "CASH"
    ? "💵 Cash"
    : (activePr as any)?.requestedPaymentMethod === "CHECK"
      ? "📝 Check"
      : (activePr as any)?.requestedPaymentMethod === "CARD"
        ? "💳 Credit (Loan)"
        : "Not selected";
  const purchaseStatus = activePr ? statusLabel(activePr.status) : "⏳ Pending purchase";
  text += `💳 <b>Purchase Status:</b> ${esc(purchaseStatus)}\n`;
  text += `💳 <b>Payment Status:</b> ${paid ? `✅ <b>Paid</b> (${payMethod})` : "⏳ Pending Finance"}\n`;
  text += `💳 <b>Payment Method:</b> ${requestedMethod}\n\n`;
  text += `✅ <b>Approvals:</b>\n`;
  text += `• Project Coordinator: <b>${esc(projectCoordinator)}</b>\n`;
  text += `• Project Manager: <b>${esc(activePr?.approvedBy?.fullName || "Pending")}</b>`;

  return text;
}

// ──────────────────────────────────────────────────────────────────────────────
// MR list item (keeps Markdown compatibility or simple text)
// ──────────────────────────────────────────────────────────────────────────────

export function formatMrListItem(
  mr: MaterialRequest & { purchaseRequests?: PurchaseRequest[] }
): string {
  const statusEmoji =
    mr.status === "COMPLETED"
      ? "✅"
      : mr.status === "REJECTED"
      ? "❌"
      : mr.status === "PENDING_APPROVAL"
      ? "⏳"
      : mr.status === "WAITING_FINAL_APPROVAL"
      ? "🔔"
      : "🛒";

  const prs = mr.purchaseRequests ?? [];
  const prCount = prs.length > 0 ? ` | ${prs.length} PR(s)` : "";

  return `${statusEmoji} *${mr.mrNumber}* — ${mr.projectName}\n   ${statusLabel(mr.status)}${prCount}`;
}

export function formatPrListItem(
  pr: PurchaseRequest & { materialRequest?: { mrNumber: string; projectName: string; requesterName?: string | null } }
): string {
  const statusEmoji =
    pr.status === "COMPLETED"
      ? "✅"
      : pr.status === "REJECTED"
      ? "❌"
      : pr.status === "PENDING_APPROVAL"
      ? "⏳"
      : pr.status === "APPROVED"
      ? "✅"
      : pr.status === "ORDERED"
      ? "🚚"
      : "⏳";

  const mrLabel = pr.materialRequest?.mrNumber ? ` | MR: ${pr.materialRequest.mrNumber}` : "";
  const isPaid = (pr as any).paymentStatus === "PAID";
  const requestedMethod = (pr as any).requestedPaymentMethod;
  const requestedLabel = requestedMethod === "CASH" ? "Cash" : requestedMethod === "CHECK" ? "Check" : requestedMethod === "CARD" ? "Credit (Loan)" : "Not selected";
  const payLabel = isPaid
    ? ` | 💳 Paid (${(pr as any).paymentMethod === "CASH" ? "Cash" : (pr as any).paymentMethod === "CHECK" ? "Check" : "Credit (Loan)"})`
    : ` | 💳 Unpaid · Requested: ${requestedLabel}`;

  return `${statusEmoji} *${pr.prNumber}* — ${pr.materialRequest?.projectName || "—"}\n   ${statusLabel(pr.status)}${mrLabel}${payLabel}`;
}

export function formatPrDetails(pr: any): string {
  const company = getCompanyName();

  let text = `<b>${esc(company)}</b>\n\n`;
  text += `📅 Date: <b>${formatDate(pr.materialRequest?.requestDate ?? pr.createdAt)}</b>\n`;
  const requester = pr.materialRequest?.requesterName || pr.materialRequest?.requestedBy?.fullName || "—";
  text += `👤 Requested By: <b>${esc(requester)}</b>\n`;
  text += `🏗 Project Type: <b>${esc(pr.materialRequest?.projectType || "—")}</b>\n`;
  text += `📁 Project: <b>${esc(pr.materialRequest?.projectName || "—")}</b>\n`;
  text += `📄 MR No. : <b>${esc(cleanMrNumber(pr.materialRequest?.mrNumber || "—"))}</b>\n`;
  text += `📄 PR No. : <b>${esc(cleanPrNumber(pr.prNumber))}</b>\n`;
  const isPaid = pr.paymentStatus === "PAID";
  const payMethod = pr.paymentMethod === "CASH" ? "💵 Cash" : pr.paymentMethod === "CHECK" ? "📝 Check" : pr.paymentMethod === "CARD" ? "💳 Credit (Loan)" : "—";
  const requestedMethod = pr.requestedPaymentMethod === "CASH"
    ? "💵 Cash"
    : pr.requestedPaymentMethod === "CHECK"
      ? "📝 Check"
      : pr.requestedPaymentMethod === "CARD"
        ? "💳 Credit (Loan)"
        : "Not selected";
  const selectedMethod = pr.requestedPaymentMethod ?? pr.paymentMethod;
  if (isPaid && pr.paidAt) {
    text += `📅 Paid Date: <b>${formatDate(pr.paidAt)}</b>\n`;
  }
  if (pr.actualDeliveryDate) {
    text += `✅ Delivered On: <b>${formatDate(pr.actualDeliveryDate)}</b>\n`;
  }
  if (pr.createdAt) {
    text += `🕒 Created On: <b>${formatDate(pr.createdAt)}</b>\n`;
  }
  text += `\n🎯 <b>Supplier Information</b>\n`;
  text += `👤 Name: <b>${esc(pr.supplierName || "—")}</b>\n`;
  text += `🏢 Company Name: <b>${esc(pr.supplierCompanyName || "—")}</b>\n`;
  text += `🏦 Bank Name: <b>${esc(pr.supplierBankName || "—")}</b>\n`;
  text += `🏦 Account Number: <b>${esc(pr.accountNumber || "—")}</b>\n\n`;

  const boqGroups = new Map<string, any[]>();
  (pr.items || []).forEach((item: any) => {
    const section = extractBoqSectionAndName(item).section || pr.materialRequest?.boq || "Material List";
    if (!boqGroups.has(section)) boqGroups.set(section, []);
    boqGroups.get(section)!.push(item);
  });
  for (const [section, items] of boqGroups) {
    text += `📦 <b>BOQ — ${esc(section)}</b>\n\n`;
    items.forEach((item, index) => {
      const qty = safeNumber(item.quantity);
      const price = safeNumber(item.unitPrice);
      const vat = safeNumber(item.vatAmount);
      text += `${index + 1}. <b>${esc(extractBoqSectionAndName(item).cleanName)}</b> — ${qty} ${esc(item.unit)}\n`;
      text += `   💰 Price: ${qty} × ${formatMoney(price)} = ETB <b>${formatMoney(roundMoney(safeNumber(item.amount) - vat))}</b>\n`;
    });
    text += `\n`;
  }

  text += `💰 <b>Cost Summary</b>\n\n`;
  text += `👉 Total Before VAT: <b>ETB ${formatMoney(safeNumber(pr.subtotal))}</b>\n`;
  text += `👉 VAT Amount:     <b>ETB ${formatMoney(safeNumber(pr.vatAmount))}</b>\n`;
  text += `👉 Total with VAT: <b>ETB ${formatMoney(safeNumber(pr.grandTotal))}</b>\n\n`;
  text += `💳 <b>Purchase Status:</b> ${esc(statusLabel(pr.status))}\n`;
  text += `💳 <b>Payment Status:</b> ${isPaid ? `✅ Paid (${payMethod}${pr.paymentReference ? ` - Ref: ${esc(pr.paymentReference)}` : ""})` : "⏳ Pending Finance"}\n`;
  text += `💳 <b>Payment Method:</b> ${requestedMethod}\n\n`;
  if (isPaid) {
    const withholdingRateLabel = selectedMethod === "CASH" && safeNumber(pr.subtotal) < 20_000 ? "0%" : "3%";
    text += `💰 <b>Withholding (${withholdingRateLabel} before VAT):</b> ETB ${formatMoney(safeNumber(pr.withholdingAmount))}\n`;
    text += `💰 <b>Net Payment:</b> ETB ${formatMoney(safeNumber(pr.netPaymentAmount))}\n\n`;
  }
  if (pr.paymentOrderNumber) text += `📄 <b>Payment Order No.:</b> ${esc(pr.paymentOrderNumber)}\n\n`;
  text += `✅ <b>Approvals:</b>\n`;
  text += `• Project Coordinator: <b>—</b>\n`;
  text += `• Project Manager: <b>${esc(pr.approvedBy?.fullName || "Pending")}</b>`;

  return text;
}

// ──────────────────────────────────────────────────────────────────────────────
// Help text
// ──────────────────────────────────────────────────────────────────────────────

export function formatHelp(role: string): string {
  let text = `ℹ️ <b>Procurement Bot Help</b>\n\n`;

  if (role === "REQUESTER" || role === "ADMINISTRATOR") {
    text += `<b>Requester:</b>\n`;
    text += `• 📋 New Material Request — Create MR\n`;
    text += `• 📄 My Requests — View your material requests\n`;
    text += `• 📊 Request Status — Track by MR number\n\n`;
  }

  if (role === "PURCHASER" || role === "ADMINISTRATOR") {
    text += `<b>Purchaser:</b>\n`;
    text += `• 🛒 Approved Requests — Process approved MRs\n`;
    text += `• ⏳ Pending Requests — View submitted PRs waiting for approval\n`;
    text += `• 📜 Purchase History — View past purchases by date\n`;
    text += `• 🏢 Supplier Master — Manage suppliers\n\n`;
  }

  if (role === "ADMINISTRATOR") {
    text += `<b>Administrator:</b>\n`;
    text += `• 📑 View All Purchase Requests — Review approved PRs and manage them, including deletion before payment or purchase\n`;
    text += `• 📑 View All Requests — Browse & filter\n`;
    text += `• 📁 Manage Projects — Add projects & BOQ references\n`;
    text += `• ✅ Approve MR / ❌ Reject MR — First approval\n`;
    text += `• ✅ Final Approve / ❌ Final Reject — Purchase approval\n`;
    text += `• 👥 Manage Users — Assign roles\n`;
    text += `• /search &lt;term&gt; — Search requests\n`;
    text += `• /report daily|weekly|monthly — Generate reports\n\n`;
  }

  if (role === "VIEWER") {
    text += `<b>Viewer (read-only):</b>\n`;
    text += `• 📑 View All Requests\n`;
    text += `• 📜 Purchase History\n`;
    text += `• /search &lt;term&gt;\n\n`;
  }

  if (role === "FINANCE" || role === "ADMINISTRATOR") {
    text += `<b>Finance:</b>\n`;
    text += `• 💳 Pending Payments — View & process approved PR payments\n`;
    text += `• 📜 Payment History — View completed payments\n\n`;
  }

  text += `MR/PR numbers and dates are auto-generated.\nVAT is 15% calculated at once.\nMR Line IDs track items across the workflow.`;

  return text;
}
