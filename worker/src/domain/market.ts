import type { Sql } from "../types";
import { DomainError } from "../types";
import { audit, auditRich } from "../audit";

export interface MarketLot {
  id: number;
  kind: "offer" | "want";
  title: string;
  description: string | null;
  price: number;
  author_id: number;
  status: string;
  moderation_status: string;
  moderation_reason: string | null;
  proof_required: number;
  created_at: number;
}

/**
 * Валовая сумма заказа: сколько спишется с заказчика, если исполнитель
 * получает net. Комиссия рынка начисляется СВЕРХ суммы исполнителя
 * (композиция как у FunPay: продавец указывает чистую сумму, покупатель
 * платит больше). Округление вверх — комиссия никогда не в минус казне.
 */
export function marketGross(net: number, feePercent: number): number {
  return Math.ceil((net * 100) / (100 - feePercent));
}

export async function createMarketLot(sql: Sql, input: {authorId: number; title: string; description: string; price: number; proofRequired: boolean; ts: number; kind?: "offer" | "want"}): Promise<MarketLot> {
  const title = input.title.trim(), description = input.description.trim();
  if (!title || !description) throw new DomainError("Нужны название и описание задания");
  // price — сумма, которую получит исполнитель (net). Заказчику спишется
  // marketGross(net, комиссия). Минимум 1 вит: при net=1 и 5% gross=2, fee=1,
  // выплата положительна — прежняя проблема нулевой выплаты (F-037) исключена
  // самой композицией.
  if (!Number.isInteger(input.price) || input.price < 1) throw new DomainError("Сумма должна быть целым числом не меньше 1 вита");
  const kind = input.kind === "offer" ? "offer" : "want";
  const r = await sql.run("INSERT INTO market_lots (kind,title,description,price,author_id,status,created_at,moderation_status,proof_required) VALUES (?,?,?,?,?,?,?,?,?)", kind, title, description, input.price, input.authorId, "closed", input.ts, "pending", input.proofRequired ? 1 : 0);
  if (r.changes !== 1) throw new DomainError("Не удалось создать объявление");
  const row = (await sql.all<MarketLot>("SELECT * FROM market_lots ORDER BY id DESC LIMIT 1"))[0];
  if (!row) throw new DomainError("Объявление создано, но не найдено");
  await audit(sql, input.ts, input.authorId, "market_lot_create", row.id, `kind=${kind} price=${input.price}`);
  return row;
}

export async function moderateMarketLot(sql: Sql, input: {lotId: number; moderatorId: number; approve: boolean; reason: string | null; ts: number}) {
  if (!input.approve && !input.reason?.trim()) throw new DomainError("При отклонении нужна причина");
  const r = await sql.run("UPDATE market_lots SET moderation_status=?,moderation_reason=?,moderated_by=?,moderated_at=?,status=? WHERE id=? AND moderation_status='pending'", input.approve ? "approved" : "rejected", input.reason, input.moderatorId, input.ts, input.approve ? "open" : "closed", input.lotId);
  if (r.changes !== 1) return {ok: false as const, reason: "Объявление уже рассмотрено или не найдено"};
  await auditRich(sql, input.ts, input.moderatorId, "market_lot_moderation", input.lotId, input.approve ? "approved" : input.reason, { approve: input.approve, reason: input.reason });
  return {ok: true as const};
}

export async function listMarketLots(sql: Sql, kind?: "offer" | "want") {
  if (kind) return sql.all<MarketLot>("SELECT * FROM market_lots WHERE status='open' AND moderation_status='approved' AND kind=? ORDER BY id DESC LIMIT 100", kind);
  return sql.all<MarketLot>("SELECT * FROM market_lots WHERE status='open' AND moderation_status='approved' ORDER BY id DESC LIMIT 100");
}

/** Снятие опубликованного лота модератором: нельзя снять лот с активными заказами. */
export async function closeMarketLot(sql: Sql, input: {lotId: number; moderatorId: number; ts: number}): Promise<{ok: true} | {ok: false; reason: string}> {
  const lot = (await sql.all<{id: number}>("SELECT id FROM market_lots WHERE id=? AND status='open' AND moderation_status='approved'", input.lotId))[0];
  if (!lot) return {ok: false, reason: "Объявление не найдено или уже снято"};
  const active = await sql.all<{id: number}>("SELECT id FROM market_orders WHERE lot_id=? AND status IN ('held','delivered','disputed')", input.lotId);
  if (active.length) return {ok: false, reason: "Нельзя снять объявление: по нему идёт заказ"};
  const r = await sql.run("UPDATE market_lots SET status='closed' WHERE id=? AND status='open'", input.lotId);
  if (r.changes !== 1) return {ok: false, reason: "Объявление уже снято"};
  await audit(sql, input.ts, input.moderatorId, "market_lot_close", input.lotId, null);
  return {ok: true};
}

