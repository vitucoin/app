export const nowSec = (): number => Math.floor(Date.now() / 1000);

export const monthKey = (ts: number): string => {
  const d = new Date(ts * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

export const dayKey = (ts: number): string => {
  const d = new Date(ts * 1000);
  return `${monthKey(ts)}-${String(d.getUTCDate()).padStart(2, "0")}`;
};

export const SEASON_PERIOD = "season";

/** Человекочитаемое время операции: единый пояс Москвы, формат ДД.ММ.ГГГГ ЧЧ:ММ. */
export function fmtTs(ts: number): string {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ts * 1000)).replace(/,\s/g, " ");
}
