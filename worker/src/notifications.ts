import type { CreditNotifier, Sql } from "./types";

export function telegramCreditNotifier(sql: Sql, botToken: string): CreditNotifier {
  return async (accountId, amount, reason) => {
    const rows = await sql.all<{ tg_id: number | null }>("SELECT tg_id FROM accounts WHERE id = ?", accountId);
    const tgId = rows[0]?.tg_id;
    if (tgId == null) return;
    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: tgId, text: `Вам начислено ${amount} витов: ${reason}` }),
    });
    if (!response.ok) console.error(`telegram notification failed: ${response.status}`);
  };
}

export async function telegramAdminNotifier(sql: Sql, botToken: string, adminChatId: string, text: string): Promise<void> {
  const recipients = new Set<number>();
  const admins = await sql.all<{ tg_id: number | null }>("SELECT tg_id FROM accounts WHERE role IN ('admin','owner') AND tg_id IS NOT NULL AND deleted_at IS NULL");
  for (const admin of admins) if (admin.tg_id != null) recipients.add(admin.tg_id);
  const configuredChat = Number(adminChatId);
  if (Number.isSafeInteger(configuredChat) && configuredChat !== 0) recipients.add(configuredChat);
  for (const chatId of recipients) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, reply_markup: { inline_keyboard: [[{ text: "Жалобы", callback_data: "reports:0:" }]] } }),
      });
      if (!response.ok) console.error(`admin notification failed: ${response.status}`);
    } catch (error) {
      console.error("admin notification failed:", String(error).slice(0, 200));
    }
  }
}
