import { InlineKeyboard, type Context } from "grammy";
import type { WizardState } from "../flags";
import { isModuleOn } from "../flags";
import { nowSec } from "../time";
import { balanceOf, findByTgId } from "../domain/accounts";
import { assertModerator } from "../domain/roles";
import { createTask, grantApprovedTaskReward, listOpenTasks, reviewSubmission, submitTask } from "../domain/tasks";
import type { Settings } from "../settings";
import type { SharedCtx } from "./shared";
import { caps, fmt, navKb, parseSource } from "./shared";

/** Категория задания выбирается автоматически по цене: диапазоны берутся из настроек. */
export function categoryForPrice(price: number, s: Settings): "small" | "medium" | "large" | null {
  const [lo] = s.taskPriceSmall;
  const [, smallHi] = s.taskPriceSmall;
  const [, mediumHi] = s.taskPriceMedium;
  const [, hi] = s.taskPriceLarge;
  if (!Number.isInteger(price) || price < lo || price > hi) return null;
  if (price <= smallHi) return "small";
  if (price <= mediumHi) return "medium";
  return "large";
}

export function priceBounds(s: Settings): { lo: number; hi: number } {
  return { lo: s.taskPriceSmall[0], hi: s.taskPriceLarge[1] };
}

/** Подтверждение выполнения без технических none/optional/required. */
export const PROOF_LABEL: Record<string, string> = {
  required: "нужно фото",
  optional: "фото или текст",
  none: "без подтверждения",
};

export function proofKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("Нужно фото", "tw_proof:required")
    .text("Фото или текст", "tw_proof:optional")
    .text("Не нужно", "tw_proof:none")
    .row();
}

function slotsKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("Без ограничения", "tw_slots:-")
    .text("1 участник", "tw_slots:1")
    .text("3 участника", "tw_slots:3")
    .text("5 участников", "tw_slots:5")
    .row();
}

/** Финал мастера задания: категория уже выбрана по цене, создаём и сообщаем. */
export async function finishTaskCreationFor(sh: SharedCtx, ctx: Context, st: WizardState, slotsRaw: string): Promise<void> {
  const { sql, settings, wizPut, wizDrop } = sh;
  const from = ctx.from!;
  const acc = await findByTgId(sql, from.id);
  if (!acc || (acc.role !== "owner" && acc.role !== "admin")) return void ctx.reply("Недостаточно прав: задания создаёт администрация.");
  const slots = slotsRaw === "-" ? null : Number(slotsRaw);
  if (slots !== null && (!Number.isInteger(slots) || slots <= 0)) {
    await wizDrop(from.id);
    return void ctx.reply("Число мест — целое положительное число, «-» или кнопка «Без ограничения».");
  }
  const price = Number(st.data.price);
  const category = categoryForPrice(price, settings);
  if (!category) {
    const { lo, hi } = priceBounds(settings);
    await wizPut(from.id, { kind: "task", step: 2, data: st.data });
    return void ctx.reply(`Цена должна быть целым числом от ${lo} до ${hi} витов. Напишите цену ещё раз.`);
  }
  try {
    const t = await createTask(sql, { small: settings.taskPriceSmall, medium: settings.taskPriceMedium, large: settings.taskPriceLarge }, {
      title: st.data.title!, description: st.data.description || null, price,
      category, proof: st.data.proof as never,
      slots, expiresAt: null, createdBy: acc.id,
    }, nowSec());
    // Маркер завершения: повторный callback (двойная доставка или двойной тап)
    // получит номер задания, а не «мастер потерян».
    await wizPut(from.id, { kind: "task_done", step: 0, data: { taskId: String(t.id) } });
    return void ctx.reply(`Задание #${t.id} создано: «${t.title}», награда ${fmt(t.price)}. Оно видно участникам в /tasks.`);
  } catch (e) {
    await wizDrop(from.id);
    return void ctx.reply(`Не удалось создать задание: ${(e as Error).message}`);
  }
}

