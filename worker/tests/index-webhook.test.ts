import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import worker from "../src/index";
import { d1Sql } from "../src/types";
import type { Env } from "../src/types";
import { makeFakeKv, seededRand, T0 } from "./harness";
import { CONFIGURED_OWNER_TG_ID, register } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";

/**
 * Покрытие default-экспорта src/index.ts: /webhook/telegram, /api/bootstrap,
 * /api/health и scheduled(). Telegram API мокается локальным node:http-сервером
 * через TG_API_ROOT (makeBot читает его и передаёт в grammy client.apiRoot).
 */

// --- мок api.telegram.org ---

const tgCalls: Array<{ method: string; body: Record<string, any> }> = [];
let server: Server | null = null;
let apiRoot = "";

function startTgMock(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += String(c)));
      req.on("end", () => {
        const m = (req.url ?? "").match(/\/bot[^/]+\/(\w+)/);
        const method = m?.[1] ?? "unknown";
        let body: Record<string, any> = {};
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {
          body = { _raw: raw };
        }
        tgCalls.push({ method, body });
        const result =
          method === "getMe"
            ? { id: 1, is_bot: true, first_name: "t", username: "t_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false }
            : true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result }));
      });
    });
    const onError = (err?: unknown) => reject(err);
    srv.on("error", onError);
    srv.listen(port, "127.0.0.1", () => {
      srv.removeListener("error", onError);
      resolve(srv);
    });
  });
}

beforeAll(async () => {
  let lastErr: unknown = null;
  for (let port = 18787; port < 18807; port++) {
    try {
      server = await startTgMock(port);
      apiRoot = `http://127.0.0.1:${port}`;
      return;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`Не удалось поднять мок Telegram API: ${String(lastErr)}`);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
  server = null;
});

beforeEach(() => {
  tgCalls.length = 0;
});

// --- фейковый D1 поверх node:sqlite (тот же движок, что в harness) ---

const migrationDir = fileURLToPath(new URL("../migrations/", import.meta.url).toString());
const migrationFiles = readdirSync(migrationDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();

function makeFakeD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  for (const f of migrationFiles) db.exec(readFileSync(`${migrationDir}${f}`, "utf8"));

  class Stmt {
    private params: unknown[] = [];
    constructor(private sqlText: string) {}
    bind(...p: unknown[]) {
      this.params = p;
      return this;
    }
    execSync() {
      return db.prepare(this.sqlText).run(...(this.params as never[]));
    }
    async first<T>() {
      const rows = db.prepare(this.sqlText).all(...(this.params as never[])) as T[];
      return rows[0] ?? null;
    }
    async all<T>() {
      const results = db.prepare(this.sqlText).all(...(this.params as never[])) as T[];
      return { success: true, meta: { changes: 0, duration: 0, last_row_id: 0, rows_read: results.length, rows_written: 0 }, results };
    }
    async run() {
      const r = this.execSync();
      return { success: true, meta: { changes: Number(r.changes), duration: 0, last_row_id: Number(r.lastInsertRowid), rows_read: 0, rows_written: Number(r.changes) }, results: [] };
    }
    async raw() {
      return [] as unknown[];
    }
  }

  return {
    prepare(sql: string) {
      return new Stmt(sql);
    },
    // Эмуляция атомарности D1 batch: всё или ничего (как в harness.makeSql).
    async batch(stmts: unknown[]) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts as Stmt[]) {
          const r = s.execSync();
          out.push({ success: true, meta: { changes: Number(r.changes), duration: 0, last_row_id: Number(r.lastInsertRowid), rows_read: 0, rows_written: Number(r.changes) }, results: [] });
        }
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 0, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

// --- окружение ---

function makeEnv(over: Partial<Env> = {}): Env {
  return {
    DB: makeFakeD1(),
    KV: makeFakeKv(() => Date.now() / 1000),
    BOT_TOKEN: "123456:TESTTOKEN",
    WEBHOOK_SECRET: "s3cret",
    ADMIN_KEY: "adm1n",
    TG_API_ROOT: apiRoot,
    BUILD_VERSION: "abc1234",
    ...over,
  };
}

const execCtx = {} as ExecutionContext;
const schedCtrl = {} as ScheduledController;

function webhookReq(env: Env, body: string, secret?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (secret !== undefined) headers["X-Telegram-Bot-Api-Secret-Token"] = secret;
  return new Request("https://example.com/webhook/telegram", { method: "POST", headers, body });
}

// --- /webhook/telegram ---

describe("default.fetch /webhook/telegram", () => {
  it("нет заголовка секрета — 401, апдейт не обрабатывается", async () => {
    const env = makeEnv();
    const res = await worker.fetch(webhookReq(env, JSON.stringify({ update_id: 1 })), env, execCtx);
    expect(res.status).toBe(401);
    expect(tgCalls).toHaveLength(0);
  });

  it("неверный секрет — 401", async () => {
    const env = makeEnv();
    const res = await worker.fetch(webhookReq(env, JSON.stringify({ update_id: 1 }), "wrong"), env, execCtx);
    expect(res.status).toBe(401);
    expect(tgCalls).toHaveLength(0);
  });

  it("пустой env.WEBHOOK_SECRET — 401 даже с пустым заголовком (F-014 fail-closed)", async () => {
    const env = makeEnv({ WEBHOOK_SECRET: "" });
    const noHeader = await worker.fetch(webhookReq(env, JSON.stringify({ update_id: 1 })), env, execCtx);
    expect(noHeader.status).toBe(401);
    const emptyHeader = await worker.fetch(webhookReq(env, JSON.stringify({ update_id: 1 }), ""), env, execCtx);
    expect(emptyHeader.status).toBe(401);
    expect(tgCalls).toHaveLength(0);
  });

  it("битое JSON-тело при верном секрете — 400, не 500", async () => {
    const env = makeEnv();
    const res = await worker.fetch(webhookReq(env, "{{{не json", "s3cret"), env, execCtx);
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("bad update");
  });

  it("повторный update_id — { ok:true, skipped:true } (идемпотентность claimUpdate)", async () => {
    const env = makeEnv();
    const body = JSON.stringify({ update_id: 4242 });
    const first = await worker.fetch(webhookReq(env, body, "s3cret"), env, execCtx);
    expect(first.status).toBe(200);
    // Апдейт учтён в ops.
    const ops = await d1Sql(env.DB).all<{ update_id: number }>("SELECT update_id FROM ops");
    expect(ops.map((o) => o.update_id)).toEqual([4242]);

    const second = await worker.fetch(webhookReq(env, body, "s3cret"), env, execCtx);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, skipped: true });
    // Вторая обработка не увеличила число записей ops.
    const ops2 = await d1Sql(env.DB).all<{ update_id: number }>("SELECT update_id FROM ops");
    expect(ops2).toHaveLength(1);
  });
});

