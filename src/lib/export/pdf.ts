import PDFDocument from "pdfkit";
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
  decimalToNumber,
  statusLabel,
  getRequesterDisplayName,
  roundMoney,
  WITHHOLDING_RATE,
} from "@/lib/calculations";
import { getCompanyName } from "@/lib/config";

type MRFull = MaterialRequest & {
  items: MaterialRequestItem[];
  requestedBy: User;
  purchaseRequests?: (PurchaseRequest & {
    items: PurchaseRequestItem[];
    purchaser: User;
    approvedBy: User | null;
  })[];
};

type Align = "left" | "center" | "right";
type Cell = {
  text: string;
  align?: Align;
  bold?: boolean;
  fill?: string;
  color?: string;
};

const PAGE_MARGIN = 34;
const CONTENT_WIDTH = 527;
const CONTENT_TOP = 72;
const FOOTER_TOP = 668;
const CONTENT_BOTTOM = FOOTER_TOP - 12;
const FONT_SIZE = 8;
const CELL_PADDING = 4;
const NAVY = "#1F374C";
const LABEL_FILL = "#E8EEF3";
const ROW_FILL = "#F5F7F9";

function asText(value: unknown): string {
  return value === null || value === undefined || value === "" ? "N/A" : String(value);
}

function paymentWithholding(pr: any): number {
  const method = pr.paymentMethod ?? pr.requestedPaymentMethod;
  if (method === "CASH") {
    return decimalToNumber(pr.subtotal) >= 20_000
      ? roundMoney(decimalToNumber(pr.subtotal) * WITHHOLDING_RATE)
      : 0;
  }
  if (pr.withholdingAmount !== undefined && pr.withholdingAmount !== null) {
    return roundMoney(decimalToNumber(pr.withholdingAmount));
  }
  if (pr.items?.length) {
    return roundMoney(pr.items.reduce((sum: number, item: any) =>
      sum + roundMoney((decimalToNumber(item.amount) - decimalToNumber(item.vatAmount)) * WITHHOLDING_RATE), 0));
  }
  return roundMoney(decimalToNumber(pr.subtotal) * WITHHOLDING_RATE);
}

function paymentItemHeader(): Cell[] {
  return [
    { text: "No.", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Description", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Qty", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Price", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Unit", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Grand Total", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Before VAT", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Withhold", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Net Payment", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
  ];
}

const PAYMENT_ITEM_WIDTHS = [24, 140, 32, 51, 35, 65, 62, 60, 58];

function paymentItemRows(pr: any): Cell[][] {
  const items = pr.items ?? [];
  const totalWithholding = paymentWithholding(pr);
  const subtotal = decimalToNumber(pr.subtotal);
  let allocated = 0;
  const rows = items.map((item: any, index: number): Cell[] => {
    const beforeVat = roundMoney(decimalToNumber(item.amount) - decimalToNumber(item.vatAmount));
    const itemWithholding = index === items.length - 1
      ? roundMoney(totalWithholding - allocated)
      : subtotal > 0 ? roundMoney(totalWithholding * beforeVat / subtotal) : 0;
    allocated += itemWithholding;
    return [
      { text: String(index + 1), align: "center" },
      { text: asText(String(item.itemName ?? "").replace(/^\[[^\]]+\]\s*/, "")) },
      { text: String(decimalToNumber(item.quantity)), align: "right" },
      { text: formatMoney(item.unitPrice), align: "right" },
      { text: asText(item.unit), align: "center" },
      { text: formatMoney(item.amount), align: "right" },
      { text: formatMoney(beforeVat), align: "right" },
      { text: formatMoney(itemWithholding), align: "right" },
      { text: formatMoney(roundMoney(decimalToNumber(item.amount) - itemWithholding)), align: "right" },
    ];
  });
  return rows;
}

