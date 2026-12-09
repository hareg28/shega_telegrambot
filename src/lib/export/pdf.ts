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

type Cell = { text: string; align?: "left" | "center" | "right"; bold?: boolean };

const PAGE_MARGIN = 40;
const CONTENT_WIDTH = 515;
const BOTTOM_MARGIN = 48;
const TABLE_FONT_SIZE = 8.5;
const CELL_PADDING = 5;

function asText(value: unknown): string {
  return value === null || value === undefined || value === "" ? "N/A" : String(value);
}

/** Draws a bordered, wrapping table and repeats its header after a page break. */
function drawTable(
  doc: PDFKit.PDFDocument,
  headers: Cell[],
  rows: Cell[][],
  widths: number[],
  startY: number
): number {
  const drawHeader = (y: number) => {
    doc.font("Helvetica-Bold").fontSize(TABLE_FONT_SIZE);
    let x = PAGE_MARGIN;
    headers.forEach((cell, index) => {
      doc.rect(x, y, widths[index], 22).fillAndStroke("#E8E8E8", "#111111");
      doc.fillColor("#111111").text(cell.text, x + CELL_PADDING, y + 7, {
        width: widths[index] - CELL_PADDING * 2,
        align: cell.align ?? "center",
        lineBreak: false,
      });
      x += widths[index];
    });
    return y + 22;
  };

  let y = drawHeader(startY);
  for (const row of rows) {
    doc.fontSize(TABLE_FONT_SIZE);
    const rowHeight = Math.max(
      22,
      ...row.map((cell, index) =>
        doc.heightOfString(cell.text, {
          width: widths[index] - CELL_PADDING * 2,
          align: cell.align ?? "left",
        }) + CELL_PADDING * 2
      )
    );

    if (y + rowHeight > doc.page.height - BOTTOM_MARGIN) {
      doc.addPage();
      y = drawHeader(PAGE_MARGIN);
    }

    let x = PAGE_MARGIN;
    row.forEach((cell, index) => {
      doc.rect(x, y, widths[index], rowHeight).stroke("#111111");
      doc.font(cell.bold ? "Helvetica-Bold" : "Helvetica").fillColor("#111111").text(
        cell.text,
        x + CELL_PADDING,
        y + CELL_PADDING,
        {
          width: widths[index] - CELL_PADDING * 2,
          align: cell.align ?? "left",
        }
      );
      x += widths[index];
    });
    y += rowHeight;
  }
  return y;
}

function sectionTitle(doc: PDFKit.PDFDocument, title: string, y: number): number {
  // Keep a section title, its table header, and at least one row together.
  if (y + 67 > doc.page.height - BOTTOM_MARGIN) {
    doc.addPage();
    y = PAGE_MARGIN;
  }
  doc.font("Helvetica-Bold").fontSize(11).fillColor("#111111").text(title, PAGE_MARGIN, y);
  doc.moveTo(PAGE_MARGIN, y + 17).lineTo(PAGE_MARGIN + CONTENT_WIDTH, y + 17).stroke("#111111");
  return y + 23;
}

