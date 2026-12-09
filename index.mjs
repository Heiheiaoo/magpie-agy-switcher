// Magpie 插件宿主入口：随 Magpie Bun 宿主启动并在停用插件时自动退出。
import { startServer } from "./lib/server.mjs";

let started = null;

export default {
  id: "magpie-agy-switcher",
  server: async (input, options) => {
    if (!started) {
      const value = Number(options?.port);
      const port = Number.isInteger(value) && value > 0 && value < 65536 ? value : undefined;
      started = startServer({
        port,
        configDir: input?.directory,
      }).catch((error) => {
        started = null;
        throw error;
      });
    }
    await started;
    return {};
  },
};