export async function applyToMarketLot(sql: Sql, input: {lotId: number; applicantId: number; ts: number}) {
  const lot = (await sql.all<MarketLot>("SELECT * FROM market_lots WHERE id=? AND status='open' AND moderation_status='approved'", input.lotId))[0];
  if (!lot) return {ok: false as const, reason: "Задание не найдено или уже закрыто"};
  if (lot.author_id === input.applicantId) return {ok: false as const, reason: "Нельзя взять собственное задание"};
  const existing = await sql.all<{id: number}>("SELECT id FROM market_applications WHERE lot_id=? AND applicant_id=? AND status IN ('pending','approved')", input.lotId, input.applicantId);
  if (existing.length) return {ok: false as const, reason: "Заявка уже отправлена"};
  const r = await sql.run("INSERT INTO market_applications(lot_id,applicant_id,status,created_at) VALUES(?,?,'pending',?)", input.lotId, input.applicantId, input.ts);
  if (r.changes !== 1) return {ok: false as const, reason: "Не удалось отправить заявку"};
  const id = (await sql.all<{id: number}>("SELECT id FROM market_applications ORDER BY id DESC LIMIT 1"))[0]?.id;
  if (!id) throw new DomainError("Заявка создана, но не найдена");
  await audit(sql, input.ts, input.applicantId, "market_application_create", id, `lot=${input.lotId}`);
  return {ok: true as const, applicationId: id};
}

/**
 * Одобрение заявки: деньги ПОКУПАТЕЛЯ уходят в казну одним атомарным batch.
 * Роли зеркальны kind лота: want — автор=заказчик, откликнувшийся=исполнитель;
 * offer — автор=исполнитель, откликнувшийся=заказчик (эскроу замораживается
 * у откликнувшегося). Дальнейший цикл (доставка/приёмка/спор) определяется
 * только buyer_id/seller_id заказа и от kind не зависит.
 * Композиция комиссии: lot.price — сумма исполнителя (net), с покупателя
 * списывается gross = ceil(net·100/(100−feePercent)); fee = gross − net
 * остаётся в казне. При выплате payout = amount − fee = net.
 * Баланс проверяется до batch (дружественный отказ), а гонку закрывает триггер
 * balances_no_negative: дебет без охранителей падает и откатывает весь batch.
 * Двойное одобрение исключает UNIQUE op_id в ledger — повторный batch падает целиком.
 */
