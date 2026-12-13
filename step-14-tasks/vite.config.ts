import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// cf dev, cf build and cf deploy build the Worker with Cloudflare's Vite plugin,
// which reads cloudflare.config.ts.
export default defineConfig({
  plugins: [cloudflare()],
});
