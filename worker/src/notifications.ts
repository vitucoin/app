import type { CreditNotifier, Sql } from "./types";
import { fmtAmount } from "./format";

/**
 * Уведомление о поступлении витов. Показывает, от кого пришли виты, и баланс счёта
 * с учётом поступившей суммы: уведомление читают как выписку, а не как факт перевода.
 * Вызывается после фиксации операции, поэтому баланс в базе уже включает зачисление.
 */
export function telegramCreditNotifier(sql: Sql, botToken: string): CreditNotifier {
  return async (notice) => {
    const rows = await sql.all<{ tg_id: number | null; balance: number }>(
      `SELECT a.tg_id, COALESCE(b.balance, 0) AS balance
       FROM accounts a LEFT JOIN balances b ON b.account_id = a.id
       WHERE a.id = ?`,
      notice.accountId,
    );
    const tgId = rows[0]?.tg_id;
    if (tgId == null) return;
    const balance = rows[0]?.balance ?? 0;

    const lines: string[] = [];
    if (notice.fromId != null) {
      const sender = (await sql.all<{ login: string | null; nick: string | null }>(
        "SELECT login, nick FROM accounts WHERE id = ?",
        notice.fromId,
      ))[0];
      const who = sender?.nick ? `${sender.login} (${sender.nick})` : (sender?.login ?? "участник");
      lines.push(`Вам переведено ${fmtAmount(notice.amount)} от ${who}.`);
    } else {
      lines.push(`Вам начислено ${fmtAmount(notice.amount)}: ${notice.reason}`);
    }
    lines.push(`Баланс: ${fmtAmount(balance)}`);

    // Нотификатор вызывается после фиксации перевода: сетевой обрыв не должен
    // пробрасываться наверх — деньги уже ушли, отправитель не виноват.
    try {
      const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: tgId, text: lines.join("\n") }),
      });
      if (!response.ok) console.error(`telegram notification failed: ${response.status}`);
    } catch (error) {
      console.error("telegram notification failed:", String(error).slice(0, 200));
    }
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
        body: JSON.stringify({ chat_id: chatId, text, reply_markup: { inline_keyboard: [[{ text: "Жалобы (новые и в работе)", callback_data: "reports:0:" }]] } }),
      });
      if (!response.ok) console.error(`admin notification failed: ${response.status}`);
    } catch (error) {
      console.error("admin notification failed:", String(error).slice(0, 200));
    }
  }
}
