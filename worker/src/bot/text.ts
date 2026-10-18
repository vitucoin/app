import { fmtAmount } from "../format";
import { fmtTs } from "../time";
import type { ReportRow } from "../domain/reports";

/**
 * Все пользовательские тексты бота — в одном файле.
 * Правило стиля: сообщение начинается с заглавной буквы, заканчивается точкой,
 * без эмодзи, без технических терминов вроде статусов и категорий базы.
 */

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

/** Экранирование пользовательского текста для parse_mode=HTML: иначе Telegram отвергнет сообщение. */
export function escHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Названия ролей по-русски: «user» участнику ничего не говорит. */
export function roleLabel(role: string): string {
  if (role === "owner") return "владелец";
  if (role === "admin") return "администратор";
  return "участник";
}

/** Названия типов операций в истории по-русски. */
export const KIND_LABEL: Record<string, string> = {
  transfer: "перевод",
  accrual: "начисление",
  purchase: "покупка на рынке",
  treasury_in: "поступление в казну",
  treasury_out: "выплата из казны",
  burn: "сжигание",
  refund: "возврат",
  correction: "корректировка",
  bonus: "бонус",
};

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? kind;
}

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
    "• /send — перевести виты другому участнику",
    "• /tasks — открытые задания с наградой",
    "• /market — задания участников за виты",
    "• /promo — активировать код или QR",
    "• /me — логин, роль и баланс",
    "• /search — найти участника по логину",
    "• /report — обращение к администрации",
    "",
    `<b>Ваш логин: ${login}</b>`,
    `Баланс: ${fmtAmount(balance)}`,
    "Логин — ваш адрес для переводов: назовите его тому, кто хочет отправить вам виты.",
    "",
    "Все команды — /help",
  ].join("\n");
}

/** Справка: обычные команды всем, администраторам дополнительно их блок, владельцу — всё. */
export function helpText(role: string, testMode = false): string {
  const lines = [
    "<b>Команды</b>",
    "/start — регистрация и приветствие",
    "/me — логин, роль и баланс",
    "/send — перевести виты (или /send ЛОГИН СУММА)",
    "/history — история операций по страницам (6 на страницу, листается кнопками)",
    "/promo — активировать код (или /promo КОД)",
    "/tasks — список заданий школы: выполнил — получил награду",
    "/market — задания участников за виты: здесь школьники заказывают работы друг у друга",
    "/market_new — предложить своё задание на рынок",
    "/myorders — мои заказы, заявки и отклики в одном месте",
    "/search — найти участника по логину и оценить его",
    "/profile — мой профиль и репутация",
    "/report — обращение к администрации",
    "/myreports — мои обращения и ответы",
    "/delme — удалить свой аккаунт (с подтверждением кнопкой)",
  ];
  if (role === "admin" || role === "owner") {
    lines.push(
      "",
      "<b>Администрирование</b>",
      "/admin — очереди: жалобы, отклики, модерация рынка, споры",
      "/queue — отклики на задания и ожидающие начисления",
      "/reports — жалобы по темам",
      "/task — создать школьное задание и разобрать отклики",
      "(не путайте: /tasks — список заданий для участников, /task — создание заданий администрацией)",
    );
  }
  if (role === "owner") {
    lines.push(
      "/code — создать QR или промокод",
      "/code del КОД — удалить код (неиспользованные активации сгорают)",
      "/codes — список всех кодов",
      "/grant — начислить виты участнику",
      "/correct — корректировка баланса",
      "/role — назначить роль",
      "/set — настройки системы (без аргументов — список доступных)",
      "/audit — последние записи журнала аудита",
      "/stats — статистика системы",
      "/flags — состояние модулей",
      "/flag — включить или выключить модуль",
      "/repair — аварийный режим",
    );
  }
  if (role === "owner" && testMode) {
    lines.push("/testgrant — тестовое начисление себе (только тестовый бот)");
  }
  return lines.join("\n");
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

/** Карточка участника: что видно всем при поиске. */
export function profileText(p: { login: string | null; nick: string | null; role: string; school_reputation: { average: number | null; count: number }; order_reputation: { average: number | null; count: number }; completed_orders: number }): string {
  return [
    `<b>Профиль ${escHtml(p.login ?? "—")}</b>`,
    `Имя: ${escHtml(p.nick ?? "—")}`,
    `Роль: ${roleLabel(p.role)}`,
    `Школьная репутация: ${p.school_reputation.average == null ? "оценок пока нет" : `${p.school_reputation.average.toFixed(2)} из 5 (${fmtPluralRatings(p.school_reputation.count)})`}`,
    `Репутация на рынке: ${p.order_reputation.average == null ? "оценок пока нет" : `${p.order_reputation.average.toFixed(2)} из 5 (${fmtPluralRatings(p.order_reputation.count)})`}`,
    `Выполнено заказов: ${p.completed_orders}`,
  ].join("\n");
}

function fmtPluralRatings(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} оценка`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} оценки`;
  return `${n} оценок`;
}

/** Строка истории операций: время, знак, сумма, тип, контрагент, причина, номер. */
export function historyLine(r: { id: number; direction: "in" | "out"; amount: number; kind: string; reason: string | null; ts?: number; counterpartyLogin?: string | null }): string {
  const when = r.ts != null ? `${fmtTs(r.ts)} · ` : "";
  const who = r.counterpartyLogin ? ` · ${r.counterpartyLogin}` : "";
  return `${when}${r.direction === "in" ? "+" : "−"}${fmtAmount(r.amount)} · ${kindLabel(r.kind)}${who}${r.reason ? ` · ${r.reason}` : ""} · #${r.id}`;
}
