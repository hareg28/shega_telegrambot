import type { UserRole } from "@prisma/client";

function parseTelegramIds(raw: string | undefined): bigint[] {
  return (raw ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => BigInt(id));
}

export function getAdminTelegramIds(): bigint[] {
  return parseTelegramIds(process.env.ADMIN_TELEGRAM_IDS);
}

export function isAdminTelegramId(telegramId: bigint): boolean {
  return getAdminTelegramIds().includes(telegramId);
}

export function getPurchaserTelegramIds(): bigint[] {
  return parseTelegramIds(process.env.PURCHASER_TELEGRAM_IDS);
}

export function getViewerTelegramIds(): bigint[] {
  return parseTelegramIds(process.env.VIEWER_TELEGRAM_IDS);
}

function parseOptionalChatId(raw: string | undefined): bigint | null {
  const value = raw?.trim();
  if (!value || !/^-?\d+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

/** Optional Telegram group/supergroup used for MR visibility updates. */
export function getMrNotificationGroupChatId(): bigint | null {
  return parseOptionalChatId(
    process.env.TELEGRAM_MR_NOTIFICATION_GROUP_ID ?? process.env.TELEGRAM_NOTIFICATION_GROUP_ID
  );
}

/** Optional Telegram group/supergroup used for PR visibility updates. */
export function getPrNotificationGroupChatId(): bigint | null {
  return parseOptionalChatId(process.env.TELEGRAM_PR_NOTIFICATION_GROUP_ID);
}

export function resolveRoleFromTelegramId(telegramId: bigint): UserRole {
  if (getAdminTelegramIds().includes(telegramId)) return "ADMINISTRATOR";
  if (getPurchaserTelegramIds().includes(telegramId)) return "PURCHASER";
  if (getViewerTelegramIds().includes(telegramId)) return "VIEWER";
  return "REQUESTER";
}

import path from "path";

export function getCompanyName(): string {
  return (
    process.env.COMPANY_NAME ??
    "Shega Interiors Design and Building PLC"
  );
}

export function getLogoPath(): string | null {
  const logoPath = process.env.LOGO_PATH ?? path.join(process.cwd(), "public", "shega-logo.jpg");
  try {
    const fs = require("fs");
    if (fs.existsSync(logoPath)) {
      return logoPath;
    }
  } catch (e) {
    // ignore, no logo
  }
  return null;
}

export type BotMode = "polling" | "webhook";

/** How the bot receives Telegram updates. Use `polling` for local testing. */
export function getBotMode(): BotMode {
  const mode = process.env.BOT_MODE?.toLowerCase();
  if (mode === "polling" || mode === "webhook") return mode;
  return "webhook";
}

export function isPollingMode(): boolean {
  return getBotMode() === "polling";
}

export function isWebhookMode(): boolean {
  return getBotMode() === "webhook";
}
