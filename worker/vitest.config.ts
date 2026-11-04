import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/*.test.ts"],
    // workerd-контур — отдельный конфиг (vitest.workerd.config.ts); его файлы
    // в node-прогон не попадают.
    exclude: ["**/node_modules/**", "**/workerd/**"],
    environment: "node",
  },
});