function numberToWords(value: number): string {
  const ones = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
  const teens = ["ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
  const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
  const underThousand = (n: number): string => {
    const parts: string[] = [];
    if (n >= 100) {
      parts.push(`${ones[Math.floor(n / 100)]} hundred`);
      n %= 100;
    }
    if (n >= 20) {
      parts.push(tens[Math.floor(n / 10)] + (n % 10 ? `-${ones[n % 10]}` : ""));
    } else if (n >= 10) {
      parts.push(teens[n - 10]);
    } else if (n > 0) {
      parts.push(ones[n]);
    }
    return parts.join(" ");
  };
  const n = Math.max(0, Math.floor(value));
  if (n === 0) return "Zero birr only";
  const groups: [number, string][] = [
    [1_000_000_000, "billion"],
    [1_000_000, "million"],
    [1_000, "thousand"],
  ];
  let remainder = n;
  const parts: string[] = [];
  for (const [size, label] of groups) {
    if (remainder >= size) {
      parts.push(`${underThousand(Math.floor(remainder / size))} ${label}`);
      remainder %= size;
    }
  }
  if (remainder) parts.push(underThousand(remainder));
  const words = parts.join(" ");
  return `${words.charAt(0).toUpperCase()}${words.slice(1)} birr only`;
}

function drawHeaderAndFooter(doc: PDFKit.PDFDocument): void {
  const range = doc.bufferedPageRange();
  for (let page = range.start; page < range.start + range.count; page++) {
    doc.switchToPage(page);
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(NAVY).text(getCompanyName().toUpperCase(), PAGE_MARGIN, 28, {
      width: CONTENT_WIDTH,
      align: "center",
    });
    doc.moveTo(PAGE_MARGIN, 45).lineTo(PAGE_MARGIN + CONTENT_WIDTH, 45).lineWidth(0.7).stroke(NAVY);

    doc.font("Helvetica-Bold").fontSize(8.5).fillColor(NAVY).text("AUTHORIZATION", PAGE_MARGIN, FOOTER_TOP);
    const y = FOOTER_TOP + 14;
    const widths = [CONTENT_WIDTH / 3, CONTENT_WIDTH / 3, CONTENT_WIDTH / 3];
    const roles = ["Prepared / Purchased By", "Checked By", "Approved By"];
    let x = PAGE_MARGIN;
    roles.forEach((role, index) => {
      doc.rect(x, y, widths[index], 20).fillAndStroke(LABEL_FILL, "#7B8791");
      doc.font("Helvetica-Bold").fontSize(7.5).fillColor(NAVY).text(role, x + 4, y + 6, {
        width: widths[index] - 8,
        align: "center",
      });
      doc.rect(x, y + 20, widths[index], 36).stroke("#7B8791");
      doc.font("Helvetica").fontSize(6.7).fillColor("#111111").text(
        "Name: __________________\nSignature: ______________\nDate: __________________",
        x + 4,
        y + 24,
        { width: widths[index] - 8, align: "left", lineGap: 1 }
      );
      x += widths[index];
    });
    doc.font("Helvetica").fontSize(6.8).fillColor("#3D4852").text(
      "DOCUMENT CONTROL NOTE: Attach the supplier's original VAT receipt, invoice, delivery note and payment evidence where applicable.",
      PAGE_MARGIN,
      y + 61,
      { width: CONTENT_WIDTH, align: "center" }
    );
    doc.rect(PAGE_MARGIN, y + 77, CONTENT_WIDTH, 14).fill(NAVY);
    doc.font("Helvetica-Bold").fontSize(6.8).fillColor("#FFFFFF").text(
      "SHEGA INTERIORS  |  PROCUREMENT RECORD",
      PAGE_MARGIN,
      y + 81,
      { width: CONTENT_WIDTH, align: "center" }
    );
  }
}

function addPage(doc: PDFKit.PDFDocument): number {
  doc.addPage();
  return CONTENT_TOP;
}

function drawTable(
  doc: PDFKit.PDFDocument,
  rows: Cell[][],
  widths: number[],
  startY: number,
  repeatHeader?: Cell[]
): number {
  const drawRow = (row: Cell[], y: number): number => {
    doc.fontSize(FONT_SIZE);
    const height = Math.max(
      22,
      ...row.map((cell, index) => doc.heightOfString(cell.text, {
        width: widths[index] - CELL_PADDING * 2,
        align: cell.align ?? "left",
      }) + CELL_PADDING * 2)
    );
    let x = PAGE_MARGIN;
    row.forEach((cell, index) => {
      const fill = cell.fill;
      if (fill) doc.rect(x, y, widths[index], height).fillAndStroke(fill, "#7B8791");
      else doc.rect(x, y, widths[index], height).stroke("#7B8791");
      doc.font(cell.bold ? "Helvetica-Bold" : "Helvetica").fontSize(FONT_SIZE).fillColor(cell.color ?? "#111111").text(
        cell.text,
        x + CELL_PADDING,
        y + CELL_PADDING,
        { width: widths[index] - CELL_PADDING * 2, align: cell.align ?? "left" }
      );
      x += widths[index];
    });
    return height;
  };

  let y = startY;
  for (const row of rows) {
    doc.fontSize(FONT_SIZE);
    const height = Math.max(22, ...row.map((cell, index) => doc.heightOfString(cell.text, { width: widths[index] - CELL_PADDING * 2 }) + CELL_PADDING * 2));
    if (y + height > CONTENT_BOTTOM) {
      y = addPage(doc);
      if (repeatHeader) y += drawRow(repeatHeader, y);
    }
    y += drawRow(row, y);
  }
  return y;
}

function sectionTitle(doc: PDFKit.PDFDocument, title: string, y: number): number {
  if (y + 52 > CONTENT_BOTTOM) y = addPage(doc);
  doc.font("Helvetica-Bold").fontSize(9).fillColor(NAVY).text(title, PAGE_MARGIN, y);
  return y + 16;
}

function receiptNumber(pr: PurchaseRequest): string {
  return `PRC-${pr.prNumber.replace(/^PR-?/i, "")}`;
}

function drawPurchaseReceipt(
  doc: PDFKit.PDFDocument,
  mr: MRFull,
  pr: NonNullable<MRFull["purchaseRequests"]>[number],
  startY: number
): number {
  let y = startY;
  doc.font("Helvetica-Bold").fontSize(15).fillColor(NAVY).text("PURCHASE RECEIPT", PAGE_MARGIN, y, {
    width: CONTENT_WIDTH,
    align: "center",
  });
  doc.font("Helvetica-Oblique").fontSize(8).fillColor("#646E78").text(
    "Internal procurement and goods/payment documentation",
    PAGE_MARGIN,
    y + 21,
    { width: CONTENT_WIDTH, align: "center" }
  );
  y += 42;

  const label = (text: string): Cell => ({ text, bold: true, fill: LABEL_FILL, color: NAVY });
  y = drawTable(doc, [
    [label("Receipt No."), { text: receiptNumber(pr) }, label("Date"), { text: formatDate(pr.approvalDate ?? pr.createdAt) }],
    [label("Purchase Request"), { text: pr.prNumber }, label("Material Request"), { text: mr.mrNumber }],
    [label("Project"), { text: mr.projectName }, label("Project Type"), { text: asText(mr.projectType) }],
    [label("BOQ / Work Section"), { text: asText(mr.boq) }, label("Purchase Status"), { text: statusLabel(pr.status) }],
  ], [106, 158, 106, 157], y);

  y = sectionTitle(doc, "SUPPLIER INFORMATION", y + 13);
  y = drawTable(doc, [
    [label("Supplier Name"), { text: pr.supplierName }, label("Phone"), { text: asText(pr.supplierPhone) }],
    [label("Account Number"), { text: asText(pr.accountNumber) }, label("VAT Receipt No."), { text: asText(pr.vatReceiptNumber) }],
  ], [106, 158, 106, 157], y);

  y = sectionTitle(doc, "PURCHASED MATERIALS", y + 13);
  const itemHeader: Cell[] = [
    { text: "No.", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Description", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Unit", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Qty", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Unit Price (ETB)", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Amount (ETB)", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
  ];
  y = drawTable(doc, [
    itemHeader,
    ...pr.items.map((item, index): Cell[] => [
      { text: String(index + 1), align: "center", fill: index % 2 === 0 ? ROW_FILL : undefined },
      { text: item.itemName, fill: index % 2 === 0 ? ROW_FILL : undefined },
      { text: item.unit, align: "center", fill: index % 2 === 0 ? ROW_FILL : undefined },
      { text: String(decimalToNumber(item.quantity)), align: "right", fill: index % 2 === 0 ? ROW_FILL : undefined },
      { text: formatMoney(item.unitPrice), align: "right", fill: index % 2 === 0 ? ROW_FILL : undefined },
      { text: formatMoney(item.amount), align: "right", fill: index % 2 === 0 ? ROW_FILL : undefined },
    ]),
  ], [23, 235, 35, 38, 98, 98], y, itemHeader);

  y = sectionTitle(doc, "COST SUMMARY", y + 13);
  y = drawTable(doc, [
    [label("Subtotal (excluding VAT)"), { text: `ETB ${formatMoney(pr.subtotal)}`, align: "right" }],
    [label(`VAT (${pr.vatStatus.replace("VAT ", "")})`), { text: `ETB ${formatMoney(pr.vatAmount)}`, align: "right" }],
    [{ text: "GRAND TOTAL", bold: true, fill: NAVY, color: "#FFFFFF" }, { text: `ETB ${formatMoney(pr.grandTotal)}`, bold: true, fill: NAVY, color: "#FFFFFF", align: "right" }],
    [label("Amount in words"), { text: numberToWords(decimalToNumber(pr.grandTotal)) }],
  ], [190, 337], y);
  return y;
}

function drawMaterialRequestOnly(doc: PDFKit.PDFDocument, mr: MRFull, startY: number): number {
  let y = startY;
  doc.font("Helvetica-Bold").fontSize(15).fillColor(NAVY).text("MATERIAL REQUEST", PAGE_MARGIN, y, {
    width: CONTENT_WIDTH,
    align: "center",
  });
  y += 30;
  const label = (text: string): Cell => ({ text, bold: true, fill: LABEL_FILL, color: NAVY });
  y = drawTable(doc, [
    [label("Material Request"), { text: mr.mrNumber }, label("Date"), { text: formatDate(mr.requestDate) }],
    [label("Project"), { text: mr.projectName }, label("Project Type"), { text: asText(mr.projectType) }],
    [label("BOQ / Work Section"), { text: asText(mr.boq) }, label("Status"), { text: statusLabel(mr.status) }],
    [label("Requested By"), { text: getRequesterDisplayName(mr) }, { text: "", fill: LABEL_FILL }, { text: "" }],
  ], [106, 158, 106, 157], y);
  y = sectionTitle(doc, "REQUESTED MATERIALS", y + 13);
  const header: Cell[] = [
    { text: "No.", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Line ID", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Description", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Unit", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
    { text: "Qty", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
  ];
  return drawTable(doc, [
    header,
    ...mr.items.map((item, index): Cell[] => [
      { text: String(index + 1), align: "center", fill: index % 2 === 0 ? ROW_FILL : undefined },
      { text: asText(item.lineId), align: "center", fill: index % 2 === 0 ? ROW_FILL : undefined },
      { text: item.itemName, fill: index % 2 === 0 ? ROW_FILL : undefined },
      { text: item.unit, align: "center", fill: index % 2 === 0 ? ROW_FILL : undefined },
      { text: String(decimalToNumber(item.quantity)), align: "right", fill: index % 2 === 0 ? ROW_FILL : undefined },
    ]),
  ], [30, 105, 290, 45, 57], y, header);
}

export async function generateMaterialRequestPdf(mr: MRFull): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: PAGE_MARGIN, size: "A4", bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const prs = mr.purchaseRequests ?? [];
    if (prs.length === 0) {
      drawMaterialRequestOnly(doc, mr, CONTENT_TOP);
    } else {
      prs.forEach((pr, index) => {
        drawPurchaseReceipt(doc, mr, pr, index === 0 ? CONTENT_TOP : addPage(doc));
      });
    }
    drawHeaderAndFooter(doc);
    doc.end();
  });
}

export async function generatePaymentReceiptPdf(pr: any): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: PAGE_MARGIN, size: "A4", bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const label = (text: string): Cell => ({ text, bold: true, fill: LABEL_FILL, color: NAVY });
    doc.font("Helvetica-Bold").fontSize(15).fillColor(NAVY).text("PAYMENT RECEIPT", PAGE_MARGIN, CONTENT_TOP, {
      width: CONTENT_WIDTH,
      align: "center",
    });
    let y = drawTable(doc, [
      [label("Receipt No."), { text: receiptNumber(pr) }, label("Payment Status"), { text: pr.paymentStatus === "PAID" ? "Paid" : "Unpaid" }],
      [label("Purchase Request"), { text: asText(pr.prNumber) }, label("Material Request"), { text: asText(pr.materialRequest?.mrNumber) }],
      [label("Project"), { text: asText(pr.materialRequest?.projectName) }, label("Date Paid"), { text: pr.paidAt ? formatDate(pr.paidAt) : "—" }],
      [label("Supplier"), { text: asText(pr.supplierName) }, label("Payment Method"), { text: pr.paymentMethod === "CASH" ? "Cash" : pr.paymentMethod === "CHECK" ? "Check" : pr.paymentMethod === "CARD" ? "Credit (Loan)" : "—" }],
      [label("Reference"), { text: asText(pr.paymentReference) }, label("Processed By"), { text: asText(pr.paidBy?.fullName) }],
    ], [105, 160, 105, 157], CONTENT_TOP + 32);

    y = sectionTitle(doc, "PURCHASED MATERIALS", y + 13);
    y = drawTable(doc, [
      paymentItemHeader(),
      ...paymentItemRows(pr),
    ], PAYMENT_ITEM_WIDTHS, y, paymentItemHeader());

    y = sectionTitle(doc, "PAYMENT SUMMARY", y + 13);
    const withholding = paymentWithholding(pr);
    const netPayment = roundMoney(decimalToNumber(pr.grandTotal) - withholding);
    drawTable(doc, [
      [label("Subtotal"), { text: `ETB ${formatMoney(pr.subtotal)}`, align: "right" }],
      [label("VAT"), { text: `ETB ${formatMoney(pr.vatAmount)}`, align: "right" }],
      [label("Withholding"), { text: `ETB ${formatMoney(withholding)}`, align: "right" }],
      [label("Net Payment"), { text: `ETB ${formatMoney(netPayment)}`, align: "right" }],
      [{ text: "TOTAL WITH VAT", bold: true, fill: NAVY, color: "#FFFFFF" }, { text: `ETB ${formatMoney(pr.grandTotal)}`, bold: true, fill: NAVY, color: "#FFFFFF", align: "right" }],
    ], [190, 337], y + 4);
    drawHeaderAndFooter(doc);
    doc.end();
  });
}

