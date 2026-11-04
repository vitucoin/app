// Ambient-типы workerd-контура тестов (vitest.workerd.config.ts).
// "cloudflare:test" и "cloudflare:workers" типизирует @cloudflare/vitest-plugin
// (types/cloudflare-test.d.ts), но Cloudflare.Env должен быть объявлен проектом —
// здесь перечислены тестовые биндинги из miniflare.bindings + wrangler.toml.
declare module "cloudflare:test" {
  export interface D1Migration {
    name: string;
    queries: string[];
  }
  /** Сервис-биндинг к default export main-воркера (тот же изолят, что тесты). */
  export const SELF: import("@cloudflare/workers-types").Fetcher;
  export function applyD1Migrations(
    db: import("@cloudflare/workers-types").D1Database,
    migrations: D1Migration[],
    migrationsTableName?: string,
  ): Promise<void>;
}

declare namespace Cloudflare {
  interface Env {
    /** D1-биндинг воркера (wrangler.toml, локальная база Miniflare). */
    DB: import("@cloudflare/workers-types").D1Database;
    /** KV-биндинг воркера (wrangler.toml, in-memory в тестах). */
    KV: import("@cloudflare/workers-types").KVNamespace;
    /** [vars] wrangler.toml, переопределён тестом. */
    BOT_USERNAME: string;
    /** Тестовый биндинг из vitest.workerd.config.ts (список миграций D1). */
    TEST_MIGRATIONS: {
      name: string;
      queries: string[];
    }[];
  }
}
