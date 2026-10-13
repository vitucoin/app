import type { Sql } from "../types";
import { DomainError } from "../types";
import { audit } from "../audit";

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

export async function createMarketLot(sql: Sql, input: {authorId: number; title: string; description: string; price: number; proofRequired: boolean; ts: number}): Promise<MarketLot> {
  const title = input.title.trim(), description = input.description.trim();
  if (!title || !description) throw new DomainError("нужны название и описание задания");
  if (!Number.isInteger(input.price) || input.price <= 0) throw new DomainError("цена должна быть целым положительным числом");
  const r = await sql.run("INSERT INTO market_lots (kind,title,description,price,author_id,status,created_at,moderation_status,proof_required) VALUES ('want',?,?,?,?,?,?,?,?)", title, description, input.price, input.authorId, "closed", input.ts, "pending", input.proofRequired ? 1 : 0);
  if (r.changes !== 1) throw new DomainError("не удалось создать объявление");
  const row = (await sql.all<MarketLot>("SELECT * FROM market_lots ORDER BY id DESC LIMIT 1"))[0];
  if (!row) throw new DomainError("объявление создано, но не найдено");
  await audit(sql, input.ts, input.authorId, "market_lot_create", row.id, `price=${input.price}`);
  return row;
}

export async function moderateMarketLot(sql: Sql, input: {lotId: number; moderatorId: number; approve: boolean; reason: string | null; ts: number}) {
  if (!input.approve && !input.reason?.trim()) throw new DomainError("при отклонении нужна причина");
  const r = await sql.run("UPDATE market_lots SET moderation_status=?,moderation_reason=?,moderated_by=?,moderated_at=?,status=? WHERE id=? AND moderation_status='pending'", input.approve ? "approved" : "rejected", input.reason, input.moderatorId, input.ts, input.approve ? "open" : "closed", input.lotId);
  if (r.changes !== 1) return {ok: false as const, reason: "объявление уже рассмотрено или не найдено"};
  await audit(sql, input.ts, input.moderatorId, "market_lot_moderation", input.lotId, input.approve ? "approved" : input.reason);
  return {ok: true as const};
}

export async function listMarketLots(sql: Sql) {
  return sql.all<MarketLot>("SELECT * FROM market_lots WHERE status='open' AND moderation_status='approved' ORDER BY id DESC LIMIT 100");
}

export async function applyToMarketLot(sql: Sql, input: {lotId: number; applicantId: number; ts: number}) {
  const lot = (await sql.all<MarketLot>("SELECT * FROM market_lots WHERE id=? AND status='open' AND moderation_status='approved'", input.lotId))[0];
  if (!lot) return {ok: false as const, reason: "задание не найдено или уже закрыто"};
  if (lot.author_id === input.applicantId) return {ok: false as const, reason: "нельзя взять собственное задание"};
  const existing = await sql.all<{id: number}>("SELECT id FROM market_applications WHERE lot_id=? AND applicant_id=? AND status IN ('pending','approved')", input.lotId, input.applicantId);
  if (existing.length) return {ok: false as const, reason: "заявка уже отправлена"};
  const r = await sql.run("INSERT INTO market_applications(lot_id,applicant_id,status,created_at) VALUES(?,?,'pending',?)", input.lotId, input.applicantId, input.ts);
  if (r.changes !== 1) return {ok: false as const, reason: "не удалось отправить заявку"};
  const id = (await sql.all<{id: number}>("SELECT id FROM market_applications ORDER BY id DESC LIMIT 1"))[0]?.id;
  if (!id) throw new DomainError("заявка создана, но не найдена");
  await audit(sql, input.ts, input.applicantId, "market_application_create", id, `lot=${input.lotId}`);
  return {ok: true as const, applicationId: id};
}

