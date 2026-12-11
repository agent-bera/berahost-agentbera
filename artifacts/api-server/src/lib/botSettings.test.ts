import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BERA_AI_SETTING_TOGGLES,
  isBeraAiBot,
  settingTogglesForBot,
  toggleValueFromEnv,
  toggleEnvVars,
} from "./botSettings.ts";

test("toggle list has exactly the 12 bot-side env names with the agreed defaults", () => {
  assert.equal(BERA_AI_SETTING_TOGGLES.length, 12);
  const byEnv = new Map(BERA_AI_SETTING_TOGGLES.map((t) => [t.env, t]));
  assert.equal(byEnv.get("BERA_STATUS_VIEW")?.default, true);
  assert.equal(byEnv.get("BERA_AUTOTYPING")?.default, true);
  for (const env of [
    "BERA_STATUS_LIKE",
    "BERA_CHATBERA",
    "BERA_CHATBERA_GROUPS",
    "BERA_ALLOW_VIEWONCE_RECOVERY",
    "BERA_ALLOW_DELETED_RECOVERY",
    "BERA_ANTIDELETE_DEFAULT",
    "BERA_ANTIEDIT_DEFAULT",
    "BERA_AUTOBIO",
    "BERA_AUTOREAD",
    "BERA_AUTOREPLY",
  ]) {
    assert.equal(byEnv.get(env)?.default, false, env);
  }
  // No duplicate env names; every toggle has a label and description.
  assert.equal(new Set(BERA_AI_SETTING_TOGGLES.map((t) => t.env)).size, 12);
  for (const t of BERA_AI_SETTING_TOGGLES) {
    assert.ok(t.label.length > 0 && t.desc.length > 0, t.env);
  }
});

test("detection is by cloud-bera repo only", () => {
  assert.equal(isBeraAiBot("https://github.com/bera-tech-ai/cloud-bera"), true);
  assert.equal(isBeraAiBot("https://github.com/bera-tech-ai/cloud-bera.git"), true);
  assert.equal(isBeraAiBot("https://github.com/someone/Flash-MD"), false);
  assert.equal(isBeraAiBot(null), false);
  assert.equal(isBeraAiBot(undefined), false);
  assert.equal(settingTogglesForBot("https://github.com/bera-tech-ai/cloud-bera").length, 12);
  assert.deepEqual(settingTogglesForBot("https://github.com/someone/Flash-MD"), []);
});

test("toggleValueFromEnv: unset falls back to default, 1/0 win", () => {
  const view = BERA_AI_SETTING_TOGGLES.find((t) => t.env === "BERA_STATUS_VIEW")!;
  const like = BERA_AI_SETTING_TOGGLES.find((t) => t.env === "BERA_STATUS_LIKE")!;
  assert.equal(toggleValueFromEnv({}, view), true); // default ON
  assert.equal(toggleValueFromEnv({}, like), false); // default OFF
  assert.equal(toggleValueFromEnv({ BERA_STATUS_VIEW: "0" }, view), false);
  assert.equal(toggleValueFromEnv({ BERA_STATUS_LIKE: "1" }, like), true);
  assert.equal(toggleValueFromEnv({ BERA_STATUS_LIKE: "true" }, like), true);
  assert.equal(toggleValueFromEnv({ BERA_STATUS_LIKE: "false" }, like), false);
});

test("toggleEnvVars encodes booleans as 1/0 strings", () => {
  assert.deepEqual(
    toggleEnvVars({ BERA_STATUS_VIEW: true, BERA_STATUS_LIKE: false }),
    { BERA_STATUS_VIEW: "1", BERA_STATUS_LIKE: "0" },
  );
});
