import { google } from "googleapis";
import type {
  MaterialRequest,
  MaterialRequestItem,
  PurchaseRequest,
  PurchaseRequestItem,
  Supplier,
  User,
} from "@prisma/client";
import { decimalToNumber, formatDate, formatMoney, getRequesterDisplayName } from "./calculations";

const SCOPES = ["https://www.googleapis.com/auth/spreadsheets"];

let lastSheetsInitError: string | null = null;

// ✅ Supports either key file path or raw JSON string for serverless (Vercel)
async function getSheetsClient() {
  lastSheetsInitError = null;
  const credentialsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  const credentialsJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();

  if (!credentialsPath && !credentialsJson) {
    lastSheetsInitError = "Neither GOOGLE_SERVICE_ACCOUNT_JSON nor GOOGLE_APPLICATION_CREDENTIALS is set in environment variables.";
    console.warn("Google Sheets credentials not configured (GOOGLE_APPLICATION_CREDENTIALS or GOOGLE_SERVICE_ACCOUNT_JSON)");
    return null;
  }

  try {
    let auth;
    if (credentialsJson) {
      let raw = credentialsJson;
      // Strip accidental surrounding single or double quotes from env var copy-paste
      if (
        (raw.startsWith("'") && raw.endsWith("'")) ||
        (raw.startsWith('"') && raw.endsWith('"'))
      ) {
        const inner = raw.slice(1, -1);
        if (inner.trim().startsWith("{")) {
          raw = inner;
        }
      }

      let credentials: any;
      try {
        credentials = JSON.parse(raw);
      } catch {
        try {
          credentials = JSON.parse(Buffer.from(raw, "base64").toString("utf-8"));
        } catch {
          // Handle raw multiline JSON where newlines inside private_key were pasted literally
          const normalized = raw.replace(/\r?\n/g, "\\n");
          try {
            credentials = JSON.parse(normalized);
          } catch {
            throw new Error("Invalid GOOGLE_SERVICE_ACCOUNT_JSON format. Must be valid JSON or base64-encoded JSON.");
          }
        }
      }
      if (credentials?.private_key && typeof credentials.private_key === "string") {
        credentials.private_key = credentials.private_key.replace(/\\n/g, "\n");
      }
      auth = new google.auth.GoogleAuth({
        credentials,
        scopes: SCOPES,
      });
    } else if (credentialsPath) {
      const fs = await import("fs");
      if (!fs.existsSync(credentialsPath)) {
        lastSheetsInitError = `GOOGLE_APPLICATION_CREDENTIALS file not found (${credentialsPath}) and GOOGLE_SERVICE_ACCOUNT_JSON is not set.`;
        console.warn(lastSheetsInitError);
        return null;
      }
      auth = new google.auth.GoogleAuth({
        keyFile: credentialsPath,
        scopes: SCOPES,
      });
    }
    return google.sheets({ version: "v4", auth });
  } catch (err: any) {
    lastSheetsInitError = err?.message || String(err);
    console.error("Failed to initialize Google Sheets client", err);
    return null;
  }
}

let SHEET_ID = process.env.GOOGLE_SHEET_ID;

function refreshSheetId(): string | undefined {
  SHEET_ID = process.env.GOOGLE_SHEET_ID || SHEET_ID;
  return SHEET_ID;
}

// ============================================================
// Sheet column definitions
// ============================================================

const MR_SHEET = "Material Requests";
const MR_HEADERS = [
  "MR Number",
  "MR Date",
  "Project",
  "Project Type",
  "BOQ",
  "Employee",
  "Material Line ID",
  "Material",
  "Quantity",
  "Unit",
  "Status",
  "Remarks",
];

const PR_SHEET = "Purchase Requests";
const PR_HEADERS = [
  "PR Number",         // A
  "Project Type",      // B
  "Project",           // C — Project Name
  "BOQ",               // D
  "Material",          // E — Item Name
  "Quantity",          // F
  "Unit",              // G
  "Unit Price (ETB)",  // H
  "Total Price (ETB)", // I — Item amount
  "VAT Status",        // J — Price Type (Excluding/Including VAT)
  "VAT (ETB)",         // K — VAT Amount
  "Total Amount (ETB)",// L — PR Grand Total
  "MR Date",           // M — Material Request date
  "PR Date",           // N — Purchase Request creation date
  "Status",            // O
  "Supplier Name",     // P
  "Supplier Phone",    // Q
  "PR Line ID",        // R
  "Payment Status",    // S
  "Payment Method",    // T
  "Petty Cash POI",    // U
  "Requested Payment Method", // V
  "Payment Order No.", // W
  "Withholding (3%) (ETB)", // X
  "Net Payment (ETB)", // Y
];

const SUPPLIER_SHEET = "Supplier Information";
const SUPPLIER_HEADERS = [
  "Supplier Name",
  "Company Name",
  "Phone",
  "VAT Registered",
  "Bank Name",
  "Bank Account",
  "Registration Date",
  "Status",
];