export async function generatePaymentOrderReceiptPdf(order: any, prs: any[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: PAGE_MARGIN, size: "A4", bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const label = (text: string): Cell => ({ text, bold: true, fill: LABEL_FILL, color: NAVY });
    const firstPr = prs[0];
    const method = order.method === "CASH" ? "Cash" : order.method === "CHECK" ? "Check" : "Credit (Loan)";
    let y = CONTENT_TOP;
    doc.font("Helvetica-Bold").fontSize(15).fillColor(NAVY).text("PAYMENT ORDER RECEIPT", PAGE_MARGIN, y, {
      width: CONTENT_WIDTH,
      align: "center",
    });
    y = drawTable(doc, [
      [label("Payment Order No."), { text: asText(order.orderNumber) }, label("Payment Status"), { text: "Paid" }],
      [label("Paid Date"), { text: firstPr?.paidAt ? formatDate(firstPr.paidAt) : formatDate(order.createdAt) }, label("Payment Method"), { text: method }],
      [label("Supplier"), { text: asText(order.supplierName) }, label("Processed By"), { text: asText(order.createdBy?.fullName) }],
      [label("Company"), { text: asText(firstPr?.supplierCompanyName) }, label("Bank Name"), { text: asText(firstPr?.supplierBankName) }],
      [label("Account No."), { text: asText(firstPr?.accountNumber) }, label("Reference"), { text: asText(order.paymentReference) }],
      [label("PR Count"), { text: String(prs.length) }, label("Total Order"), { text: `ETB ${formatMoney(order.total)}` }],
    ], [105, 160, 105, 157], y + 32);

    y = sectionTitle(doc, "PURCHASED MATERIALS BY PR", y + 13);
    for (const pr of prs) {
      y = sectionTitle(doc, `PR ${asText(pr.prNumber)}  |  MR ${asText(pr.materialRequest?.mrNumber)}  |  ${asText(pr.materialRequest?.projectName)}`, y + 8);
      y = drawTable(doc, [
        paymentItemHeader(),
        ...paymentItemRows(pr),
      ], PAYMENT_ITEM_WIDTHS, y, paymentItemHeader());

      const prWithholding = paymentWithholding(pr);
      const prNet = roundMoney(decimalToNumber(pr.grandTotal) - prWithholding);
      const summaryHeader: Cell[] = [
        { text: "Before VAT", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
        { text: "VAT", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
        { text: "Total with VAT", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
        { text: "Withholding", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
        { text: "Net Payment", bold: true, fill: NAVY, color: "#FFFFFF", align: "center" },
      ];
      const summaryValues: Cell[] = [
        { text: `ETB ${formatMoney(pr.subtotal)}`, align: "right" },
        { text: `ETB ${formatMoney(pr.vatAmount)}`, align: "right" },
        { text: `ETB ${formatMoney(pr.grandTotal)}`, align: "right" },
        { text: `ETB ${formatMoney(prWithholding)}`, align: "right" },
        { text: `ETB ${formatMoney(prNet)}`, bold: true, align: "right" },
      ];
      y = drawTable(doc, [summaryHeader, summaryValues], [109, 109, 109, 109, 109], y + 4, summaryHeader);
      y += 8;
    }

    const subtotal = prs.reduce((sum, pr) => sum + decimalToNumber(pr.subtotal), 0);
    const vatAmount = prs.reduce((sum, pr) => sum + decimalToNumber(pr.vatAmount), 0);
    const total = prs.reduce((sum, pr) => sum + decimalToNumber(pr.grandTotal), 0);
    const withholding = prs.reduce((sum, pr) => sum + paymentWithholding(pr), 0);
    const net = roundMoney(total - withholding);
    y = sectionTitle(doc, "PAYMENT SUMMARY", y + 8);
    drawTable(doc, [
      [label("Total Before VAT"), { text: `ETB ${formatMoney(subtotal)}`, align: "right" }],
      [label("VAT"), { text: `ETB ${formatMoney(vatAmount)}`, align: "right" }],
      [label("Total with VAT"), { text: `ETB ${formatMoney(total)}`, align: "right" }],
      [label("Withholding"), { text: `ETB ${formatMoney(withholding)}`, align: "right" }],
      [{ text: "NET PAYMENT", bold: true, fill: NAVY, color: "#FFFFFF" }, { text: `ETB ${formatMoney(net)}`, bold: true, fill: NAVY, color: "#FFFFFF", align: "right" }],
    ], [190, 337], y + 4);
    drawHeaderAndFooter(doc);
    doc.end();
  });
}

/** @deprecated Use generateMaterialRequestPdf */
export const generatePurchaseRequestPdf = generateMaterialRequestPdf;
