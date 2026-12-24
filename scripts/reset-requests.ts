import { google } from "googleapis";
import { PrismaClient } from "@prisma/client";
import dotenv from "dotenv";

dotenv.config();

const prisma = new PrismaClient();
const spreadsheetId = process.env.GOOGLE_SHEET_ID;

async function getSheetsClient() {
  const credentialsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (credentialsPath) {
    const auth = new google.auth.GoogleAuth({
      keyFile: credentialsPath,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
    return google.sheets({ version: "v4", auth });
  }

  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (!email || !privateKey) return null;

  const auth = new google.auth.JWT({
    email,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return google.sheets({ version: "v4", auth });
}

async function clearRequestSheetRows() {
  if (!spreadsheetId) throw new Error("GOOGLE_SHEET_ID is not configured");
  const sheets = await getSheetsClient();
  if (!sheets) throw new Error("Google Sheets credentials are not configured");

  const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId });
  const existingTabs = new Set((spreadsheet.data.sheets ?? []).map((sheet) => sheet.properties?.title));
  for (const requiredTab of ["Material Requests", "Purchase Requests"]) {
    if (!existingTabs.has(requiredTab)) throw new Error(`Required Google Sheets tab is missing: ${requiredTab}`);
  }

  // Preserve each tab's header and formatting while removing request data.
  for (const [tab, range] of [
    ["Material Requests", "'Material Requests'!A2:Z"],
    ["Purchase Requests", "'Purchase Requests'!A2:Z"],
    ["Price History", "'Price History'!A2:Z"],
  ]) {
    if (!existingTabs.has(tab)) {
      console.log(`Skipped missing optional sheet tab: ${tab}`);
      continue;
    }
    await sheets.spreadsheets.values.clear({ spreadsheetId, range });
    console.log(`Cleared ${range}`);
  }
}

async function main() {
  const [mrs, prs] = await Promise.all([
    prisma.materialRequest.findMany({ select: { id: true } }),
    prisma.purchaseRequest.findMany({ select: { id: true } }),
  ]);
  const mrIds = mrs.map(({ id }) => id);
  const prIds = prs.map(({ id }) => id);

  console.log(`Preparing to clear ${mrIds.length} MR(s) and ${prIds.length} PR(s).`);
  console.log("The database target is", new URL(process.env.DATABASE_URL!).hostname);

  // Clear request-linked sheet data before deleting the database source rows.
  await clearRequestSheetRows();

  const result = await prisma.$transaction(async (tx) => {
    const approvalHistory = await tx.approvalHistory.deleteMany({
      where: {
        OR: [
          ...(mrIds.length ? [{ materialRequestId: { in: mrIds } }] : []),
          ...(prIds.length ? [{ purchaseRequestId: { in: prIds } }] : []),
        ],
      },
    });
    const notifications = mrIds.length
      ? await tx.notification.deleteMany({ where: { materialRequestId: { in: mrIds } } })
      : { count: 0 };
    const activityLogs = await tx.activityLog.deleteMany({
      where: {
        OR: [
          { entityType: "MaterialRequest", entityId: { in: mrIds } },
          { entityType: "PurchaseRequest", entityId: { in: prIds } },
        ],
      },
    });
    const mrFormSteps = [
      "project_type", "project_name", "boq", "items_menu", "mr_add_boq",
      "item_combined_entry", "mr_pick_boq_section", "confirm_replace_all",
      "item_edit_all", "review", "item_quantity", "item_quantities_bulk",
      "item_units_bulk", "item_unit", "edit_item_name", "edit_item_qty",
      "edit_item_unit", "edit_item_all", "submitting",
    ];
    const drafts = await tx.formDraft.findMany({
      where: { flowType: { in: ["mr", "purchase"] } },
      select: { id: true, flowType: true, step: true, data: true },
    });
    let requestDrafts = 0;
    for (const draft of drafts) {
      if (draft.flowType === "purchase" || draft.step === "mr_saved" || mrFormSteps.includes(draft.step)) {
        await tx.formDraft.delete({ where: { id: draft.id } });
        requestDrafts += 1;
        continue;
      }

      const data = draft.data as Record<string, unknown>;
      if (Array.isArray(data?._savedMrDrafts)) {
        const { _savedMrDrafts: _discarded, ...retainedData } = data;
        await tx.formDraft.update({
          where: { id: draft.id },
          data: { data: retainedData as never },
        });
        requestDrafts += 1;
      }
    }
    const purchaseItems = await tx.purchaseRequestItem.deleteMany({});
    const purchaseRequests = await tx.purchaseRequest.deleteMany({});
    const materialItems = await tx.materialRequestItem.deleteMany({});
    const materialRequests = await tx.materialRequest.deleteMany({});

    return {
      approvalHistory: approvalHistory.count,
      notifications: notifications.count,
      activityLogs: activityLogs.count,
      requestDrafts,
      purchaseItems: purchaseItems.count,
      purchaseRequests: purchaseRequests.count,
      materialItems: materialItems.count,
      materialRequests: materialRequests.count,
    };
  });

  console.log("Cleared request records and related history:", result);
  console.log("The next generated request numbers will be MR-000001 and PR-000001.");
}

main()
  .catch((error) => {
    console.error("Request reset failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