export async function approveMarketApplication(sql: Sql, input: {applicationId: number; authorId: number; feePercent: number; ts: number}) {
  const app = (await sql.all<{lot_id: number; applicant_id: number; status: string; author_id: number; price: number}>("SELECT a.lot_id,a.applicant_id,a.status,l.author_id,l.price FROM market_applications a JOIN market_lots l ON l.id=a.lot_id WHERE a.id=?", input.applicationId))[0];
  if (!app) return {ok: false as const, reason: "заявка не найдена"};
  if (app.author_id !== input.authorId) return {ok: false as const, reason: "разрешить выполнение может только заказчик"};
  if (app.status !== "pending") return {ok: false as const, reason: "заявка уже рассмотрена"};
  if (!Number.isInteger(input.feePercent) || input.feePercent < 0 || input.feePercent > 100) throw new DomainError("некорректная комиссия рынка");
  const treasury = (await sql.all<{id: number}>("SELECT id FROM accounts WHERE kind='treasury'"))[0]?.id;
  if (!treasury) throw new DomainError("счёт казны не найден");
  const fee = Math.ceil(app.price * input.feePercent / 100);
  const rs = await sql.batch([
    {sql: "UPDATE market_applications SET status='approved',reviewed_at=? WHERE id=? AND status='pending'", params: [input.ts, input.applicationId]},
    {sql: "UPDATE market_lots SET status='closed' WHERE id=? AND status='open' AND moderation_status='approved'", params: [app.lot_id]},
    {sql: "INSERT INTO market_orders(lot_id,buyer_id,seller_id,amount,fee,status,created_at,updated_at) VALUES(?,?,?,?,?,'held',?,?)", params: [app.lot_id, app.author_id, app.applicant_id, app.price, fee, input.ts, input.ts]},
    {sql: "INSERT INTO ledger(ts,kind,from_id,to_id,amount,reason,ref,actor_id,op_id) SELECT ?,'purchase',?,?,?,'заморозка рынка',?,?,? WHERE changes()=1", params: [input.ts, app.author_id, treasury, app.price, `market:application:${input.applicationId}`, app.author_id, `market:hold:${input.applicationId}`]},
    {sql: "UPDATE balances SET balance=balance-?,updated_at=? WHERE account_id=? AND balance>=? AND changes()=1", params: [app.price, input.ts, app.author_id, app.price]},
    {sql: "UPDATE balances SET balance=balance+?,updated_at=? WHERE account_id=? AND changes()=1", params: [app.price, input.ts, treasury]},
  ]);
  if (rs.some((r) => r.changes !== 1)) return {ok: false as const, reason: "недостаточно средств или заявка уже рассмотрена"};
  const orderId = (await sql.all<{id: number}>("SELECT id FROM market_orders WHERE lot_id=? AND buyer_id=? AND seller_id=? ORDER BY id DESC LIMIT 1", app.lot_id, app.author_id, app.applicant_id))[0]?.id;
  if (!orderId) throw new DomainError("заказ удержания не найден");
  await audit(sql, input.ts, app.author_id, "market_order_hold", orderId, `amount=${app.price} fee=${fee}`);
  return {ok: true as const, orderId, fee};
}

export async function rejectMarketApplication(sql: Sql, input: {applicationId: number; authorId: number; reason: string; ts: number}) {
  const row = (await sql.all<{author_id: number; status: string}>("SELECT l.author_id,a.status FROM market_applications a JOIN market_lots l ON l.id=a.lot_id WHERE a.id=?", input.applicationId))[0];
  if (!row) return {ok: false as const, reason: "заявка не найдена"};
  if (row.author_id !== input.authorId) return {ok: false as const, reason: "отклонить заявку может только заказчик"};
  if (row.status !== "pending") return {ok: false as const, reason: "заявка уже рассмотрена"};
  const r = await sql.run("UPDATE market_applications SET status='rejected',reject_reason=?,reviewed_by=?,reviewed_at=? WHERE id=? AND status='pending'", input.reason.trim(), input.authorId, input.ts, input.applicationId);
  if (r.changes !== 1) return {ok: false as const, reason: "заявка уже рассмотрена"};
  await audit(sql, input.ts, input.authorId, "market_application_reject", input.applicationId, input.reason.trim());
  return {ok: true as const};
}

export async function deliverMarketOrder(sql: Sql, input: {orderId: number; sellerId: number; proofFileId: string | null; ts: number}) {
  const order = (await sql.all<{seller_id: number; status: string}>("SELECT seller_id,status FROM market_orders WHERE id=?", input.orderId))[0];
  if (!order) return {ok: false as const, reason: "заказ не найден"};
  if (order.seller_id !== input.sellerId) return {ok: false as const, reason: "отправить работу может только исполнитель"};
  const r = await sql.run("UPDATE market_orders SET status='delivered',proof_file_id=?,delivered_at=?,updated_at=? WHERE id=? AND status='held'", input.proofFileId, input.ts, input.ts, input.orderId);
  if (r.changes !== 1) return {ok: false as const, reason: "заказ уже отправлен, закрыт или оспорен"};
  await audit(sql, input.ts, input.sellerId, "market_order_deliver", input.orderId, input.proofFileId ? "proof_file_id attached" : "text delivery");
  return {ok: true as const};
}