const PROJECT_SHEET = "Projects";
const PROJECT_HEADERS = [
  "Project Name",
  "Status",
  "BOQ Count",
  "BOQ References",
  "Registered Date",
];

const PRICE_HISTORY_SHEET = "Price History";
const PRICE_HISTORY_HEADERS = [
  "Material Name",
  "Supplier Name",
  "Quantity",
  "Unit",
  "Unit Price",
  "Price Type",
  "VAT %",
  "VAT Amount",
  "Final Price (Inc. VAT)",
  "Purchase Date",
  "PR Number",
  "Purchaser",
];

// Keep request and lookup tabs large enough for ongoing appends. Some sheets
// have been manually limited to 20 rows, which makes writes beyond that fail.
const MIN_WORKSHEET_ROWS = 1000;

// ============================================================
// Helpers
// ============================================================

async function getSheetId(sheets: any, title: string): Promise<number | null> {
  if (!SHEET_ID) return null;
  try {
    const spreadsheet = await sheets.spreadsheets.get({
      spreadsheetId: SHEET_ID,
    });
    const sheet = spreadsheet.data.sheets?.find(
      (s: any) => s.properties?.title === title
    );
    return sheet?.properties?.sheetId ?? null;
  } catch (err) {
    console.error(`Failed to get sheet ID for ${title}:`, err);
    return null;
  }
}

async function ensureWorksheet(sheets: any, title: string, headers: string[]) {
  if (!SHEET_ID) return;
  try {
    const spreadsheet = await sheets.spreadsheets.get({
      spreadsheetId: SHEET_ID,
    });
    const sheetExists = spreadsheet.data.sheets?.some(
      (s: any) => s.properties?.title === title
    );

    if (!sheetExists) {
      // Create the sheet
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: SHEET_ID,
        requestBody: {
          requests: [
            {
              addSheet: {
                properties: { title },
              },
            },
          ],
        },
      });

      // Write headers for new sheet
      await sheets.spreadsheets.values.update({
        spreadsheetId: SHEET_ID,
        range: `${title}!A1`,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: [headers] },
      });
    } else {
      const existingSheet = spreadsheet.data.sheets?.find(
        (s: any) => s.properties?.title === title
      );
      const currentRowCount = existingSheet?.properties?.gridProperties?.rowCount ?? 0;
      if (currentRowCount < MIN_WORKSHEET_ROWS && existingSheet?.properties?.sheetId != null) {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: SHEET_ID,
          requestBody: {
            requests: [
              {
                updateSheetProperties: {
                  properties: {
                    sheetId: existingSheet.properties.sheetId,
                    gridProperties: { rowCount: MIN_WORKSHEET_ROWS },
                  },
                  fields: "gridProperties.rowCount",
                },
              },
            ],
          },
        });
      }

      // Sheet exists — keep headers aligned with the current schema.
      const headerRes = await sheets.spreadsheets.values.get({
        spreadsheetId: SHEET_ID,
        range: `${title}!1:1`,
      });
      const existingHeaders: string[] = headerRes.data.values?.[0] ?? [];
      const headersChanged =
        existingHeaders.length !== headers.length ||
        existingHeaders.some((value, index) => value !== headers[index]);

      if (headersChanged) {
        await sheets.spreadsheets.values.update({
          spreadsheetId: SHEET_ID,
          range: `${title}!A1`,
          valueInputOption: "USER_ENTERED",
          requestBody: { values: [headers] },
        });
      }

      if (existingHeaders.length > headers.length) {
        const sheetId = await getSheetId(sheets, title);
        if (sheetId !== null) {
          await sheets.spreadsheets.batchUpdate({
            spreadsheetId: SHEET_ID,
            requestBody: {
              requests: [
                {
                  deleteDimension: {
                    range: {
                      sheetId,
                      dimension: "COLUMNS",
                      startIndex: headers.length,
                      endIndex: existingHeaders.length,
                    },
                  },
                },
              ],
            },
          });
        }
      }
    }

  } catch (err) {
    console.error(`Failed to ensure worksheet ${title}:`, err);
  }
}

export async function ensurePurchaseRequestSheetSchema(): Promise<void> {
  const currentSheetId = refreshSheetId();
  if (!currentSheetId) throw new Error("GOOGLE_SHEET_ID is not configured");
  const sheets = await getSheetsClient();
  if (!sheets) throw new Error("Google Sheets client could not be initialized");
  await ensureWorksheet(sheets, PR_SHEET, PR_HEADERS);
  const sheetId = await getSheetId(sheets, PR_SHEET);
  if (sheetId !== null) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: currentSheetId,
      requestBody: {
        requests: [
          {
            setDataValidation: {
              range: {
                sheetId,
                startRowIndex: 1,
                endRowIndex: MIN_WORKSHEET_ROWS,
                startColumnIndex: PR_HEADERS.length - 1,
                endColumnIndex: PR_HEADERS.length,
              },
            },
          },
        ],
      },
    });
  }
}

