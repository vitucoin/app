import { applyD1Migrations, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

// Smoke workerd-контура (уроки §37–§39/§55): воркер собирается, поднимается
// в workerd с nodejs_compat, D1-миграции накатаны, роуты отвечают.
// Это приёмочный слой «рантайм жив» — не замена бизнес-тестам в node-наборе.
describe("worker in workerd", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  it("answers GET /api/health", async () => {
    const res = await SELF.fetch("https://example.com/api/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
  });

  it("D1 schema is migrated (settings table exists)", async () => {
    const row = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='settings'",
    ).first<{ name: string }>();
    expect(row?.name).toBe("settings");
  });
});
