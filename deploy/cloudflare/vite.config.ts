import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  publicDir: "../../surfaces/gui/dist",
  plugins: [cloudflare()],
});