/**
 * Find the row index (1-based) of an existing record by its unique number
 * in column A. Returns null if not found.
 */
async function findRowByKey(
  sheets: any,
  sheetTitle: string,
  key: string,
  searchColumn: string = "A"
): Promise<number | null> {
  try {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: `${sheetTitle}!${searchColumn}:${searchColumn}`,
    });
    const rows: string[][] = res.data.values ?? [];
    for (let i = 1; i < rows.length; i++) {
      if (rows[i]?.[0] === key) return i + 1; // 1-based sheet row
    }
  } catch {
    // sheet may not exist yet
  }
  return null;
}

async function getNextEmptyRow(sheets: any, sheetTitle: string): Promise<number> {
  try {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: `${sheetTitle}!A:A`,
    });
    const rows = res.data.values ?? [];
    return rows.length + 1; // 1-based next row index
  } catch {
    return 2; // default to row 2
  }
}

/**
 * Upsert a single row identified by a key in searchColumn.
 * If the key exists, update that row in place.
 * If not found, write to the next empty row.
 */
async function upsertRow(
  sheets: any,
  sheetTitle: string,
  headers: string[],
  key: string,
  values: (string | number | boolean | null)[],
  searchColumn: string = "A"
) {
  if (!SHEET_ID) return;
  await ensureWorksheet(sheets, sheetTitle, headers);

  const existingRow = await findRowByKey(sheets, sheetTitle, key, searchColumn);
  const colCount = headers.length;

  const targetRow = existingRow ?? (await getNextEmptyRow(sheets, sheetTitle));
  const range = `${sheetTitle}!A${targetRow}:${colLetter(colCount)}${targetRow}`;

  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [values] },
  });
}

function colLetter(n: number): string {
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// ============================================================
// Sheet 1 — Material Requests
// ============================================================

/**
 * Delete ALL rows in MR_SHEET that belong to a given MR number (matched in column A).
 * This ensures stale items are removed before rewriting.
 */
async function deleteMrRows(sheets: any, mrNumber: string, throwOnError = false): Promise<void> {
  if (!SHEET_ID) return;
  try {
    // Get spreadsheet metadata to find the sheet's grid ID
    const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
    const sheetMeta = spreadsheet.data.sheets?.find(
      (s: any) => s.properties?.title === MR_SHEET
    );
    if (!sheetMeta) return;
    const sheetId = sheetMeta.properties?.sheetId;

    // Read column A to find all row indices matching this MR number
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: `${MR_SHEET}!A:A`,
    });
    const rows: string[][] = res.data.values ?? [];
    // Collect 0-based row indices (skip header row 0)
    const rowsToDelete: number[] = [];
    for (let i = 1; i < rows.length; i++) {
      if (rows[i]?.[0] === mrNumber) rowsToDelete.push(i);
    }
    if (rowsToDelete.length === 0) return;

    // Delete in reverse order so indices don't shift
    rowsToDelete.sort((a, b) => b - a);
    const requests = rowsToDelete.map((rowIdx) => ({
      deleteDimension: {
        range: {
          sheetId,
          dimension: "ROWS",
          startIndex: rowIdx,
          endIndex: rowIdx + 1,
        },
      },
    }));
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { requests },
    });
  } catch (err) {
    console.error(`Failed to delete MR rows for ${mrNumber}:`, err);
    if (throwOnError) throw err;
  }
}

/** Remove all Google Sheets rows for a deleted material request. */
export async function deleteMaterialRequestRows(mrNumber: string): Promise<void> {
  const sheetId = refreshSheetId();
  if (!sheetId) throw new Error("GOOGLE_SHEET_ID is not configured");
  const sheets = await getSheetsClient();
  if (!sheets) throw new Error(lastSheetsInitError ?? "Google Sheets is not available");
  await deleteMrRows(sheets, mrNumber, true);
}

/**
 * Delete all rows in PR_SHEET for a given PR number (matched in column A).
 * This keeps the sheet in sync without storing extra identifier columns.
 */
async function deletePrRows(sheets: any, prNumber: string, throwOnError = false): Promise<void> {
  if (!SHEET_ID) return;
  try {
    const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
    const sheetMeta = spreadsheet.data.sheets?.find(
      (s: any) => s.properties?.title === PR_SHEET
    );
    if (!sheetMeta) return;
    const sheetId = sheetMeta.properties?.sheetId;

    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: `${PR_SHEET}!A:A`,
    });
    const rows: string[][] = res.data.values ?? [];
    const rowsToDelete: number[] = [];
    for (let i = 1; i < rows.length; i++) {
      if (rows[i]?.[0] === prNumber) rowsToDelete.push(i);
    }
    if (rowsToDelete.length === 0) return;

    rowsToDelete.sort((a, b) => b - a);
    const requests = rowsToDelete.map((rowIdx) => ({
      deleteDimension: {
        range: {
          sheetId,
          dimension: "ROWS",
          startIndex: rowIdx,
          endIndex: rowIdx + 1,
        },
      },
    }));
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { requests },
    });
  } catch (err) {
    console.error(`Failed to delete PR rows for ${prNumber}:`, err);
    if (throwOnError) throw err;
  }
}

