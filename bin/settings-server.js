#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { CompanySettingsService, FileSettingsStorage, createSettingsServer } from "../src/settings.js";

if (!process.env.SETTINGS_ACTOR_ID || !process.env.SETTINGS_ACTOR_ROLE) {
  console.error("SETTINGS_ACTOR_ID and SETTINGS_ACTOR_ROLE are required");
  process.exit(1);
}
const port = Number(process.env.PORT || 8787);
const service = new CompanySettingsService({
  storage: new FileSettingsStorage(process.env.SETTINGS_STORE_PATH || "./data/company-settings.json"),
  masterKey: process.env.SETTINGS_MASTER_KEY,
});
const settingsHtml = await readFile(new URL("../public/settings.html", import.meta.url), "utf8");

// Fail closed: the deployer must name the operator actor for this single-tenant
// server. Multi-user deployments should embed createSettingsApi/createSettingsServer
// behind their own session/JWT verifier instead. Never trust a role sent by the browser.
const resolveActor = async () => ({
  id: process.env.SETTINGS_ACTOR_ID,
  role: process.env.SETTINGS_ACTOR_ROLE,
});
createSettingsServer({ service, resolveActor, settingsHtml }).listen(port, () => {
  console.log(`Company settings: http://localhost:${port}/settings`);
});