export async function approveMarketApplication(sql: Sql, input: {applicationId: number; authorId: number; feePercent: number; ts: number}) {
  const app = (await sql.all<{lot_id: number; applicant_id: number; status: string; author_id: number; price: number; lot_status: string; lot_moderation: string; lot_kind: "offer" | "want"}>("SELECT a.lot_id,a.applicant_id,a.status,l.author_id,l.price,l.status AS lot_status,l.moderation_status AS lot_moderation,l.kind AS lot_kind FROM market_applications a JOIN market_lots l ON l.id=a.lot_id WHERE a.id=?", input.applicationId))[0];
  if (!app) return {ok: false as const, reason: "Заявка не найдена"};
  if (app.author_id !== input.authorId) return {ok: false as const, reason: "Разрешить выполнение может только автор объявления"};
  if (app.status !== "pending") return {ok: false as const, reason: "Заявка уже рассмотрена"};
  if (app.lot_status !== "open" || app.lot_moderation !== "approved") return {ok: false as const, reason: "Задание уже закрыто"};
  if (!Number.isInteger(input.feePercent) || input.feePercent < 0 || input.feePercent >= 100) throw new DomainError("Некорректная комиссия рынка");
  const treasury = (await sql.all<{id: number}>("SELECT id FROM accounts WHERE kind='treasury'"))[0]?.id;
  if (!treasury) throw new DomainError("Счёт казны не найден");
  // want: платит автор (заказчик). offer: платит откликнувшийся (заказчик).
  const buyerId = app.lot_kind === "offer" ? app.applicant_id : app.author_id;
  const sellerId = app.lot_kind === "offer" ? app.author_id : app.applicant_id;
  // lot.price — сумма исполнителя (net). Заказчику списывается валовая сумма
  // с комиссией рынка сверху: gross = net + fee, fee остаётся в казне.
  const gross = marketGross(app.price, input.feePercent);
  const fee = gross - app.price;
  const balance = (await sql.all<{balance: number}>("SELECT balance FROM balances WHERE account_id=?", buyerId))[0]?.balance ?? 0;
  if (balance < gross) return {ok: false as const, reason: `Недостаточно витов: с вас спишется ${gross} (сумма исполнителя ${app.price} + комиссия рынка ${fee})`};
  // Порядок batch: заявка → заказ → закрытие лота → деньги. Заказ вставляется
  // ПОКА лот ещё открыт — так guard-триггеры миграций 0007/0008 работают: вставка
  // held-заказа без одобренной заявки (для offer — у buyer, для want — у seller)
  // или при закрытом лоте (гонка с reject/closeMarketLot) прерывает ВЕСЬ batch,
  // а второй активный заказ на лот запрещён уникальным индексом (F-034).
  let rs;
  try {
    rs = await sql.batch([
      {sql: "UPDATE market_applications SET status='approved',reviewed_at=? WHERE id=? AND status='pending'", params: [input.ts, input.applicationId]},
      {sql: "INSERT INTO market_orders(lot_id,buyer_id,seller_id,amount,fee,status,created_at,updated_at) VALUES(?,?,?,?,?,'held',?,?)", params: [app.lot_id, buyerId, sellerId, gross, fee, input.ts, input.ts]},
      {sql: "UPDATE market_lots SET status='closed' WHERE id=? AND status='open' AND moderation_status='approved'", params: [app.lot_id]},
      {sql: "INSERT INTO ledger(ts,kind,from_id,to_id,amount,reason,ref,actor_id,op_id) VALUES(?,'purchase',?,?,?,'заморозка рынка',?,?,?)", params: [input.ts, buyerId, treasury, gross, `market:application:${input.applicationId}`, buyerId, `market:hold:${input.applicationId}`]},
      {sql: "UPDATE balances SET balance=balance-?,updated_at=? WHERE account_id=?", params: [gross, input.ts, buyerId]},
      {sql: "UPDATE balances SET balance=balance+?,updated_at=? WHERE account_id=?", params: [gross, input.ts, treasury]},
    ]);
  } catch (e) {
    // Нехватка средств (гонка после pre-check) — исключение наверх, как раньше.
    if (/insufficient funds/.test(String((e as Error).message ?? e))) throw e;
    // Сработал guard-триггер/уникальный индекс (заявка отклонена в гонке, лот
    // закрыт, заказ уже есть) — batch откатился ЦЕЛИКОМ, деньги не двигались.
    // Раньше здесь был фантомный commit: guard rs[0]=0 проверялся после коммита
    // batch (F-034, урок AGENTS.md §33).
    return {ok: false as const, reason: "Заявка уже рассмотрена или задание закрыто"};
  }
  if (rs[0]?.changes !== 1) return {ok: false as const, reason: "Заявка уже рассмотрена"};
  const orderId = (await sql.all<{id: number}>("SELECT id FROM market_orders WHERE lot_id=? AND buyer_id=? AND seller_id=? ORDER BY id DESC LIMIT 1", app.lot_id, buyerId, sellerId))[0]?.id;
  if (!orderId) throw new DomainError("Заказ удержания не найден");
  await auditRich(sql, input.ts, app.author_id, "market_order_hold", orderId, `gross=${gross} net=${app.price} fee=${fee}`, { application_id: input.applicationId, amount: gross, net: app.price, fee, buyer_id: buyerId, seller_id: sellerId });
  return {ok: true as const, orderId, fee};
}

export async function rejectMarketApplication(sql: Sql, input: {applicationId: number; authorId: number; reason: string; ts: number}) {
  const row = (await sql.all<{author_id: number; status: string}>("SELECT l.author_id,a.status FROM market_applications a JOIN market_lots l ON l.id=a.lot_id WHERE a.id=?", input.applicationId))[0];
  if (!row) return {ok: false as const, reason: "Заявка не найдена"};
  if (row.author_id !== input.authorId) return {ok: false as const, reason: "Отклонить заявку может только заказчик"};
  if (row.status !== "pending") return {ok: false as const, reason: "Заявка уже рассмотрена"};
  const r = await sql.run("UPDATE market_applications SET status='rejected',reject_reason=?,reviewed_by=?,reviewed_at=? WHERE id=? AND status='pending'", input.reason.trim(), input.authorId, input.ts, input.applicationId);
  if (r.changes !== 1) return {ok: false as const, reason: "Заявка уже рассмотрена"};
  await auditRich(sql, input.ts, input.authorId, "market_application_reject", input.applicationId, input.reason.trim(), { application_id: input.applicationId, reason: input.reason.trim() });
  return {ok: true as const};
}

