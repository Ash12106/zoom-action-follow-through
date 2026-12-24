#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { CompanySettingsService, FileSettingsStorage, createSettingsServer } from "../src/settings.js";

const port = Number(process.env.PORT || 8787);
const service = new CompanySettingsService({
  storage: new FileSettingsStorage(process.env.SETTINGS_STORE_PATH || "./data/company-settings.json"),
  masterKey: process.env.SETTINGS_MASTER_KEY,
});
const settingsHtml = await readFile(new URL("../public/settings.html", import.meta.url), "utf8");

// Local development only. In production replace this with your session/JWT verifier
// and return the authenticated user id + workspace role. Never trust a role sent by the browser.
const resolveActor = async () => ({
  id: process.env.DEV_ACTOR_ID || "local-owner",
  role: process.env.DEV_ACTOR_ROLE || "owner",
});
createSettingsServer({ service, resolveActor, settingsHtml }).listen(port, () => {
  console.log(`Company settings: http://localhost:${port}/settings`);
});
