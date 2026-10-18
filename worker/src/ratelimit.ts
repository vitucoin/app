import type { FlagStore } from "./flags";
import { setFlag } from "./flags";

/**
 * Частотные лимиты переводов. Счётчики приблизительные (KV), их задача —
 * отсечь паразитный трафик и флуд, а не быть точной бухгалтерией.
 */
export interface RateLimits {
  transferPerHour: number;
  transferSameRecipientSec: number;
  floodTransfersPerMin: number;
  repairTimeoutMinutes: number;
}

export type RateResult = { ok: true } | { ok: false; reason: string };

export async function checkTransferRate(
  store: FlagStore,
  limits: RateLimits,
  fromId: number,
  toId: number,
  ts: number,
): Promise<RateResult> {
  const hourKey = `rl:tr:${fromId}:${Math.floor(ts / 3600)}`;
  const pairKey = `rl:trp:${fromId}:${toId}`;
  const floodKey = `rl:flood:${Math.floor(ts / 60)}`;
  // Все три ключа читаем одним round-trip; приоритет проверок сохраняется.
  const [hourRaw, pairRaw, floodRaw] = await Promise.all([
    store.get(hourKey),
    store.get(pairKey),
    store.get(floodKey),
  ]);

  const cur = Number(hourRaw ?? "0");
  if (cur >= limits.transferPerHour) return { ok: false, reason: "Слишком много переводов за час, попробуйте позже" };

  if (pairRaw !== null) return { ok: false, reason: "Этому человеку можно переводить не чаще раза в минуту" };

  const flood = Number(floodRaw ?? "0") + 1;
  if (flood > limits.floodTransfersPerMin) {
    await setFlag(store, "transfers", true, limits.repairTimeoutMinutes);
    return { ok: false, reason: "Переводы временно приостановлены системой" };
  }
  return { ok: true };
}

export async function registerTransfer(store: FlagStore, limits: RateLimits, fromId: number, toId: number, ts: number): Promise<void> {
  const hourKey = `rl:tr:${fromId}:${Math.floor(ts / 3600)}`;
  const floodKey = `rl:flood:${Math.floor(ts / 60)}`;
  // Читаем счётчики параллельно, затем пишем все три ключа параллельно.
  const [hourRaw, floodRaw] = await Promise.all([store.get(hourKey), store.get(floodKey)]);
  const cur = Number(hourRaw ?? "0");
  const flood = Number(floodRaw ?? "0");
  await Promise.all([
    store.put(hourKey, String(cur + 1), 7200),
    store.put(`rl:trp:${fromId}:${toId}`, "1", limits.transferSameRecipientSec),
    store.put(floodKey, String(flood + 1), 120),
  ]);
}
