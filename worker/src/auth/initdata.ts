/**
 * Проверка подписи initData Telegram WebApp по официальной схеме:
 * secret_key = HMAC_SHA256("WebAppData", bot_token);
 * hash сравнивается с полем hash initData; auth_date обязан быть свежим.
 * Только Web Crypto (crypto.subtle) — в воркере нет Node-модуля crypto.
 */

export interface InitDataUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface InitData {
  user: InitDataUser;
  auth_date: number;
  query_id?: string;
  start_param?: string;
}

const enc = new TextEncoder();

async function hmacSha256Hex(key: ArrayBuffer | Uint8Array, data: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256Bytes(key: string, data: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(data));
  return new Uint8Array(sig);
}

export function sha256Hex(data: string): Promise<string> {
  return crypto.subtle.digest("SHA-256", enc.encode(data)).then((d) => [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join(""));
}

/** Разбор строки initData (URL query) в объект. */
export function parseInitData(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of raw.split("&")) {
    if (!pair) continue;
    const i = pair.indexOf("=");
    if (i < 0) continue;
    out[decodeURIComponent(pair.slice(0, i))] = decodeURIComponent(pair.slice(i + 1).replace(/\+/g, " "));
  }
  return out;
}

export type VerifyResult = { ok: true; data: InitData } | { ok: false; reason: string };

export async function verifyInitData(raw: string, botToken: string, nowSec: number, maxAgeSec = 86400): Promise<VerifyResult> {
  const params = parseInitData(raw);
  const hash = params.hash;
  if (!hash) return { ok: false, reason: "нет подписи" };

  const dataCheckString = Object.keys(params)
    .filter((k) => k !== "hash")
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("\n");

  const secret = await hmacSha256Bytes("WebAppData", botToken);
  const expected = await hmacSha256Hex(secret, dataCheckString);
  if (expected !== hash) return { ok: false, reason: "подпись не совпадает" };

  const authDate = Number(params.auth_date);
  if (!Number.isFinite(authDate)) return { ok: false, reason: "нет даты авторизации" };
  if (nowSec - authDate > maxAgeSec) return { ok: false, reason: "initData просрочена" };

  let user: InitDataUser;
  try {
    user = JSON.parse(params.user ?? "{}") as InitDataUser;
  } catch {
    return { ok: false, reason: "битое поле user" };
  }
  if (!user.id) return { ok: false, reason: "нет идентификатора пользователя" };

  return {
    ok: true,
    data: { user, auth_date: authDate, query_id: params.query_id, start_param: params.start_param },
  };
}

/** Подпись initData для тестов: собирает строку и считает hash по схеме Telegram. */
export async function signInitData(fields: Record<string, string>, botToken: string): Promise<string> {
  const dataCheckString = Object.keys(fields)
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join("\n");
  const secret = await hmacSha256Bytes("WebAppData", botToken);
  const hash = await hmacSha256Hex(secret, dataCheckString);
  const pairs = Object.keys(fields)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(fields[k]!)}`);
  pairs.push(`hash=${hash}`);
  return pairs.join("&");
}
