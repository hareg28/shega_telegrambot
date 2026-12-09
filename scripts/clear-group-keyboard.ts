/**
 * Clears a legacy reply keyboard from the configured notification group.
 * The group remains a read-only destination for MR/PR status updates.
 */
import "dotenv/config";
import { Bot } from "grammy";
import { getNotificationGroupChatId } from "../src/lib/config";

async function main() {
  const token = process.env.BOT_TOKEN;
  const groupId = getNotificationGroupChatId();
  if (!token) throw new Error("BOT_TOKEN is not configured");
  if (!groupId) {
    throw new Error("TELEGRAM_NOTIFICATION_GROUP_ID is not configured");
  }

  const bot = new Bot(token);
  await bot.api.sendMessage(Number(groupId), "🔔 This group receives request status updates only. Please use the bot's private chat to create or manage requests.", {
    reply_markup: { remove_keyboard: true },
  });
  console.log("Notification group keyboard removed.");
}

main().catch((error) => {
  console.error("Failed to remove notification group keyboard:", error);
  process.exit(1);
});