// --- /api/bootstrap ---

describe("default.fetch /api/bootstrap", () => {
  function bootstrapReq(key?: string): Request {
    const headers: Record<string, string> = {};
    if (key !== undefined) headers["X-Admin-Key"] = key;
    return new Request("https://example.com/api/bootstrap", { method: "POST", headers });
  }

  it("пустой env.ADMIN_KEY — 403 при любом заголовке (F-014 fail-closed)", async () => {
    const env = makeEnv({ ADMIN_KEY: "" });
    const noHeader = await worker.fetch(bootstrapReq(), env, execCtx);
    expect(noHeader.status).toBe(403);
    const emptyHeader = await worker.fetch(bootstrapReq(""), env, execCtx);
    expect(emptyHeader.status).toBe(403);
    const someHeader = await worker.fetch(bootstrapReq("x"), env, execCtx);
    expect(someHeader.status).toBe(403);
    expect(tgCalls).toHaveLength(0);
  });

  it("неверный ключ — 403", async () => {
    const env = makeEnv();
    const res = await worker.fetch(bootstrapReq("wrong-key"), env, execCtx);
    expect(res.status).toBe(403);
    expect(tgCalls).toHaveLength(0);
  });

  it("успех: getMe + setWebhook на https://<hostname>/webhook/telegram + пользовательское меню", async () => {
    const env = makeEnv();
    const res = await worker.fetch(bootstrapReq("adm1n"), env, execCtx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, bot: "t_bot", owner_command_scopes: 0, admin_command_scopes: 0 });

    const methods = tgCalls.map((c) => c.method);
    expect(methods).toContain("getMe");
    expect(methods).toContain("setWebhook");
    expect(methods).toContain("setMyCommands");

    const setWebhook = tgCalls.find((c) => c.method === "setWebhook")!;
    expect(setWebhook.body.url).toBe("https://example.com/webhook/telegram");
    expect(setWebhook.body.secret_token).toBe("s3cret");
    expect(setWebhook.body.drop_pending_updates).toBe(false);

    // Базовое меню без scope — для всех участников.
    const baseMenu = tgCalls.filter((c) => c.method === "setMyCommands" && c.body.scope === undefined);
    expect(baseMenu).toHaveLength(1);
    const commands = (baseMenu[0]!.body.commands as Array<{ command: string }>).map((c) => c.command);
    expect(commands).toContain("start");
    expect(commands).not.toContain("admin");
    expect(commands).not.toContain("grant");
  });

  it("зарегистрированный владелец получает персональный scope меню", async () => {
    const env = makeEnv();
    const sql = d1Sql(env.DB);
    await register(sql, DEFAULT_SETTINGS, seededRand(31), { tgId: CONFIGURED_OWNER_TG_ID, nick: "Ilya", tgUsername: "ilya" }, T0);

    const res = await worker.fetch(bootstrapReq("adm1n"), env, execCtx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { owner_command_scopes: number; admin_command_scopes: number };
    expect(body.owner_command_scopes).toBe(1);
    expect(body.admin_command_scopes).toBe(0);

    const scoped = tgCalls.find((c) => c.method === "setMyCommands" && c.body.scope !== undefined);
    expect(scoped).toBeDefined();
    expect(scoped!.body.scope).toEqual({ type: "chat", chat_id: CONFIGURED_OWNER_TG_ID });
    const commands = (scoped!.body.commands as Array<{ command: string }>).map((c) => c.command);
    expect(commands).toContain("grant");
    expect(commands).toContain("flags");
  });
});

