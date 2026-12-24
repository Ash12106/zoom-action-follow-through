#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { createProductionApp } from "../src/server.js";

if (!process.env.SETTINGS_MASTER_KEY) {
  console.error("SETTINGS_MASTER_KEY is required (32-byte base64; see README)");
  process.exit(1);
}
const port = Number(process.env.PORT || 8787);
const [appHtml, settingsHtml] = await Promise.all([
  readFile(new URL("../public/app.html", import.meta.url), "utf8"),
  readFile(new URL("../public/settings.html", import.meta.url), "utf8"),
]);
const server = createProductionApp({ appHtml, settingsHtml });
server.listen(port, () => console.log(JSON.stringify({ level: "info", msg: "listening", port })));
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => server.close(() => { server.db.close(); process.exit(0); }));
}
