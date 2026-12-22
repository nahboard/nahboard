import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [cloudflare()],
	fmt: { useTabs: true },
	lint: {
		ignorePatterns: ["app/**", "desktop/**"],
		options: { typeAware: true, typeCheck: true },
	},
});