export async function deliverMarketOrder(sql: Sql, input: {orderId: number; sellerId: number; proofFileId: string | null; ts: number}) {
  const order = (await sql.all<{seller_id: number; status: string; proof_required: number}>("SELECT o.seller_id,o.status,l.proof_required FROM market_orders o JOIN market_lots l ON l.id=o.lot_id WHERE o.id=?", input.orderId))[0];
  if (!order) return {ok: false as const, reason: "Заказ не найден"};
  if (order.seller_id !== input.sellerId) return {ok: false as const, reason: "Отправить работу может только исполнитель"};
  if (order.proof_required === 1 && input.proofFileId === null) return {ok: false as const, reason: "Для этого задания нужно фото или видео доказательства"};
  const r = await sql.run("UPDATE market_orders SET status='delivered',proof_file_id=?,delivered_at=?,updated_at=? WHERE id=? AND status='held'", input.proofFileId, input.ts, input.ts, input.orderId);
  if (r.changes !== 1) return {ok: false as const, reason: "Заказ уже отправлен, закрыт или оспорен"};
  await audit(sql, input.ts, input.sellerId, "market_order_deliver", input.orderId, input.proofFileId ? "proof_file_id attached" : "text delivery");
  return {ok: true as const};
}

/**
 * Подтверждение заказа: выплата из казны одним атомарным batch. Дебет казны без
 * balance-охранителя — при нехватке средств триггер balances_no_negative роняет
 * batch и он откатывает его целиком (исключение 'insufficient funds' уходит вызывающему).
 * Двойную выплату исключают: единый op_id `market:payout:<order>` у confirm и
 * resolve(seller) (UNIQUE ledger) и guard-триггеры статусных переходов (миграция
 * 0007) — статусный UPDATE намеренно БЕЗ guard'а в WHERE, чтобы любая попытка
 * закрыть уже закрытый заказ прерывала batch, а не коммитилась при changes=0 (F-033).
 */
export async function confirmMarketOrder(sql: Sql, input: {orderId: number; buyerId: number; ts: number}) {
  const order = (await sql.all<{seller_id: number; buyer_id: number; amount: number; fee: number; status: string}>("SELECT seller_id,buyer_id,amount,fee,status FROM market_orders WHERE id=?", input.orderId))[0];
  if (!order) return {ok: false as const, reason: "Заказ не найден"};
  if (order.buyer_id !== input.buyerId) return {ok: false as const, reason: "Подтвердить заказ может только заказчик"};
  if (order.status !== "delivered") return {ok: false as const, reason: "Сначала исполнитель должен отправить работу"};
  const treasury = (await sql.all<{id: number}>("SELECT id FROM accounts WHERE kind='treasury'"))[0]?.id;
  if (!treasury) throw new DomainError("Казна не найдена");
  const payout = order.amount - order.fee;
  if (payout < 0) throw new DomainError("Комиссия больше суммы заказа — обратитесь к администрации");
  try {
    // Выплата 0 возможна только для legacy-заказов старой модели (price=1,
    // fee=price): заказ закрывается без движения денег — ledger требует
    // amount > 0 (F-037). В новой композиции net>=1 даёт payout>=1.
    const moneyStmts = payout === 0 ? [] : [
      {sql: "UPDATE balances SET balance=balance-?,updated_at=? WHERE account_id=?", params: [payout, input.ts, treasury]},
      {sql: "UPDATE balances SET balance=balance+?,updated_at=? WHERE account_id=?", params: [payout, input.ts, order.seller_id]},
      {sql: "INSERT INTO ledger(ts,kind,from_id,to_id,amount,reason,ref,actor_id,op_id) VALUES(?,'treasury_out',?,?,?,'выплата по заказу рынка',?,?,?)", params: [input.ts, treasury, order.seller_id, payout, `market:order:${input.orderId}`, input.buyerId, `market:payout:${input.orderId}`]},
    ];
    await sql.batch([
      {sql: "UPDATE market_orders SET status='released',completed_at=?,updated_at=? WHERE id=?", params: [input.ts, input.ts, input.orderId]},
      ...moneyStmts,
    ]);
  } catch (e) {
    // Нехватка средств в казне — исключение наверх (API отдаёт 400 «Недостаточно
    // витов»), batch откатился целиком, заказ остаётся delivered.
    if (/insufficient funds/.test(String((e as Error).message ?? e))) throw e;
    // Guard-триггер (заказ уже закрыт/возвращён) или дубль op_id — гонка,
    // деньги не двигались.
    return {ok: false as const, reason: "Заказ уже обработан"};
  }
  await auditRich(sql, input.ts, input.buyerId, "market_order_release", input.orderId, `payout=${payout} fee=${order.fee}`, { order_id: input.orderId, payout, fee: order.fee, seller_id: order.seller_id });
  return {ok: true as const, amount: payout};
}