export function registerTasksUi(sh: SharedCtx): void {
  const bot = sh.bot;
  const { sql, flags, settings } = sh;
  const { wizGet, wizPut, wizDrop, notifyTg, replyOrRefresh } = sh;

  /** Задания школы: по TASKS_PAGE на страницу, кнопка отклика несёт номер задания. */
  const TASKS_PAGE = 3;

  async function tasksView(page: number): Promise<{ text: string; kb: InlineKeyboard }> {
    const rows = await listOpenTasks(sql, nowSec());
    const pages = Math.max(1, Math.ceil(rows.length / TASKS_PAGE));
    const p = Math.min(Math.max(0, page), pages - 1);
    const slice = rows.slice(p * TASKS_PAGE, p * TASKS_PAGE + TASKS_PAGE);
    const kb = new InlineKeyboard();
    const lines: string[] = [];
    if (!rows.length) lines.push("Открытых заданий сейчас нет. Загляните позже.");
    else {
      lines.push("Задания школы: выполните задание, пришлите доказательство — администрация проверит и начислит награду.");
      if (pages > 1) lines.push(`Страница ${p + 1} из ${pages}.`);
      for (const t of slice) {
        const slots = t.slots !== null ? `\nСвободных мест: ${Math.max(0, t.slots - t.taken_count)}` : "";
        lines.push(`\nЗадание #${t.id}: ${t.title}\n${t.description ?? ""}\nНаграда: ${fmt(t.price)}${slots}\nПодтверждение: ${PROOF_LABEL[t.proof] ?? t.proof}`);
        kb.text(`Откликнуться #${t.id}`, `task:apply:${t.id}`).row();
      }
      if (pages > 1) {
        if (p > 0) kb.text("◀", `tasks_page:${p - 1}`);
        kb.text(`${p + 1}/${pages}`, `tasks_page:${p}`);
        if (p + 1 < pages) kb.text("▶", `tasks_page:${p + 1}`);
        kb.row();
      }
    }
    navKb(kb);
    return { text: lines.join("\n"), kb };
  }

  bot.callbackQuery(/^tasks_page:(\d+)$/, async (ctx) => {
    if (!(await isModuleOn(flags, "tasks"))) return ctx.answerCallbackQuery("Задания временно отключены");
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const { text, kb } = await tasksView(Number(ctx.match![1]));
    await ctx.answerCallbackQuery("Обновлено");
    await ctx.editMessageText(text, { reply_markup: kb });
  });

  bot.callbackQuery(/^nav_tasks$/, async (ctx) => {
    const from = ctx.from; if (!from) return;
    if (!(await isModuleOn(flags, "tasks"))) return ctx.answerCallbackQuery("Задания временно отключены");
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    const { text, kb } = await tasksView(0);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(text, { reply_markup: kb });
  });

  bot.command("tasks", async (ctx) => {
    const from = ctx.from;
    if (!from) return;
    if (!(await isModuleOn(flags, "tasks"))) return ctx.reply("Задания временно отключены.");
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.reply("Сначала отправьте /start, чтобы зарегистрироваться.");
    // Один экран с листанием вместо простыни сообщений (как админ-очереди).
    const { text, kb } = await tasksView(0);
    await ctx.reply(`${text}\n\nСтатус откликов — в /myorders.`, { reply_markup: kb });
  });

  bot.on("message:photo", async (ctx, next) => {
    const from = ctx.from;
    if (!from) return next();
    const st = await wizGet(from.id);
    if (!st || st.kind !== "task_apply") return next();
    const acc = await findByTgId(sql, from.id);
    if (!acc) return;
    const photo = "photo" in ctx.message ? ctx.message.photo : undefined;
    const file = photo?.at(-1)?.file_id ?? null;
    const comment = "text" in ctx.message && typeof ctx.message.text === "string" ? ctx.message.text.trim() : null;
    const taskId = Number(st.data.taskId);
    const result = await submitTask(sql, { taskId, accountId: acc.id, proofFileId: file, comment: comment === "-" ? null : comment }, nowSec());
    if (!result.ok) return ctx.reply(result.reason);
    await wizDrop(from.id);
    const task = (await sql.all<{ title: string }>("SELECT title FROM tasks WHERE id=?", taskId))[0]!;
    await ctx.reply(`Отклик отправлен на рассмотрение. Номер отклика: #${result.submissionId}. Решение придёт сюда сообщением, статус — в /myorders.`);
    const admins = await sql.all<{ tg_id: number }>("SELECT tg_id FROM accounts WHERE role IN ('owner','admin') AND deleted_at IS NULL AND tg_id IS NOT NULL");
    for (const admin of admins) await bot.api.sendMessage(admin.tg_id, `Новый отклик #${result.submissionId} на задание «${task.title}». Разобрать: /queue`);
  });

  bot.callbackQuery(/^task:apply:(\d+)$/, async (ctx) => {
    const from = ctx.from;
    const acc = await findByTgId(sql, from.id);
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    if (!(await isModuleOn(flags, "tasks"))) return ctx.answerCallbackQuery("Задания временно отключены");
    const taskId = Number(ctx.match[1]);
    const taskRows = await sql.all<{ proof: string; title: string }>("SELECT proof, title FROM tasks WHERE id = ?", taskId);
    if (!taskRows[0]) return ctx.answerCallbackQuery("Задание не найдено");
    await wizPut(from.id, { kind: "task_apply", step: 0, data: { taskId: String(taskId) } });
    await ctx.answerCallbackQuery();
    await ctx.reply(
      taskRows[0].proof === "required"
        ? `Пришлите фото выполненного задания «${taskRows[0].title}».`
        : `Пришлите фото или напишите текстом, как выполнили задание «${taskRows[0].title}». Если доказательство не нужно, отправьте «-».`,
    );
  });

  /** Кнопка «Создать задание» в меню /task — тот же мастер, что и /task new. */
  bot.callbackQuery(/^task_new_btn$/, async (ctx) => {
    const acc = ctx.from ? await findByTgId(sql, ctx.from.id) : null;
    if (!acc) return ctx.answerCallbackQuery("Сначала /start");
    try { assertModerator(acc); } catch (e) { return ctx.answerCallbackQuery((e as Error).message); }
    await wizPut(ctx.from.id, { kind: "task", step: 0, data: {} });
    await ctx.answerCallbackQuery();
    await ctx.reply("Создадим школьное задание — его увидят участники в /tasks. Шаг 1: напишите название — коротко, что нужно сделать.");
  });

  bot.callbackQuery(/^task:approve:(\d+)(?:@(.+))?$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc || (acc.role !== "admin" && acc.role !== "owner")) return ctx.answerCallbackQuery("Недостаточно прав");
    const submissionId = Number(ctx.match[1]);
    const source = parseSource(ctx.match[2]);
    const result = await reviewSubmission(sql, caps(settings), { submissionId, approve: true, rejectReason: null, reviewerId: acc.id, opId: `review:${submissionId}:${acc.id}` }, nowSec());
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const rows = await sql.all<{ tg_id: number | null; title: string; price: number }>("SELECT a.tg_id, t.title, t.price FROM task_submissions s JOIN accounts a ON a.id = s.account_id JOIN tasks t ON t.id = s.task_id WHERE s.id = ?", submissionId);
    const message = `Отклик #${submissionId} одобрен. Награду ${fmt(rows[0]!.price)} начисляет владелец кнопкой «Начислить» в /queue.`;
    const owners = await sql.all<{ tg_id: number }>("SELECT tg_id FROM accounts WHERE role = 'owner' AND deleted_at IS NULL AND tg_id IS NOT NULL");
    for (const owner of owners) await bot.api.sendMessage(owner.tg_id, message);
    await notifyTg(rows[0]?.tg_id, `Ваш отклик на задание «${rows[0]?.title ?? ""}» одобрен. Награда ${fmt(rows[0]?.price ?? 0)} поступит, как только владелец проведёт начисление.`);
    await replyOrRefresh(ctx, source, `Отклик #${submissionId} одобрен`);
  });

  bot.callbackQuery(/^task:reject:(\d+)(?:@(.+))?$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc || (acc.role !== "admin" && acc.role !== "owner")) return ctx.answerCallbackQuery("Недостаточно прав");
    const submissionId = Number(ctx.match[1]);
    const rows = await sql.all("SELECT id FROM task_submissions WHERE id = ? AND status = 'pending'", submissionId);
    if (!rows.length) return ctx.answerCallbackQuery("Отклик уже разобран или не найден");
    await wizPut(ctx.from.id, { kind: "task_review", step: 0, data: { submissionId: String(submissionId), source: ctx.match[2] ?? "" } });
    await ctx.answerCallbackQuery();
    await ctx.reply(`Напишите причину отклонения отклика #${submissionId} одним сообщением, или отправьте «-», если не хотите её указывать. Участник получит уведомление.`);
  });

  bot.callbackQuery(/^task:grant:(\d+)(?:@(.+))?$/, async (ctx) => {
    const acc = await findByTgId(sql, ctx.from.id);
    if (!acc || acc.role !== "owner") return ctx.answerCallbackQuery("Начислять может только владелец");
    const submissionId = Number(ctx.match[1]);
    const source = parseSource(ctx.match[2]);
    // F-031: канонический op_id строится внутри домена, опция opId убрана из контракта.
    const result = await grantApprovedTaskReward(sql, caps(settings), { submissionId, ownerId: acc.id }, nowSec());
    if (!result.ok) return ctx.answerCallbackQuery(result.reason);
    const rows = await sql.all<{ tg_id: number | null; title: string }>("SELECT a.tg_id, t.title FROM task_submissions s JOIN accounts a ON a.id = s.account_id JOIN tasks t ON t.id = s.task_id WHERE s.id = ?", submissionId);
    await notifyTg(rows[0]?.tg_id, `За задание «${rows[0]?.title ?? ""}» начислено ${fmt(result.amount)}. Баланс: ${fmt(await balanceOf(sql, result.accountId))}`);
    await replyOrRefresh(ctx, source, `Начислено ${fmt(result.amount)} по отклику #${submissionId}`);
  });

  // --- мастера (пошаговые) ---

  bot.callbackQuery(/^tw_proof:(none|optional|required)$/, async (ctx) => {
    const st = await wizGet(ctx.from.id);
    // Повторный клик после создания задания: маркер завершения вместо ошибки.
    if (st?.kind === "task_done") return ctx.answerCallbackQuery(`Задание #${st.data.taskId ?? ""} уже создано. Новое — /task new`);
    if (!st || st.kind !== "task" || st.step < 3) return ctx.answerCallbackQuery("Диалог создания задания не начат или уже завершён. Начните заново: /task new");
    st.data.proof = ctx.match[1]!;
    st.step = 4;
    await wizPut(ctx.from.id, st);
    await ctx.answerCallbackQuery();
    await ctx.reply("Последний шаг: сколько участников могут выполнить задание? Нажмите кнопку или напишите число.", { reply_markup: slotsKeyboard() });
  });

  bot.callbackQuery(/^tw_slots:(-|\d+)$/, async (ctx) => {
    const st = await wizGet(ctx.from.id);
    // Повторный клик после создания задания: Telegram мог доставить callback дважды
    // (или двойной тап). Первый клик создал задание; второй отвечает с номером,
    // а не ошибкой — задание уже опубликовано.
    if (st?.kind === "task_done") return ctx.answerCallbackQuery(`Задание #${st.data.taskId ?? ""} уже создано. Новое — /task new`);
    if (!st || st.kind !== "task" || st.step < 3) {
      return ctx.answerCallbackQuery("Задание уже создано. Новое — /task new");
    }
    if (!st.data.proof) {
      await ctx.answerCallbackQuery();
      return ctx.reply("Сначала выберите, как подтвердить выполнение:", { reply_markup: proofKeyboard() });
    }
    await ctx.answerCallbackQuery();
    await finishTaskCreationFor(sh, ctx, st, ctx.match[1]!);
  });
}
