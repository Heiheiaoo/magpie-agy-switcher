#!/usr/bin/env node
// 独立运行入口，方便本地调试或浏览器直接访问。
import { startServer } from "./lib/server.mjs";

const portArg = Number(process.env.PORT || process.argv[2] || 37429);
const port = Number.isInteger(portArg) && portArg > 0 && portArg < 65536 ? portArg : 37429;

const srv = await startServer({ port });
console.log(`magpie-agy-switcher listening on http://127.0.0.1:${srv.port}`);