export async function disputeMarketOrder(sql: Sql, input: {orderId: number; accountId: number; reason: string; ts: number}) {
  const order = (await sql.all<{buyer_id: number; seller_id: number; status: string}>("SELECT buyer_id,seller_id,status FROM market_orders WHERE id=?", input.orderId))[0];
  if (!order) return {ok: false as const, reason: "Заказ не найден"};
  if (input.accountId !== order.buyer_id && input.accountId !== order.seller_id) return {ok: false as const, reason: "Нет доступа к заказу"};
  if (!["held", "delivered"].includes(order.status)) return {ok: false as const, reason: "Спор уже закрыт"};
  if (!input.reason.trim()) return {ok: false as const, reason: "Укажите причину спора"};
  const r = await sql.run("UPDATE market_orders SET status='disputed',dispute_reason=?,disputed_by=?,updated_at=? WHERE id=? AND status IN ('held','delivered')", input.reason.trim(), input.accountId, input.ts, input.orderId);
  if (r.changes !== 1) return {ok: false as const, reason: "Заказ уже изменён"};
  await audit(sql, input.ts, input.accountId, "market_order_dispute", input.orderId, input.reason);
  return {ok: true as const};
}

/**
 * Разрешение спора: тот же атомарный паттерн, что и confirmMarketOrder.
 * Дебит казны без охранителя — нехватка средств роняет batch и откатывает его целиком.
 * Канонический op_id выплаты по заказу ОДИН на все пути (F-033): seller-выплата —
 * `market:payout:<order>` (как в confirm), возврат покупателю — `market:refund:<order>`.
 * UNIQUE ledger + guard-триггеры статусов (миграция 0007) исключают двойную выплату
 * в гонке confirm и resolve(seller).
 */
export async function resolveMarketDispute(sql: Sql, input: {orderId: number; moderatorId: number; winner: "buyer" | "seller"; ts: number}) {
  const order = (await sql.all<{buyer_id: number; seller_id: number; amount: number; fee: number; status: string}>("SELECT buyer_id,seller_id,amount,fee,status FROM market_orders WHERE id=?", input.orderId))[0];
  if (!order || order.status !== "disputed") return {ok: false as const, reason: "Спор не найден или уже решён"};
  const treasury = (await sql.all<{id: number}>("SELECT id FROM accounts WHERE kind='treasury'"))[0]?.id;
  if (!treasury) throw new DomainError("Казна не найдена");
  const winnerId = input.winner === "seller" ? order.seller_id : order.buyer_id;
  const payout = input.winner === "seller" ? order.amount - order.fee : order.amount;
  if (payout < 0) throw new DomainError("Комиссия больше суммы заказа — обратитесь к администрации");
  const status = input.winner === "seller" ? "released" : "refunded";
  const ledgerKind = input.winner === "seller" ? "treasury_out" : "refund";
  const opId = input.winner === "seller" ? `market:payout:${input.orderId}` : `market:refund:${input.orderId}`;
  try {
    // Нулевая выплата при winner=seller (цена 1, комиссия 5%): закрываем заказ
    // без движения денег — ledger требует amount > 0 (F-037).
    const moneyStmts = payout === 0 ? [] : [
      {sql: "UPDATE balances SET balance=balance-?,updated_at=? WHERE account_id=?", params: [payout, input.ts, treasury]},
      {sql: "UPDATE balances SET balance=balance+?,updated_at=? WHERE account_id=?", params: [payout, input.ts, winnerId]},
      {sql: "INSERT INTO ledger(ts,kind,from_id,to_id,amount,reason,ref,actor_id,op_id) VALUES(?,?,?,?,?,'разрешение спора рынка',?,?,?)", params: [input.ts, ledgerKind, treasury, winnerId, payout, `market:dispute:${input.orderId}`, input.moderatorId, opId]},
    ];
    await sql.batch([
      {sql: "UPDATE market_orders SET status=?,completed_at=?,updated_at=? WHERE id=?", params: [status, input.ts, input.ts, input.orderId]},
      ...moneyStmts,
    ]);
  } catch (e) {
    // Нехватка средств в казне — исключение наверх (API отдаёт 400), заказ
    // остаётся disputed.
    if (/insufficient funds/.test(String((e as Error).message ?? e))) throw e;
    // Guard-триггер (заказ уже выплачен/возвращён) или дубль op_id — гонка,
    // batch откатился целиком.
    return {ok: false as const, reason: "Спор уже решён"};
  }
  await auditRich(sql, input.ts, input.moderatorId, "market_dispute_resolve", input.orderId, `winner=${input.winner} amount=${payout}`, { order_id: input.orderId, winner: input.winner, payout, status });
  return {ok: true as const, amount: payout, status};
}

