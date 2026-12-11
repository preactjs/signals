import { defineConfig } from "vitest/config";

// Oracle files only. The repository's own suite keeps running from the root
// config; this one exists so `oracle-gaps` and `vitest` can find the oracles.
export default defineConfig({
	test: {
		include: ["oracles/**/*.oracle.test.ts"],
	},
});
