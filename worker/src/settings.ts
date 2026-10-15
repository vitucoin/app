import type { Sql } from "./types";

export interface Settings {
  loginLength: number;
  loginAlphabet: string;
  capMonth: number;
  capDay: number;
  capSeason: number;
  qrOldPercent: number;
  qrUsesPerAccount: number;
  qrNewUserHours: number;
  transferMin: number;
  transferPerHour: number;
  transferSameRecipientSec: number;
  floodTransfersPerMin: number;
  repairTimeoutMinutes: number;
  treasuryBurnPercent: number;
  marketFeePercent: number;
  burnOnDelete: number;
  adminChatId: string;
  reportTags: string[];
  taskPriceSmall: [number, number];
  taskPriceMedium: [number, number];
  taskPriceLarge: [number, number];
  seasonStartedAt: number;
  seasonBurnThreshold: number;
}

export const DEFAULT_SETTINGS: Settings = {
  loginLength: 6,
  loginAlphabet: "ABCDEFGHJKMNPQRSTUVWXYZ23456789",
  capMonth: 5000,
  capDay: 1000,
  capSeason: 300000,
  qrOldPercent: 65,
  qrUsesPerAccount: 5,
  qrNewUserHours: 24,
  transferMin: 1,
  transferPerHour: 30,
  transferSameRecipientSec: 60,
  floodTransfersPerMin: 500,
  repairTimeoutMinutes: 30,
  treasuryBurnPercent: 0,
  marketFeePercent: 5,
  burnOnDelete: 1,
  adminChatId: "",
  reportTags: ["перевод", "задание", "участник", "ошибка", "другое"],
  taskPriceSmall: [20, 50],
  taskPriceMedium: [50, 150],
  taskPriceLarge: [150, 500],
  seasonStartedAt: 0,
  seasonBurnThreshold: 500,
};

/** Значения в таблице settings хранятся как JSON. */
export async function loadSettings(sql: Sql): Promise<Settings> {
  const rows = await sql.all<{ key: string; value: string }>("SELECT key, value FROM settings");
  const out: Settings = { ...DEFAULT_SETTINGS, reportTags: [...DEFAULT_SETTINGS.reportTags] };
  for (const row of rows) {
    if (!(row.key in out)) continue;
    try {
      (out as unknown as Record<string, unknown>)[row.key] = JSON.parse(row.value);
    } catch {
      // битое значение настройки не должно ронять бота: остаётся дефолт
    }
  }
  return out;
}

export async function setSetting(sql: Sql, key: string, value: unknown, actorId: number | null, ts: number): Promise<void> {
  if (!(key in DEFAULT_SETTINGS)) throw new Error(`unknown setting: ${key}`);
  await sql.run(
    `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    key,
    JSON.stringify(value),
    ts,
    actorId,
  );
}
