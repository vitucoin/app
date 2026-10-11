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