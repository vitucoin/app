import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// 03.11.2026: workerd-контур тестов (внедрение vitest-plugin, уроки §37–§39/§55).
// Тесты из include исполняются ВНУТРИ workerd через Miniflare — тот же рантайм,
// что прод. Закрывает класс «зелёные в Node, мёртвые в воркере»: nodejs_compat,
// browser-сборки либ (qrcode vs qr-image), поведение D1 (BLOB как Array).
//
// Запуск: npm run test:workerd (из worker/). Это НЕ замена основного набора
// (vitest.config.ts, environment: node) — второй контур для рантайм-проверок.
// Начинаем со smoke-слоя: воркер собирается, поднимается в workerd с
// nodejs_compat, D1-миграции накатываются, экспорт жив. Переводить на workerd
// все 284 теста — отдельное решение: грамми-харнессы завязаны на Node-API
// (Buffer, multipart-моки), их переводить по одному.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations("./migrations");
      return {
        // wrangler.toml отдаёт main, compatibility_date/flags и биндинги
        // DB/KV — Miniflare создаёт их локально (D1 sqlite, KV in-memory),
        // прод-базы не трогаются.
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          bindings: {
            // Тестовое значение для [vars] BOT_USERNAME; секреты сюда не класть.
            BOT_USERNAME: "vitucoin_test_bot",
            // Миграции передаются значением в тест (applyD1Migrations(db, migrations)).
            TEST_MIGRATIONS: migrations,
          },
        },
      };
    }),
  ],
  test: {
    include: ["tests/workerd/**/*.test.ts"],
  },
});
