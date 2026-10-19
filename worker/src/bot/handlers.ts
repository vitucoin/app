import type { Bot } from "grammy";
import type { FlagStore, WizardStore } from "../flags";
import { d1WizardStore, dualWizardStore, kvWizardStore, memWizardStore } from "../flags";
import type { Settings } from "../settings";
import type { Sql } from "../types";
import { createShared } from "./shared";
import { registerCore } from "./core";
import { registerTasksUi } from "./tasks-ui";
import { registerMarketUi } from "./market-ui";
import { registerReportsUi } from "./reports-ui";
import { registerAdminUi } from "./admin-ui";
import { registerWizardsText } from "./wizards-text";

export interface Deps {
  sql: Sql;
  flags: FlagStore;
  settings: Settings;
  rand: () => number;
  testMode: boolean;
  botToken?: string;
  wizards?: WizardStore;
  /** D1 для состояний мастеров: KV в итоге-согласованный и кнопки мастера терялись. */
  db?: D1Database;
  kv?: KVNamespace;
}

export function registerHandlers(bot: Bot, deps: Deps): void {
  // Прод: состояния мастеров в D1 (сильная согласованность на чтение после записи).
  // Тесты и локальные прогоны — KV или in-memory store.
  // Мастера: D1 (сильная согласованность) + KV-страховка. В тестах без db/kv — mem.
  const wizards = deps.wizards ?? (deps.db && deps.kv ? dualWizardStore(deps.db, deps.kv) : deps.db ? d1WizardStore(deps.db) : deps.kv ? kvWizardStore(deps.kv) : memWizardStore());
  const sh = createShared(bot, deps, wizards);

  // Grammy матчит middleware в порядке регистрации; порядок вызовов повторяет
  // исходный порядок блоков монолитного handlers.ts сверху вниз. Критично:
  // - on("message:photo") c next() (доказательство отклика, tasks-ui) строго ДО
  //   on(["message:photo","message:video"]) (доставка рынка, market-ui);
  // - catch-all on("message:text") (wizards-text) — ПОСЛЕДНИМ, после всех
  //   команд и callback-обработчиков, которые он мог бы перехватить.
  registerCore(sh);
  registerTasksUi(sh);
  registerMarketUi(sh);
  registerReportsUi(sh);
  registerAdminUi(sh);
  registerWizardsText(sh);
}