export async function confirmMarketOrder(sql: Sql, input: {orderId: number; buyerId: number; ts: number}) {
  const order = (await sql.all<{seller_id: number; buyer_id: number; amount: number; fee: number; status: string}>("SELECT seller_id,buyer_id,amount,fee,status FROM market_orders WHERE id=?", input.orderId))[0];
  if (!order) return {ok: false as const, reason: "заказ не найден"};
  if (order.buyer_id !== input.buyerId) return {ok: false as const, reason: "подтвердить заказ может только заказчик"};
  if (order.status !== "delivered") return {ok: false as const, reason: "сначала исполнитель должен отправить работу"};
  const treasury = (await sql.all<{id: number}>("SELECT id FROM accounts WHERE kind='treasury'"))[0]?.id;
  if (!treasury) throw new DomainError("казна не найдена");
  const payout = order.amount - order.fee;
  const rs = await sql.batch([
    {sql: "UPDATE market_orders SET status='released',completed_at=?,updated_at=? WHERE id=? AND status='delivered'", params: [input.ts, input.ts, input.orderId]},
    {sql: "UPDATE balances SET balance=balance-?,updated_at=? WHERE account_id=? AND balance>=? AND changes()=1", params: [payout, input.ts, treasury, payout]},
    {sql: "UPDATE balances SET balance=balance+?,updated_at=? WHERE account_id=? AND changes()=1", params: [payout, input.ts, order.seller_id]},
    {sql: "INSERT INTO ledger(ts,kind,from_id,to_id,amount,reason,ref,actor_id,op_id) SELECT ?,'treasury_out',?,?,?,'выплата по заказу рынка',?,?,? WHERE changes()=1", params: [input.ts, treasury, order.seller_id, payout, `market:order:${input.orderId}`, input.buyerId, `market:payout:${input.orderId}`]},
  ]);
  if (rs.some((r) => r.changes !== 1)) return {ok: false as const, reason: "заказ уже обработан или в казне недостаточно средств"};
  await audit(sql, input.ts, input.buyerId, "market_order_release", input.orderId, `payout=${payout} fee=${order.fee}`);
  return {ok: true as const, amount: payout};
}

export async function disputeMarketOrder(sql: Sql, input: {orderId: number; accountId: number; reason: string; ts: number}) {
  const order = (await sql.all<{buyer_id: number; seller_id: number; status: string}>("SELECT buyer_id,seller_id,status FROM market_orders WHERE id=?", input.orderId))[0];
  if (!order) return {ok: false as const, reason: "заказ не найден"};
  if (input.accountId !== order.buyer_id && input.accountId !== order.seller_id) return {ok: false as const, reason: "нет доступа к заказу"};
  if (!["held", "delivered"].includes(order.status)) return {ok: false as const, reason: "спор уже закрыт"};
  if (!input.reason.trim()) return {ok: false as const, reason: "укажите причину спора"};
  const r = await sql.run("UPDATE market_orders SET status='disputed',dispute_reason=?,disputed_by=?,updated_at=? WHERE id=? AND status IN ('held','delivered')", input.reason.trim(), input.accountId, input.ts, input.orderId);
  if (r.changes !== 1) return {ok: false as const, reason: "заказ уже изменён"};
  await audit(sql, input.ts, input.accountId, "market_order_dispute", input.orderId, input.reason);
  return {ok: true as const};
}