/** Remove all Google Sheets rows for a deleted or temporarily edited PR. */
export async function deletePurchaseRequestRows(prNumber: string): Promise<void> {
  const sheetId = refreshSheetId();
  if (!sheetId) throw new Error("GOOGLE_SHEET_ID is not configured");
  const sheets = await getSheetsClient();
  if (!sheets) throw new Error(lastSheetsInitError ?? "Google Sheets is not available");
  await deletePrRows(sheets, prNumber, true);
}

export async function upsertMaterialRequestRows(
  mr: MaterialRequest & {
    items: MaterialRequestItem[];
    requestedBy: User;
    approvedBy?: User | null;
  },
  options?: {
    rejectionReason?: string;
    approvedByName?: string;
  }
) {
  const currentSheetId = refreshSheetId();
  if (!currentSheetId) {
    console.warn("Google Sheets: GOOGLE_SHEET_ID not set, skipping MR upsert");
    return;
  }
  const sheets = await getSheetsClient();
  if (!sheets) {
    console.warn("Google Sheets: client not available, skipping MR upsert");
    return;
  }

  await ensureWorksheet(sheets, MR_SHEET, MR_HEADERS);

  const requester = getRequesterDisplayName(mr);
  const status = formatMrStatus(mr.status);

  try {
    // First, get all existing rows to find which keys already exist
    const [allRowsRes, sheetId] = await Promise.all([
      sheets.spreadsheets.values.get({
        spreadsheetId: currentSheetId,
        range: `${MR_SHEET}!A:${colLetter(MR_HEADERS.length)}`,
      }),
      getSheetId(sheets, MR_SHEET),
    ]);
    const allRows = allRowsRes.data.values ?? [];

    // Create a map of key to row index
    const keyToRowMap = new Map<string, number>();
    // Column G is index 6 (0-based)
    for (let i = 1; i < allRows.length; i++) { // skip header row (i=0)
      const key = allRows[i][6];
      if (key) {
        keyToRowMap.set(key, i + 1); // +1 to convert to 1-based
      }
    }

    // Determine next available row (if needed)
    let nextRow = allRows.length + 1; // 1-based

    // Prepare batch update requests
    const requests: any[] = [];

    // Process each item
    for (let idx = 0; idx < mr.items.length; idx++) {
      const item = mr.items[idx];
      const rowKey = item.lineId ?? `${mr.mrNumber}/${idx + 1}`;
      const sheetItem = getSheetBoqAndMaterial(item.itemName, mr.boq ?? "");

      const values = [
        mr.mrNumber,
        formatDate(mr.requestDate),
        mr.projectName,
        mr.projectType ?? "",
        sheetItem.boq,
        requester,
        rowKey,
        sheetItem.material,
        decimalToNumber(item.quantity),
        item.unit,
        status,
        options?.rejectionReason ?? "",
      ];

      let targetRow = keyToRowMap.get(rowKey);
      if (!targetRow) {
        targetRow = nextRow;
        nextRow++;
      }

      // Add update request to batch
      requests.push({
        updateCells: {
          range: {
            sheetId,
            startRowIndex: targetRow - 1,
            endRowIndex: targetRow,
            startColumnIndex: 0,
            endColumnIndex: MR_HEADERS.length,
          },
          rows: [
            {
              values: values.map(v => {
                if (v === null || v === undefined) return { userEnteredValue: { stringValue: "" } };
                if (typeof v === "number") return { userEnteredValue: { numberValue: v } };
                if (typeof v === "boolean") return { userEnteredValue: { boolValue: v } };
                return { userEnteredValue: { stringValue: String(v) } };
              }),
            },
          ],
          fields: "userEnteredValue",
        },
      });
    }

    // Execute batch update if there are requests
    if (requests.length > 0 && sheetId !== null) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: currentSheetId,
        requestBody: { requests },
      });
    }

    console.log(`Synced ${mr.items.length} MR rows for ${mr.mrNumber} to Google Sheets`);
  } catch (err) {
    console.error("Error syncing MR to Google Sheets", err);
  }
}

/** Legacy alias kept for backward compatibility */
export async function appendMaterialRequestRows(
  mr: MaterialRequest & { items: MaterialRequestItem[]; requestedBy: User }
) {
  return upsertMaterialRequestRows(mr);
}

function formatMrStatus(status: string): string {
  switch (status) {
    case "PENDING_APPROVAL": return "Pending";
    case "APPROVED_FOR_PURCHASING": return "Approved";
    case "WAITING_FINAL_APPROVAL": return "Pending";
    case "COMPLETED": return "Completed";
    case "REJECTED": return "Rejected";
    default: return "Pending";
  }
}

