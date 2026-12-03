import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    // In development, forward WebSocket signaling to the Node server.
    proxy: { "/ws": { target: "ws://localhost:8080", ws: true } },
  },
});
