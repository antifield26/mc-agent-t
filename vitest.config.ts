import { defineConfig } from "vitest/config";

// Local release checkouts under data/ may contain older copies of the suite.
export default defineConfig({ test: { dir: "tests" } });