/**
 * Full resync of MR sheet in ascending MR number order.
 * Call this once from an admin command to fix sheet ordering.
 */
export async function syncAllMrRowsInOrder(): Promise<number> {
  const sheetId = process.env.GOOGLE_SHEET_ID || SHEET_ID;
  if (!sheetId) throw new Error("GOOGLE_SHEET_ID is not configured in environment variables.");
  const sheets = await getSheetsClient();
  if (!sheets) throw new Error(`Google Sheets client could not be initialized. ${lastSheetsInitError || "Please check GOOGLE_SERVICE_ACCOUNT_JSON in environment variables."}`);

  await ensureWorksheet(sheets, MR_SHEET, MR_HEADERS);

  const { default: prisma } = await import("./prisma");
  const allMrs = await prisma.materialRequest.findMany({
    include: { items: true, requestedBy: true },
    orderBy: { createdAt: "asc" },
  });

  // Sort numerically by MR number
  allMrs.sort((a, b) => {
    const numA = parseInt(a.mrNumber.replace(/^MR-0*/i, ""), 10) || 0;
    const numB = parseInt(b.mrNumber.replace(/^MR-0*/i, ""), 10) || 0;
    return numA - numB;
  });

  const mrRows: (string | number)[][] = [];
  for (const mr of allMrs) {
    const requester = getRequesterDisplayName(mr);
    const status = formatMrStatus(mr.status);
    for (let idx = 0; idx < mr.items.length; idx++) {
      const item = mr.items[idx];
      const rowKey = item.lineId || `${mr.mrNumber}/${idx + 1}`;
      const sheetItem = getSheetBoqAndMaterial(item.itemName, mr.boq || "");
      mrRows.push([
        mr.mrNumber,
        formatDate(mr.requestDate),
        mr.projectName,
        mr.projectType || "",
        sheetItem.boq,
        requester,
        rowKey,
        sheetItem.material,
        decimalToNumber(item.quantity),
        item.unit,
        status,
        "",
      ]);
    }
  }

  // Clear existing rows (A2:L) to rebuild from scratch in ascending order
  try {
    await sheets.spreadsheets.values.clear({
      spreadsheetId: sheetId,
      range: `${MR_SHEET}!A2:L`,
    });
  } catch (err) {
    console.error("Error clearing MR sheet:", err);
  }

  if (mrRows.length > 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `${MR_SHEET}!A2:L${mrRows.length + 1}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: mrRows },
    });
  }

  console.log(`Full MR sheet resync complete: ${allMrs.length} MRs (${mrRows.length} rows)`);
  return allMrs.length;
}

/**
 * Full resync of PR sheet in ascending order.
 */
export async function syncAllPrRowsInOrder(): Promise<number> {
  const sheetId = process.env.GOOGLE_SHEET_ID || SHEET_ID;
  if (!sheetId) throw new Error("GOOGLE_SHEET_ID is not configured in environment variables.");
  const sheets = await getSheetsClient();
  if (!sheets) throw new Error(`Google Sheets client could not be initialized. ${lastSheetsInitError || "Please check GOOGLE_SERVICE_ACCOUNT_JSON in environment variables."}`);

  await ensureWorksheet(sheets, PR_SHEET, PR_HEADERS);

  const { default: prisma } = await import("./prisma");
  const allPrs = await prisma.purchaseRequest.findMany({
    include: {
      items: true,
      purchaser: true,
      approvedBy: true,
      materialRequest: { include: { requestedBy: true } },
      pettyCashOrder: true,
    },
    orderBy: { createdAt: "asc" },
  });

  allPrs.sort((a, b) => {
    const numA = parseInt(a.prNumber.replace(/^PR-0*/i, ""), 10) || 0;
    const numB = parseInt(b.prNumber.replace(/^PR-0*/i, ""), 10) || 0;
    return numA - numB;
  });

  const prRows: (string | number)[][] = [];
  for (const pr of allPrs) {
    const status = formatPrStatus(pr.status);
    for (const item of pr.items) {
      const qty = decimalToNumber(item.quantity);
      const unitPrice = decimalToNumber(item.unitPrice);
      const vatAmount = decimalToNumber((item as any).vatAmount || 0);
      const itemTotal = decimalToNumber(item.amount);
      const baseAmount = Math.round((itemTotal - vatAmount) * 100) / 100;
      const priceType = (item as any).priceType || "Excluding VAT";
      const mr = pr.materialRequest as any;
      const sheetItem = getSheetBoqAndMaterial(item.itemName, mr?.boq || "");

      prRows.push([
        pr.prNumber,                                  // A — PR Number
        mr?.projectType || "",                        // B — Project Type
        mr?.projectName || "",                        // C — Project
        sheetItem.boq,                                // D — BOQ
        sheetItem.material,                           // E — Material
        qty,                                          // F — Quantity
        item.unit,                                    // G — Unit
        unitPrice,                                    // H — Unit Price
        baseAmount,                                   // I — Total Price
        priceType,                                    // J — VAT Status
        vatAmount,                                    // K — VAT
        itemTotal,                                    // L — Total Amount
        formatDate(mr?.requestDate ?? pr.createdAt),  // M — MR Date
        formatDate(pr.createdAt),                     // N — PR Date
        status,                                       // O — Status
        pr.supplierName,                              // P — Supplier Name
        pr.supplierPhone || "",                       // Q — Supplier Phone
        (item as any).lineId || "",                   // R — PR Line ID
        pr.paymentStatus === "PAID" ? "Paid" : "Unpaid", // S — Payment Status
        formatPaymentMethod(pr.paymentMethod),          // T — Payment Method
        pr.pettyCashOrder?.poiNumber ?? "",             // U — Petty Cash POI
        formatPaymentMethod(pr.requestedPaymentMethod),  // V — Requested Payment Method
        pr.paymentOrderNumber ?? "",                   // W — Payment Order No.
        pr.paymentStatus === "PAID" ? formatMoney(Number(pr.withholdingAmount)) : "", // X — Withholding
        pr.paymentStatus === "PAID" ? formatMoney(Number(pr.netPaymentAmount)) : "", // Y — Net Payment
      ]);
    }
  }

  try {
    await sheets.spreadsheets.values.clear({
      spreadsheetId: sheetId,
      range: `${PR_SHEET}!A2:Y`,
    });
  } catch (err) {
    console.error("Error clearing PR sheet:", err);
  }

  if (prRows.length > 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `${PR_SHEET}!A2:Y${prRows.length + 1}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: prRows },
    });
  }

  console.log(`Full PR sheet resync complete: ${allPrs.length} PRs (${prRows.length} rows)`);
  return allPrs.length;
}

