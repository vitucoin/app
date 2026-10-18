import type { Sql } from "./types";
import { DomainError } from "./types";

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
  marketFeePercent: number;
  burnOnDelete: number;
  adminChatId: string;
  reportTags: string[];
  taskPriceSmall: [number, number];
  taskPriceMedium: [number, number];
  taskPriceLarge: [number, number];
}

export const DEFAULT_SETTINGS: Settings = {
  loginLength: 6,
  loginAlphabet: "ABCDEFGHJKMNPQRSTUVWXYZ23456789",
  capMonth: 5000,
  capDay: 1000,
  // Сезонный кап = предел эмиссии за весь срок работы системы (счётчик
  // season_counter, миграция 0007). «Сезон» не сбрасывается — DECISIONS 18.10.
  capSeason: 300000,
  qrOldPercent: 65,
  qrUsesPerAccount: 5,
  qrNewUserHours: 24,
  transferMin: 1,
  transferPerHour: 30,
  transferSameRecipientSec: 60,
  floodTransfersPerMin: 500,
  repairTimeoutMinutes: 30,
  marketFeePercent: 5,
  burnOnDelete: 1,
  adminChatId: "",
  reportTags: ["перевод", "задание", "участник", "ошибка", "другое"],
  taskPriceSmall: [20, 50],
  taskPriceMedium: [50, 150],
  taskPriceLarge: [150, 500],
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

/**
 * Whitelist ключей, которые владелец может менять через /set и API, и правила
 * их валидации (F-011). Ключи вне списка (loginLength, loginAlphabet, состав
 * reportTags, ценовые диапазоны заданий) меняются только кодом: ошибка в них
 * ломает регистрацию и экономику незаметно.
 */
const SETTABLE: Record<string, (v: unknown) => boolean> = {
  capMonth: (v) => isPosInt(v),
  capDay: (v) => isPosInt(v),
  capSeason: (v) => isPosInt(v),
  qrOldPercent: (v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 100,
  qrUsesPerAccount: (v) => isPosInt(v),
  qrNewUserHours: (v) => isPosInt(v),
  transferMin: (v) => isPosInt(v),
  transferPerHour: (v) => isPosInt(v),
  transferSameRecipientSec: (v) => isPosInt(v),
  floodTransfersPerMin: (v) => isPosInt(v),
  repairTimeoutMinutes: (v) => isPosInt(v),
  marketFeePercent: (v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 100,
  burnOnDelete: (v) => v === 0 || v === 1,
  adminChatId: (v) => typeof v === "string" && (v === "" || /^-?\d+$/.test(v)),
};

function isPosInt(v: unknown): boolean {
  return Number.isInteger(v) && (v as number) > 0;
}

export function isSettableKey(key: string): boolean {
  return key in SETTABLE;
}

export function listSettableKeys(): string[] {
  return Object.keys(SETTABLE);
}

/**
 * Установка настройки с валидацией. Бросает DomainError при неизвестном ключе
 * или недопустимом значении — сообщения показываются владельцу.
 */
export async function setSetting(sql: Sql, key: string, value: unknown, actorId: number | null, ts: number): Promise<void> {
  const validate = SETTABLE[key];
  if (!validate) throw new DomainError(`Настройка «${key}» не меняется через /set. Доступны: ${Object.keys(SETTABLE).join(", ")}`);
  // Числовые значения из чата приходят строками — приводим к числу перед валидацией.
  let parsed = value;
  if (typeof parsed === "string" && parsed.trim() !== "") {
    const asNum = Number(parsed.trim());
    if (Number.isFinite(asNum) && key !== "adminChatId") parsed = asNum;
    else parsed = parsed.trim();
  }
  if (!validate(parsed)) throw new DomainError(`Недопустимое значение для «${key}»: ${JSON.stringify(value)}`);
  await sql.run(
    `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    key,
    JSON.stringify(parsed),
    ts,
    actorId,
  );
}
