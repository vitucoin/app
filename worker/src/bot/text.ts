import { fmtAmount } from "../format";
import type { ReportRow } from "../domain/reports";

/** Человеческие названия статусов обращения: в боте статусы английские непонятны. */
export const REPORT_STATUS: Record<string, string> = {
  new: "новая",
  in_progress: "в работе",
  answered: "есть ответ",
  closed: "закрыта",
};

export function reportStatusLabel(status: string): string {
  return REPORT_STATUS[status] ?? status;
}

const trim = (text: string, limit = 200): string => (text.length > limit ? `${text.slice(0, limit)}...` : text);

/**
 * Приветствие при запуске бота: объясняет назначение бота участнику, который его впервые открыл.
 * Текст уходит с parse_mode=HTML, поэтому в него попадает только сгенерированный логин и числа.
 */
export function startText(login: string, balance: number): string {
  return [
    "<b>ViTuCoin — виртуальная валюта школы</b>",
    "",
    "Это бот-банк. Он хранит виты, переводит их между участниками и начисляет за полезные дела.",
    "Виты нельзя купить за рубли: они выдаются за задания и по кодам.",
    "",
    "<b>Что умеет бот</b>",
    "• /send ЛОГИН СУММА — перевести виты другому участнику",
    "• /tasks — открытые задания с наградой",
    "• /promo КОД — активировать код или QR",
    "• /balance и /history — баланс и последние операции",
    "• /report — обращение к администрации",
    "• /myreports — свои обращения и ответы на них",
    "",
    `<b>Ваш логин: ${login}</b>`,
    `Баланс: ${fmtAmount(balance)}`,
    "Логин — ваш адрес для переводов: назовите его тому, кто хочет отправить вам виты.",
    "",
    "Все команды — /help",
  ].join("\n");
}

/** Подтверждение подачи обращения: номер, обещание срока и путь к истории своих жалоб. */
export function reportAcceptedText(number: string): string {
  return [
    "Жалоба отправлена.",
    "",
    `Номер обращения: ${number}`,
    "Администрация рассмотрит её в ближайшее время. Ответ придёт сюда сообщением.",
    "История обращений и ответы — кнопка «Мои жалобы» ниже или команда /myreports.",
  ].join("\n");
}

/** История обращений автора: номер, тэг, статус, текст и ответ администрации. */
export function myReportsText(rows: ReportRow[]): string {
  if (!rows.length) return "У вас пока нет обращений. Подать жалобу — /report.";
  return rows
    .map((r) => {
      const lines = [`${r.number} [${r.tag}] — ${reportStatusLabel(r.status)}`];
      if (r.text) lines.push(trim(r.text));
      if (r.answer) lines.push(`Ответ: ${trim(r.answer, 500)}`);
      return lines.join("\n");
    })
    .join("\n\n");
}
