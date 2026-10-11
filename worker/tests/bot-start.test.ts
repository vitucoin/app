import { describe, expect, it } from "vitest";
import { Bot } from "grammy";
import { makeSql, seededRand, T0 } from "./harness";
import { ensureSystemAccounts } from "../src/domain/accounts";
import { DEFAULT_SETTINGS } from "../src/settings";
import { memFlagStore } from "../src/flags";
import { registerHandlers } from "../src/bot/handlers";

const TOKEN = "123456:TESTTOKEN";

const BOT_INFO = {
  id: 1,
  is_bot: true,
  first_name: "test",
  username: "test_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

/** Бот с перехватом исходящих сообщений: сеть не нужна, отправки копим в массив. */
async function makeBot() {
  const sql = makeSql();
  await ensureSystemAccounts(sql, T0);
  const bot = new Bot(TOKEN, { botInfo: BOT_INFO as never });
  const sent: string[] = [];
  const capture = ((_prev: unknown, method: string, payload: { text?: string }) => {
    if (method === "sendMessage") sent.push(payload.text ?? "");
    return Promise.resolve({ ok: true, result: true });
  }) as never;
  bot.api.config.use(capture);
  registerHandlers(bot, {
    sql,
    flags: memFlagStore(),
    settings: { ...DEFAULT_SETTINGS },
    rand: seededRand(7),
    testMode: false,
  });
  return { bot, sent };
}

function startUpdate(tgId: number, updateId: number) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: T0,
      chat: { id: tgId, type: "private" },
      from: { id: tgId, is_bot: false, first_name: "Тест" },
      text: "/start",
      entities: [{ type: "bot_command", offset: 0, length: 6 }],
    },
  } as never;
}

describe("/start: первым сообщением приходит смайлик", () => {
  it("новичку первым приходит 😍, затем приветствие с логином", async () => {
    const { bot, sent } = await makeBot();
    await bot.handleUpdate(startUpdate(555, 1));
    expect(sent[0]).toBe("😍");
    expect(sent[1]).toContain("Добро пожаловать");
    expect(sent[1]).toContain("Ваш логин:");
  });

  it("повторный /start снова начинается со смайлика", async () => {
    const { bot, sent } = await makeBot();
    await bot.handleUpdate(startUpdate(555, 1));
    await bot.handleUpdate(startUpdate(555, 2));
    expect(sent[0]).toBe("😍");
    expect(sent[2]).toBe("😍");
  });

  it("с дип-ссылкой смайлик приходит раньше результата активации кода", async () => {
    const { bot, sent } = await makeBot();
    const upd = startUpdate(556, 3);
    (upd as { message: { text: string } }).message.text = "/start NOPE123";
    await bot.handleUpdate(upd);
    expect(sent[0]).toBe("😍");
    expect(sent[1]).toContain("Добро пожаловать");
  });
});