// ============================================================
// Sheet 2 — Purchase Requests
// ============================================================

export async function upsertPurchaseRequestRows(
  pr: PurchaseRequest & {
    items: PurchaseRequestItem[];
    purchaser: User;
    approvedBy: User | null;
    materialRequest: MaterialRequest & { requestedBy: User };
      pettyCashOrder?: { poiNumber: string } | null;
  },
  options?: { rejectionReason?: string }
) {
  const currentSheetId = refreshSheetId();
  if (!currentSheetId) {
    console.warn("Google Sheets: GOOGLE_SHEET_ID not set, skipping PR upsert");
    return;
  }
  const sheets = await getSheetsClient();
  if (!sheets) {
    console.warn("Google Sheets: client not available, skipping PR upsert");
    return;
  }

  const status = formatPrStatus(pr.status);

  try {
    await ensureWorksheet(sheets, PR_SHEET, PR_HEADERS);
    await deletePrRows(sheets, pr.prNumber);

    const rows: (string | number)[][] = [];

    for (const item of pr.items) {
      const qty = decimalToNumber(item.quantity);
      const unitPrice = decimalToNumber(item.unitPrice);
      const vatAmount = decimalToNumber((item as any).vatAmount ?? 0);
      const itemTotal = decimalToNumber(item.amount);
      const baseAmount = Math.round((itemTotal - vatAmount) * 100) / 100;
      const priceType = (item as any).priceType ?? "Excluding VAT";
      const mr = pr.materialRequest as any;
      const sheetItem = getSheetBoqAndMaterial(item.itemName, mr.boq ?? "");

      rows.push([
        pr.prNumber,                                  // A — PR Number
        mr.projectType ?? "",                         // B — Project Type
        mr.projectName ?? "",                         // C — Project
        sheetItem.boq,                                // D — BOQ
        sheetItem.material,                           // E — Material
        qty,                                          // F — Quantity
        item.unit,                                    // G — Unit
        unitPrice,                                    // H — Unit Price
        baseAmount,                                   // I — Total Price
        priceType,                                    // J — VAT Status
        vatAmount,                                    // K — VAT
        itemTotal,                                    // L — Total Amount
        formatDate(mr.requestDate ?? pr.createdAt),   // M — MR Date
        formatDate(pr.createdAt),                     // N — PR Date
        status,                                       // O — Status
        pr.supplierName,                              // P — Supplier Name
        pr.supplierPhone ?? "",                       // Q — Supplier Phone
        (item as any).lineId ?? "",                            // R — PR Line ID
        pr.paymentStatus === "PAID" ? "Paid" : "Unpaid", // S — Payment Status
        formatPaymentMethod(pr.paymentMethod),          // T — Payment Method
        pr.pettyCashOrder?.poiNumber ?? "",             // U — Petty Cash POI
        formatPaymentMethod(pr.requestedPaymentMethod),  // V — Requested Payment Method
        pr.paymentOrderNumber ?? "",                   // W — Payment Order No.
        pr.paymentStatus === "PAID" ? formatMoney(Number(pr.withholdingAmount)) : "", // X — Withholding
        pr.paymentStatus === "PAID" ? formatMoney(Number(pr.netPaymentAmount)) : "", // Y — Net Payment
      ]);
    }

    if (rows.length > 0) {
      const startRow = await getNextEmptyRow(sheets, PR_SHEET);
      const endRow = startRow + rows.length - 1;
      await sheets.spreadsheets.values.update({
        spreadsheetId: currentSheetId,
        range: `${PR_SHEET}!A${startRow}:${colLetter(PR_HEADERS.length)}${endRow}`,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: rows },
      });
    }

    console.log(`Synced ${pr.items.length} PR rows for ${pr.prNumber} to Google Sheets`);
  } catch (err) {
    console.error("Error syncing PR to Google Sheets", err);
  }
}