// --- /api/health через default.fetch ---

describe("default.fetch /api/health", () => {
  it("200, ok:true, version из env.BUILD_VERSION, 8 флагов", async () => {
    const env = makeEnv();
    const res = await worker.fetch(new Request("https://example.com/api/health"), env, execCtx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; ts: number; version: string; flags: Record<string, boolean> };
    expect(body.ok).toBe(true);
    expect(body.version).toBe("abc1234");
    expect(Object.keys(body.flags).sort()).toEqual(
      ["market", "promo", "readonly", "reports", "shop", "signup", "tasks", "transfers"].sort(),
    );
    expect(Object.values(body.flags).every((v) => v === false)).toBe(true);
  });

  it("без BUILD_VERSION — version 'dev'", async () => {
    const env = makeEnv({ BUILD_VERSION: undefined });
    const res = await worker.fetch(new Request("https://example.com/api/health"), env, execCtx);
    const body = (await res.json()) as { version: string };
    expect(body.version).toBe("dev");
  });
});

// --- scheduled ---

describe("default.scheduled", () => {
  it("истёкший flag-ключ удаляется, неистёкший живёт; чистка ops/wizard_states не падает", async () => {
    const env = makeEnv();
    const sql = d1Sql(env.DB);
    const now = Math.floor(Date.now() / 1000);

    // Формат v2: "2|<unix-срок>|<значение>".
    await env.KV.put("flag:market", `2|${now - 100}|1`);
    await env.KV.put("flag:tasks", `2|${now + 3600}|1`);

    await sql.run("INSERT INTO ops (update_id, ts, kind) VALUES (?, ?, ?)", 1, now - 100 * 86400, "tg");
    await sql.run("INSERT INTO ops (update_id, ts, kind) VALUES (?, ?, ?)", 2, now, "tg");
    await sql.run("INSERT INTO wizard_states (chat_id, state, expires_at) VALUES (?, ?, ?)", 1, "{}", now - 10);
    await sql.run("INSERT INTO wizard_states (chat_id, state, expires_at) VALUES (?, ?, ?)", 2, "{}", now + 1000);

    await worker.scheduled(schedCtrl, env);

    const listed = await env.KV.list({ prefix: "flag:" });
    expect(listed.keys.map((k) => k.name)).toEqual(["flag:tasks"]);

    const ops = await sql.all<{ update_id: number }>("SELECT update_id FROM ops");
    expect(ops.map((o) => o.update_id)).toEqual([2]);
    const wiz = await sql.all<{ chat_id: number }>("SELECT chat_id FROM wizard_states");
    expect(wiz.map((w) => w.chat_id)).toEqual([2]);

    // adminChatId пуст — уведомлений в Telegram и аудита flag_change нет.
    expect(tgCalls.some((c) => c.method === "sendMessage")).toBe(false);
    const audits = await sql.all("SELECT id FROM audit_log WHERE action = 'flag_change'");
    expect(audits).toHaveLength(0);
  });

  it("legacy-формат '1|<срок>' тоже снимается по истечении", async () => {
    const env = makeEnv();
    const now = Math.floor(Date.now() / 1000);
    await env.KV.put("flag:reports", `1|${now - 10}`);
    await worker.scheduled(schedCtrl, env);
    const listed = await env.KV.list({ prefix: "flag:" });
    expect(listed.keys).toHaveLength(0);
  });
});
