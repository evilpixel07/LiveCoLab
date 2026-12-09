import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development the Fastify server runs separately; Vite forwards server paths to it.
const serverOrigin = `http://127.0.0.1:${process.env.PORT ?? "3000"}`;

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": serverOrigin,
      "/healthz": serverOrigin,
      "/socket.io": { target: serverOrigin, ws: true },
    },
  },
});