/** Legacy alias for backward compatibility */
export async function appendCompletedPurchaseRows(
  pr: PurchaseRequest & {
    items: PurchaseRequestItem[];
    purchaser: User;
    approvedBy: User | null;
    materialRequest: MaterialRequest & { requestedBy: User; items: MaterialRequestItem[] };
  }
) {
  return upsertPurchaseRequestRows(pr as any);
}

function formatPrStatus(status: string): string {
  switch (status) {
    case "APPROVED": return "Approved";
    case "REJECTED": return "Rejected";
    default: return "Pending";
  }
}

function formatPaymentMethod(method: string | null | undefined): string {
  switch (method) {
    case "CASH": return "Cash";
    case "CHECK": return "Check";
    case "CARD": return "Credit (Loan)";
    default: return "";
  }
}

/** Split the legacy BOQ section prefix from a material name for sheet columns. */
function getSheetBoqAndMaterial(itemName: string, fallbackBoq = "") {
  const match = itemName.match(/^\[([^\]]+)\]\s*(.*)$/);
  return match
    ? { boq: match[1].trim() || fallbackBoq, material: match[2].trim() }
    : { boq: fallbackBoq, material: itemName };
}

// ============================================================
// Sheet 3 — Supplier Information
// ============================================================

export async function appendSupplierRow(supplier: Supplier | any) {
  if (!SHEET_ID) return;
  const sheets = await getSheetsClient();
  if (!sheets) return;

  await ensureWorksheet(sheets, SUPPLIER_SHEET, SUPPLIER_HEADERS);

  const isVat = Boolean(supplier.vatRegistered || supplier.vatReceiptNumber);
  const row = [
    supplier.name,
    supplier.companyName ?? "",
    supplier.phone ?? "",
    isVat ? "Yes" : "No",
    supplier.bankName ?? "",
    supplier.accountNumber ?? "",
    formatDate(supplier.createdAt ?? new Date()),
    supplier.isActive ? "Active" : "Inactive",
  ];

  try {
    // Upsert by supplier name
    await upsertRow(sheets, SUPPLIER_SHEET, SUPPLIER_HEADERS, supplier.name, row);
    console.log(`Synced supplier ${supplier.name} to Google Sheets`);
  } catch (err) {
    console.error("Error syncing supplier to Google Sheets", err);
  }
}

// ============================================================
// Sheet 4 — Projects
// ============================================================

export async function upsertProjectRow(project: {
  id?: string;
  name: string;
  isActive: boolean;
  boqList?: string[];
  createdAt?: Date;
}) {
  if (!SHEET_ID) return;
  const sheets = await getSheetsClient();
  if (!sheets) return;

  await ensureWorksheet(sheets, PROJECT_SHEET, PROJECT_HEADERS);

  const boqs = project.boqList ?? [];
  const row = [
    project.name,
    project.isActive ? "Active" : "Inactive",
    boqs.length,
    boqs.join(", "),
    formatDate(project.createdAt ?? new Date()),
  ];

  try {
    await upsertRow(sheets, PROJECT_SHEET, PROJECT_HEADERS, project.name, row);
    console.log(`Synced project ${project.name} to Google Sheets`);
  } catch (err) {
    console.error("Error syncing project to Google Sheets", err);
  }
}

export async function deleteProjectRow(projectName: string) {
  if (!SHEET_ID) return;
  const sheets = await getSheetsClient();
  if (!sheets) return;

  try {
    const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
    const sheetMeta = spreadsheet.data.sheets?.find(
      (s: any) => s.properties?.title === PROJECT_SHEET
    );
    if (!sheetMeta) return;
    const sheetId = sheetMeta.properties?.sheetId;

    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: `${PROJECT_SHEET}!A:A`,
    });
    const rows: string[][] = res.data.values ?? [];
    for (let i = 1; i < rows.length; i++) {
      if (rows[i]?.[0] === projectName) {
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: SHEET_ID,
          requestBody: {
            requests: [
              {
                deleteDimension: {
                  range: {
                    sheetId,
                    dimension: "ROWS",
                    startIndex: i,
                    endIndex: i + 1,
                  },
                },
              },
            ],
          },
        });
        console.log(`Deleted project row ${projectName} from Google Sheets`);
        break;
      }
    }
  } catch (err) {
    console.error(`Failed to delete project row ${projectName}:`, err);
  }
}

