import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BERA_AI_ENV_FIELDS,
  isBeraAiBot,
  envFieldsForBot,
  booleanFieldValueFromEnv,
  textFieldValueFromEnv,
  envVarsFromFieldValues,
} from "./beraAiEnvFields.ts";

test("field list is exactly the 23 confirmed fields, in order, no duplicates", () => {
  assert.equal(BERA_AI_ENV_FIELDS.length, 23);
  assert.deepEqual(
    BERA_AI_ENV_FIELDS.map((f) => f.env),
    [
      "OWNER_NUMBER",
      "PREFIX",
      "BOT_NAME",
      "OWNER_NAME",
      "BOT_TIMEZONE",
      "BOT_LANG",
      "AUTO_STATUS_VIEW",
      "AUTO_STATUS_LIKE",
      "AUTO_TYPING",
      "AUTO_BIO",
      "AUTO_READ",
      "ANTI_CALL",
      "CHATBERA",
      "NO_PREFIX",
      "PUBLIC_MODE",
      "VIEWONCE_RECOVERY",
      "GROQ_API_KEY",
      "GEMINI_API_KEY",
      "OPENAI_API_KEY",
      "OPENROUTER_API_KEY",
      "NICK_API",
      "NICK_API_KEY",
      "GITHUB_TOKEN",
    ],
  );
  assert.equal(new Set(BERA_AI_ENV_FIELDS.map((f) => f.env)).size, 23);
  for (const f of BERA_AI_ENV_FIELDS) {
    assert.ok(f.label.length > 0 && f.desc.length > 0, f.env);
    assert.ok(["boolean", "text", "secret"].includes(f.type), f.env);
  }
});

test("identity: only OWNER_NUMBER is required; text defaults match the bot side", () => {
  const byEnv = new Map(BERA_AI_ENV_FIELDS.map((f) => [f.env, f]));
  assert.equal(byEnv.get("OWNER_NUMBER")?.required, true);
  assert.equal(byEnv.get("OWNER_NUMBER")?.type, "text");
  for (const env of ["PREFIX", "BOT_NAME", "OWNER_NAME", "BOT_TIMEZONE", "BOT_LANG"]) {
    assert.equal(byEnv.get(env)?.required, undefined, env);
  }
  assert.equal(byEnv.get("PREFIX")?.default, ".");
  assert.equal(byEnv.get("BOT_NAME")?.default, "Bera AI");
  assert.equal(byEnv.get("OWNER_NAME")?.default, "Bera");
  assert.equal(byEnv.get("BOT_LANG")?.default, "en");
});

test("boolean defaults match the confirmed design", () => {
  const byEnv = new Map(BERA_AI_ENV_FIELDS.map((f) => [f.env, f]));
  for (const env of ["AUTO_STATUS_VIEW", "AUTO_TYPING", "CHATBERA"]) {
    assert.equal(byEnv.get(env)?.default, true, env);
    assert.equal(byEnv.get(env)?.type, "boolean", env);
  }
  for (const env of [
    "AUTO_STATUS_LIKE",
    "AUTO_BIO",
    "AUTO_READ",
    "ANTI_CALL",
    "NO_PREFIX",
    "PUBLIC_MODE",
    "VIEWONCE_RECOVERY",
  ]) {
    assert.equal(byEnv.get(env)?.default, false, env);
    assert.equal(byEnv.get(env)?.type, "boolean", env);
  }
});

test("secrets are all optional with no default; no anti-delete field exists", () => {
  const byEnv = new Map(BERA_AI_ENV_FIELDS.map((f) => [f.env, f]));
  for (const env of [
    "GROQ_API_KEY",
    "GEMINI_API_KEY",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "NICK_API",
    "NICK_API_KEY",
    "GITHUB_TOKEN",
  ]) {
    assert.equal(byEnv.get(env)?.type, "secret", env);
    assert.equal(byEnv.get(env)?.default, undefined, env);
    assert.equal(byEnv.get(env)?.required, undefined, env);
  }
  assert.ok(!BERA_AI_ENV_FIELDS.some((f) => f.env.includes("ANTIDELETE")));
  assert.ok(!BERA_AI_ENV_FIELDS.some((f) => f.env.startsWith("BERA_")));
});

test("detection is by cloud-bera repo only", () => {
  assert.equal(isBeraAiBot("https://github.com/bera-tech-ai/cloud-bera"), true);
  assert.equal(isBeraAiBot("https://github.com/bera-tech-ai/cloud-bera.git"), true);
  assert.equal(isBeraAiBot("https://github.com/someone/Flash-MD"), false);
  assert.equal(isBeraAiBot(null), false);
  assert.equal(isBeraAiBot(undefined), false);
  assert.equal(envFieldsForBot("https://github.com/bera-tech-ai/cloud-bera").length, 23);
  assert.deepEqual(envFieldsForBot("https://github.com/someone/Flash-MD"), []);
});

test("booleanFieldValueFromEnv: unset falls back to default, true/false and 1/0 win", () => {
  const view = BERA_AI_ENV_FIELDS.find((f) => f.env === "AUTO_STATUS_VIEW")!;
  const like = BERA_AI_ENV_FIELDS.find((f) => f.env === "AUTO_STATUS_LIKE")!;
  assert.equal(booleanFieldValueFromEnv({}, view), true); // default ON
  assert.equal(booleanFieldValueFromEnv({}, like), false); // default OFF
  assert.equal(booleanFieldValueFromEnv({ AUTO_STATUS_VIEW: "0" }, view), false);
  assert.equal(booleanFieldValueFromEnv({ AUTO_STATUS_LIKE: "1" }, like), true);
  assert.equal(booleanFieldValueFromEnv({ AUTO_STATUS_LIKE: "true" }, like), true);
  assert.equal(booleanFieldValueFromEnv({ AUTO_STATUS_VIEW: "false" }, view), false);
});

test("textFieldValueFromEnv: unset falls back to default, stored value wins", () => {
  const prefix = BERA_AI_ENV_FIELDS.find((f) => f.env === "PREFIX")!;
  const owner = BERA_AI_ENV_FIELDS.find((f) => f.env === "OWNER_NUMBER")!;
  assert.equal(textFieldValueFromEnv({}, prefix), ".");
  assert.equal(textFieldValueFromEnv({ PREFIX: "!" }, prefix), "!");
  assert.equal(textFieldValueFromEnv({}, owner), "");
});

test("envVarsFromFieldValues encodes booleans as true/false and drops empty text", () => {
  assert.deepEqual(
    envVarsFromFieldValues({
      OWNER_NUMBER: "254712345678",
      PREFIX: "",
      BOT_NAME: "Bera AI",
      AUTO_STATUS_VIEW: true,
      AUTO_STATUS_LIKE: false,
      GROQ_API_KEY: "",
    }),
    {
      OWNER_NUMBER: "254712345678",
      BOT_NAME: "Bera AI",
      AUTO_STATUS_VIEW: "true",
      AUTO_STATUS_LIKE: "false",
      // Every boolean field is always sent (defaults fill the rest);
      // empty text/secret fields are dropped.
      AUTO_TYPING: "true",
      AUTO_BIO: "false",
      AUTO_READ: "false",
      ANTI_CALL: "false",
      CHATBERA: "true",
      NO_PREFIX: "false",
      PUBLIC_MODE: "false",
      VIEWONCE_RECOVERY: "false",
    },
  );
});