export async function generateMaterialRequestPdf(mr: MRFull): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: PAGE_MARGIN, size: "A4" });
    const chunks: Buffer[] = [];

    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.font("Helvetica-Bold").fontSize(17).fillColor("#111111").text(getCompanyName(), {
      align: "center",
    });
    doc.font("Helvetica-Bold").fontSize(13).text("Material Request", { align: "center" });
    doc.moveDown(1);

    let y = doc.y;
    y = drawTable(
      doc,
      [{ text: "Request information", bold: true }, { text: "Details", bold: true }],
      [
        [{ text: "MR Number", bold: true }, { text: mr.mrNumber }],
        [{ text: "Project", bold: true }, { text: mr.projectName }],
        [{ text: "Project Type", bold: true }, { text: asText(mr.projectType) }],
        [{ text: "BOQ", bold: true }, { text: asText(mr.boq) }],
        [{ text: "Request Date", bold: true }, { text: formatDate(mr.requestDate) }],
        [{ text: "Requested By", bold: true }, { text: getRequesterDisplayName(mr) }],
        [{ text: "Status", bold: true }, { text: statusLabel(mr.status) }],
      ],
      [155, 360],
      y
    );

    y = sectionTitle(doc, "Materials", y + 14);
    y = drawTable(
      doc,
      [
        { text: "#" }, { text: "Line ID" }, { text: "Material / Description" },
        { text: "Quantity" }, { text: "UOM" },
      ],
      mr.items.map((item, index) => [
        { text: String(index + 1), align: "center" },
        { text: asText(item.lineId), align: "center" },
        { text: item.itemName },
        { text: String(decimalToNumber(item.quantity)), align: "right" },
        { text: item.unit, align: "center" },
      ]),
      [30, 100, 260, 70, 55],
      y
    );

    for (const pr of mr.purchaseRequests ?? []) {
      y = sectionTitle(doc, `Purchase Request: ${pr.prNumber}`, y + 16);
      y = drawTable(
        doc,
        [{ text: "Purchase information", bold: true }, { text: "Details", bold: true }],
        [
          [{ text: "Status", bold: true }, { text: statusLabel(pr.status) }],
          [{ text: "Supplier", bold: true }, { text: pr.supplierName }],
          [{ text: "Phone", bold: true }, { text: asText(pr.supplierPhone) }],
          [{ text: "VAT Receipt", bold: true }, { text: asText(pr.vatReceiptNumber) }],
          [{ text: "Account", bold: true }, { text: asText(pr.accountNumber) }],
        ],
        [155, 360],
        y
      );

      y = sectionTitle(doc, "Purchase Items", y + 14);
      y = drawTable(
        doc,
        [
          { text: "#" }, { text: "Material / Description" }, { text: "Qty" },
          { text: "UOM" }, { text: "Unit Price (ETB)" }, { text: "Amount (ETB)" },
        ],
        pr.items.map((item, index) => [
          { text: String(index + 1), align: "center" },
          { text: item.itemName },
          { text: String(decimalToNumber(item.quantity)), align: "right" },
          { text: item.unit, align: "center" },
          { text: formatMoney(item.unitPrice), align: "right" },
          { text: formatMoney(item.amount), align: "right" },
        ]),
        [25, 205, 40, 45, 100, 100],
        y
      );

      y = sectionTitle(doc, "Cost and Delivery Summary", y + 14);
      y = drawTable(
        doc,
        [{ text: "Summary", bold: true }, { text: "Details", bold: true }],
        [
          [{ text: "Subtotal", bold: true }, { text: `ETB ${formatMoney(pr.subtotal)}`, align: "right" }],
          [{ text: `VAT (${pr.vatStatus})`, bold: true }, { text: `ETB ${formatMoney(pr.vatAmount)}`, align: "right" }],
          [{ text: "Grand Total", bold: true }, { text: `ETB ${formatMoney(pr.grandTotal)}`, align: "right", bold: true }],
          [{ text: "Expected Delivery", bold: true }, { text: asText((pr as any).expectedDeliveryDate ? formatDate((pr as any).expectedDeliveryDate) : null) }],
          [{ text: "Delivery Remarks", bold: true }, { text: asText((pr as any).deliveryRemarks) }],
          [{ text: "Purchaser", bold: true }, { text: pr.purchaser.fullName }],
          [{ text: "Approval Date", bold: true }, { text: asText(pr.approvalDate ? formatDate(pr.approvalDate) : null) }],
          [{ text: "Approved By", bold: true }, { text: asText(pr.approvedBy?.fullName) }],
        ],
        [180, 335],
        y
      );
    }

    doc.end();
  });
}

/** @deprecated Use generateMaterialRequestPdf */
export const generatePurchaseRequestPdf = generateMaterialRequestPdf;