export async function resolveMarketDispute(sql: Sql, input: {orderId: number; moderatorId: number; winner: "buyer" | "seller"; ts: number}) {
  const order = (await sql.all<{buyer_id: number; seller_id: number; amount: number; fee: number; status: string}>("SELECT buyer_id,seller_id,amount,fee,status FROM market_orders WHERE id=?", input.orderId))[0];
  if (!order || order.status !== "disputed") return {ok: false as const, reason: "спор не найден или уже решён"};
  const treasury = (await sql.all<{id: number}>("SELECT id FROM accounts WHERE kind='treasury'"))[0]?.id;
  if (!treasury) throw new DomainError("казна не найдена");
  const winnerId = input.winner === "seller" ? order.seller_id : order.buyer_id;
  const payout = input.winner === "seller" ? order.amount - order.fee : order.amount;
  const status = input.winner === "seller" ? "released" : "refunded";
  const ledgerKind = input.winner === "seller" ? "treasury_out" : "refund";
  const rs = await sql.batch([
    {sql: "UPDATE market_orders SET status=?,completed_at=?,updated_at=? WHERE id=? AND status='disputed'", params: [status, input.ts, input.ts, input.orderId]},
    {sql: "UPDATE balances SET balance=balance-?,updated_at=? WHERE account_id=? AND balance>=? AND changes()=1", params: [payout, input.ts, treasury, payout]},
    {sql: "UPDATE balances SET balance=balance+?,updated_at=? WHERE account_id=? AND changes()=1", params: [payout, input.ts, winnerId]},
    {sql: "INSERT INTO ledger(ts,kind,from_id,to_id,amount,reason,ref,actor_id,op_id) SELECT ?,?,?,?,?,'разрешение спора рынка',?,?,? WHERE changes()=1", params: [input.ts, ledgerKind, treasury, winnerId, payout, `market:dispute:${input.orderId}`, input.moderatorId, `market:dispute:${input.orderId}`]},
  ]);
  if (rs.some((r) => r.changes !== 1)) return {ok: false as const, reason: "спор уже решён или в казне недостаточно средств"};
  await audit(sql, input.ts, input.moderatorId, "market_dispute_resolve", input.orderId, `winner=${input.winner} amount=${payout}`);
  return {ok: true as const, amount: payout, status};
}

export async function rateOrder(sql: Sql, input: {orderId: number; raterId: number; score: number; comment: string | null; ts: number}) {
  if (!Number.isInteger(input.score) || input.score < 1 || input.score > 5) return {ok: false as const, reason: "оценка должна быть от 1 до 5"};
  const order = (await sql.all<{buyer_id: number; seller_id: number; status: string}>("SELECT buyer_id,seller_id,status FROM market_orders WHERE id=?", input.orderId))[0];
  if (!order) return {ok: false as const, reason: "заказ не найден"};
  if (order.status !== "released") return {ok: false as const, reason: "оценить можно только завершённый заказ"};
  const targetId = input.raterId === order.buyer_id ? order.seller_id : input.raterId === order.seller_id ? order.buyer_id : null;
  if (targetId === null) return {ok: false as const, reason: "нет доступа к заказу"};
  const existing = await sql.all<{id: number}>("SELECT id FROM market_ratings WHERE order_id=? AND rater_id=? AND target_id=? AND kind='orders'", input.orderId, input.raterId, targetId);
  if (existing.length) return {ok: false as const, reason: "заказ уже оценён"};
  const r = await sql.run("INSERT INTO market_ratings(order_id,rater_id,target_id,score,kind,comment,created_at,updated_at) VALUES(?,?,?,?,'orders',?,?,?)", input.orderId, input.raterId, targetId, input.score, input.comment, input.ts, input.ts);
  if (r.changes !== 1) return {ok: false as const, reason: "не удалось сохранить оценку"};
  await audit(sql, input.ts, input.raterId, "market_order_rating", targetId, `order=${input.orderId} score=${input.score}`);
  return {ok: true as const};
}

export async function addMarketMessage(sql: Sql, input: {lotId: number; orderId: number | null; senderId: number; kind: "text" | "photo" | "video"; body: string | null; fileId: string | null; ts: number}) {
  if (input.kind === "text" && !input.body?.trim()) return {ok: false as const, reason: "сообщение не может быть пустым"};
  if (input.kind !== "text" && !input.fileId) return {ok: false as const, reason: "для медиа нужен file_id"};
  const authorized = input.orderId === null
    ? await sql.all("SELECT id FROM market_lots WHERE id=? AND author_id=? AND status='open'", input.lotId, input.senderId)
    : await sql.all("SELECT id FROM market_orders WHERE id=? AND lot_id=? AND status IN ('held','delivered','disputed','released') AND (buyer_id=? OR seller_id=?)", input.orderId, input.lotId, input.senderId, input.senderId);
  if (!authorized.length) return {ok: false as const, reason: "нет доступа к переписке"};
  const r = await sql.run("INSERT INTO market_messages(lot_id,order_id,sender_id,kind,body,file_id,created_at) VALUES(?,?,?,?,?,?,?)", input.lotId, input.orderId, input.senderId, input.kind, input.body, input.fileId, input.ts);
  if (r.changes !== 1) return {ok: false as const, reason: "не удалось отправить сообщение"};
  const id = (await sql.all<{id: number}>("SELECT id FROM market_messages ORDER BY id DESC LIMIT 1"))[0]?.id;
  if (!id) throw new DomainError("сообщение записано, но не найдено");
  return {ok: true as const, id};
}
