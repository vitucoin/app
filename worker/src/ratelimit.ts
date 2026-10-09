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
  const cur = Number((await store.get(hourKey)) ?? "0");
  if (cur >= limits.transferPerHour) return { ok: false, reason: "слишком много переводов за час, попробуйте позже" };

  const pairKey = `rl:trp:${fromId}:${toId}`;
  if ((await store.get(pairKey)) !== null) return { ok: false, reason: "этому человеку можно переводить не чаще раза в минуту" };

  const floodKey = `rl:flood:${Math.floor(ts / 60)}`;
  const flood = Number((await store.get(floodKey)) ?? "0") + 1;
  if (flood > limits.floodTransfersPerMin) {
    await setFlag(store, "transfers", true, limits.repairTimeoutMinutes);
    return { ok: false, reason: "переводы временно приостановлены системой" };
  }
  return { ok: true };
}

export async function registerTransfer(store: FlagStore, limits: RateLimits, fromId: number, toId: number, ts: number): Promise<void> {
  const hourKey = `rl:tr:${fromId}:${Math.floor(ts / 3600)}`;
  const cur = Number((await store.get(hourKey)) ?? "0");
  await store.put(hourKey, String(cur + 1), 7200);
  await store.put(`rl:trp:${fromId}:${toId}`, "1", limits.transferSameRecipientSec);
  const floodKey = `rl:flood:${Math.floor(ts / 60)}`;
  const flood = Number((await store.get(floodKey)) ?? "0");
  await store.put(floodKey, String(flood + 1), 120);
}