export async function syncAllProjectsInOrder(): Promise<number> {
  const sheetId = process.env.GOOGLE_SHEET_ID || SHEET_ID;
  if (!sheetId) throw new Error("GOOGLE_SHEET_ID is not configured in environment variables.");
  const sheets = await getSheetsClient();
  if (!sheets) throw new Error(`Google Sheets client could not be initialized. ${lastSheetsInitError || "Please check GOOGLE_SERVICE_ACCOUNT_JSON in environment variables."}`);

  await ensureWorksheet(sheets, PROJECT_SHEET, PROJECT_HEADERS);

  const { default: prisma } = await import("./prisma");
  const projects = await prisma.project.findMany({
    orderBy: { name: "asc" },
  });

  const rows = projects.map((p) => {
    const boqs = p.boqList ?? [];
    return [
      p.name,
      p.isActive ? "Active" : "Inactive",
      boqs.length,
      boqs.join(", "),
      formatDate(p.createdAt ?? new Date()),
    ];
  });

  try {
    await sheets.spreadsheets.values.clear({
      spreadsheetId: sheetId,
      range: `${PROJECT_SHEET}!A2:E`,
    });
    if (rows.length > 0) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: sheetId,
        range: `${PROJECT_SHEET}!A2:E${rows.length + 1}`,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: rows },
      });
    }
  } catch (err) {
    console.error("Error clearing or updating Project sheet:", err);
  }

  console.log(`Full Project sheet resync complete: ${projects.length} projects`);
  return projects.length;
}

export async function syncAllSuppliersInOrder(): Promise<number> {
  const sheetId = process.env.GOOGLE_SHEET_ID || SHEET_ID;
  if (!sheetId) throw new Error("GOOGLE_SHEET_ID is not configured in environment variables.");
  const sheets = await getSheetsClient();
  if (!sheets) throw new Error(`Google Sheets client could not be initialized. ${lastSheetsInitError || "Please check GOOGLE_SERVICE_ACCOUNT_JSON in environment variables."}`);

  await ensureWorksheet(sheets, SUPPLIER_SHEET, SUPPLIER_HEADERS);

  const { default: prisma } = await import("./prisma");
  const suppliers = await prisma.supplier.findMany({
    orderBy: { name: "asc" },
  });

  const rows = suppliers.map((s) => [
    s.name,
    s.companyName ?? "",
    s.phone ?? "",
    s.vatRegistered ? "Yes" : "No",
    s.bankName ?? "",
    s.accountNumber ?? "",
    formatDate(s.createdAt ?? new Date()),
    s.isActive ? "Active" : "Inactive",
  ]);

  try {
    await sheets.spreadsheets.values.clear({
      spreadsheetId: sheetId,
      range: `${SUPPLIER_SHEET}!A2:H`,
    });
    if (rows.length > 0) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: sheetId,
        range: `${SUPPLIER_SHEET}!A2:H${rows.length + 1}`,
        valueInputOption: "USER_ENTERED",
        requestBody: { values: rows },
      });
    }
  } catch (err) {
    console.error("Error clearing or updating Supplier sheet:", err);
  }

  console.log(`Full Supplier sheet resync complete: ${suppliers.length} suppliers`);
  return suppliers.length;
}

// ============================================================
// Sheet 5 — Price History
// ============================================================

export async function appendPriceHistoryRows(
  pr: PurchaseRequest & {
    items: PurchaseRequestItem[];
    purchaser: User;
  }
) {
  if (!SHEET_ID) return;
  const sheets = await getSheetsClient();
  if (!sheets) return;

  await ensureWorksheet(sheets, PRICE_HISTORY_SHEET, PRICE_HISTORY_HEADERS);

  const purchaseDate = pr.approvalDate ? formatDate(pr.approvalDate) : formatDate(pr.updatedAt);

  try {
    const rows = pr.items.map((item) => {
      const qty = decimalToNumber(item.quantity);
      const unitPrice = decimalToNumber(item.unitPrice);
      const vatPct = decimalToNumber((item as any).vatPct ?? 15);
      const vatAmount = decimalToNumber((item as any).vatAmount ?? 0);
      const grandTotal = decimalToNumber(item.amount);
      const priceType = (item as any).priceType ?? "Excluding VAT";

      return [
        item.itemName,
        pr.supplierName,
        qty,
        item.unit,
        unitPrice,
        priceType,
        vatPct,
        vatAmount,
        grandTotal,
        purchaseDate,
        pr.prNumber,
        pr.purchaser.fullName,
      ];
    });

    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: `${PRICE_HISTORY_SHEET}!A:L`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: rows },
    });
    console.log(`Recorded ${rows.length} Price History rows for ${pr.prNumber}`);
  } catch (err) {
    console.error("Error appending Price History to Google Sheets", err);
  }
}