export async function rateOrder(sql: Sql, input: {orderId: number; raterId: number; score: number; comment: string | null; ts: number}) {
  if (!Number.isInteger(input.score) || input.score < 1 || input.score > 5) return {ok: false as const, reason: "Оценка должна быть от 1 до 5"};
  const order = (await sql.all<{buyer_id: number; seller_id: number; status: string}>("SELECT buyer_id,seller_id,status FROM market_orders WHERE id=?", input.orderId))[0];
  if (!order) return {ok: false as const, reason: "Заказ не найден"};
  if (order.status !== "released") return {ok: false as const, reason: "Оценить можно только завершённый заказ"};
  const targetId = input.raterId === order.buyer_id ? order.seller_id : input.raterId === order.seller_id ? order.buyer_id : null;
  if (targetId === null) return {ok: false as const, reason: "Нет доступа к заказу"};
  const existing = await sql.all<{id: number}>("SELECT id FROM market_ratings WHERE order_id=? AND rater_id=? AND target_id=? AND kind='orders'", input.orderId, input.raterId, targetId);
  if (existing.length) return {ok: false as const, reason: "Заказ уже оценён"};
  const r = await sql.run("INSERT INTO market_ratings(order_id,rater_id,target_id,score,kind,comment,created_at,updated_at) VALUES(?,?,?,?,'orders',?,?,?)", input.orderId, input.raterId, targetId, input.score, input.comment, input.ts, input.ts);
  if (r.changes !== 1) return {ok: false as const, reason: "Не удалось сохранить оценку"};
  await audit(sql, input.ts, input.raterId, "market_order_rating", targetId, `order=${input.orderId} score=${input.score}`);
  return {ok: true as const};
}

export async function addMarketMessage(sql: Sql, input: {lotId: number; orderId: number | null; senderId: number; kind: "text" | "photo" | "video"; body: string | null; fileId: string | null; ts: number}) {
  if (input.kind === "text" && !input.body?.trim()) return {ok: false as const, reason: "Сообщение не может быть пустым"};
  if (input.kind !== "text" && !input.fileId) return {ok: false as const, reason: "Для медиа нужен file_id"};
  const authorized = input.orderId === null
    ? await sql.all("SELECT id FROM market_lots WHERE id=? AND author_id=? AND status='open'", input.lotId, input.senderId)
    : await sql.all("SELECT id FROM market_orders WHERE id=? AND lot_id=? AND status IN ('held','delivered','disputed','released') AND (buyer_id=? OR seller_id=?)", input.orderId, input.lotId, input.senderId, input.senderId);
  if (!authorized.length) return {ok: false as const, reason: "Нет доступа к переписке"};
  const r = await sql.run("INSERT INTO market_messages(lot_id,order_id,sender_id,kind,body,file_id,created_at) VALUES(?,?,?,?,?,?,?)", input.lotId, input.orderId, input.senderId, input.kind, input.body, input.fileId, input.ts);
  if (r.changes !== 1) return {ok: false as const, reason: "Не удалось отправить сообщение"};
  const id = (await sql.all<{id: number}>("SELECT id FROM market_messages ORDER BY id DESC LIMIT 1"))[0]?.id;
  if (!id) throw new DomainError("Сообщение записано, но не найдено");
  return {ok: true as const, id};
}
