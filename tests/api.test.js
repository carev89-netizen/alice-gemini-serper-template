import test from "node:test";
import assert from "node:assert/strict";
import { aliceResponse, fitAliceText, isSearchIntent, safeHistory } from "../api/index.js";

test("Alice response uses required response envelope", () => {
  const state = { at: 1, h: ["вопрос", "ответ"] };
  const result = aliceResponse("Привет", false, { sessionState: state, applicationState: state });
  assert.equal(result.version, "1.0");
  assert.equal(result.response.text, "Привет");
  assert.equal(result.response.end_session, false);
  assert.deepEqual(result.session_state, state);
  assert.deepEqual(result.application_state, state);

  const closing = aliceResponse("Пока", true, { sessionState: state, applicationState: state });
  assert.equal("session_state" in closing, false, "после выхода состояние сессии не нужно");
  assert.deepEqual(closing.application_state, state);
  assert.equal("application_state" in aliceResponse("Привет"), false);
});

test("search intent detects Russian and English freshness requests", () => {
  assert.equal(isSearchIntent("Какая погода сегодня?"), true);
  assert.equal(isSearchIntent("What is the latest news?"), true);
  assert.equal(isSearchIntent("Расскажи сказку"), false);
});

test("long responses are cut at a natural boundary and stay within Alice limit", () => {
  const value = fitAliceText(("Это короткое предложение. ").repeat(100));
  assert.ok(value.length <= 1024);
  assert.ok(value.endsWith("."));
});

test("history filters malformed messages and keeps last 12", () => {
  const input = Array.from({ length: 16 }, (_, i) => ({ role: i % 2 ? "model" : "user", text: String(i) }));
  input.push({ role: "hacker", text: "ignore" }, { role: "user", text: 17 });
  const result = safeHistory(input);
  assert.equal(result.length, 12);
  assert.equal(result[0].text, "4");
  assert.equal(result[11].text, "15");
});

test("GET health check returns an ok response", async () => {
  const handler = (await import("../api/index.js")).default;
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return value; },
    setHeader() {}
  };
  await handler({ method: "GET" }, res);
  assert.equal(statusCode, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.service, "alice-gemini-serper");
});

test("launch request returns a valid Alice greeting without external API keys", async () => {
  const handler = (await import("../api/index.js")).default;
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return value; },
    setHeader() {}
  };
  await handler({ method: "POST", body: { request: { command: "" }, state: { session: { history: [] } } } }, res);
  assert.equal(statusCode, 200);
  assert.equal(payload.version, "1.0");
  assert.match(payload.response.text, /Привет/);
  assert.equal(payload.response.end_session, false);
});

// ---------- Режим «спросил — ответил — вышел», необрезанные ответы, запасной запрос ----------

import { trimToLastSentence } from "../api/index.js";

const ENV_KEYS = [
  "GEMINI_API_KEY", "GEMINI_MODEL", "GEMINI_THINKING_LEVEL", "SERPER_API_KEY", "SESSION_MODE",
  "HEDGE_AFTER_MS", "TOTAL_RESPONSE_BUDGET_MS", "GEMINI_TIMEOUT_MS", "MAX_OUTPUT_TOKENS", "SERPER_TIMEOUT_MS",
  "GEMINI_SMART_MODEL", "GEMINI_SMART_THINKING_LEVEL", "SMART_MAX_OUTPUT_TOKENS", "MEMORY_MINUTES", "TIME_ZONE"
];
let moduleCounter = 0;

// Настройки читаются при загрузке модуля, поэтому под каждый набор переменных модуль грузится заново.
async function loadWith(env) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  try {
    return await import(`../api/index.js?case=${++moduleCounter}`);
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

// Умная модель в тестах выключена, если тест сам её не включает: так видно, какой запрос куда ушёл.
async function call(mod, body, callEnv = {}, headers = {}) {
  const env = { GEMINI_SMART_MODEL: "off", ...callEnv };
  // Переменные из оболочки разработчика не должны влиять на тесты: на время вызова остаются только заданные здесь.
  const saved = Object.fromEntries([...ENV_KEYS, ...Object.keys(env)].map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  let payload;
  const res = {
    status() { return this; },
    json(value) { payload = value; return value; },
    setHeader(name, value) { headers[name] = value; }
  };
  try {
    await mod.default({ method: "POST", body }, res);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return payload;
}

function jsonResponse(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function geminiAnswer(text, finishReason = "STOP", extraParts = []) {
  return jsonResponse({
    candidates: [{ content: { parts: [...extraParts, { text }] }, finishReason }],
    usageMetadata: { candidatesTokenCount: 10 }
  });
}

async function withFetch(fake, run) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (url, options) => {
    calls.push({ url: String(url), options, body: options?.body ? JSON.parse(options.body) : undefined });
    return fake(String(url), options, calls.length);
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = realFetch;
  }
}

const question = (command, isNew = true) => ({
  session: { new: isNew },
  request: { command, original_utterance: command }
});

test("one-shot mode answers and leaves the skill", async () => {
  const mod = await loadWith({});
  await withFetch(async () => geminiAnswer("В Солнечной системе восемь планет."), async calls => {
    const payload = await call(mod, question("сколько планет в солнечной системе"), { GEMINI_API_KEY: "k" });
    assert.equal(payload.response.text, "В Солнечной системе восемь планет.");
    assert.equal(payload.response.end_session, true);
    assert.equal("session_state" in payload, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.generationConfig.maxOutputTokens, 800);
    assert.equal("thinkingConfig" in calls[0].body.generationConfig, false);
    assert.equal(calls[0].body.contents.length, 1);
  });
});

test("launch phrase is not sent to the model as a question", async () => {
  const mod = await loadWith({});
  await withFetch(async () => geminiAnswer("не должно вызываться"), async calls => {
    const payload = await call(mod, {
      session: { new: true },
      request: { command: "", original_utterance: "запусти навык умный помощник" }
    }, { GEMINI_API_KEY: "k" });
    assert.match(payload.response.text, /Привет/);
    assert.equal(payload.response.end_session, false);
    assert.equal(calls.length, 0);
  });
});

test("question after the greeting is answered and the skill closes", async () => {
  const mod = await loadWith({});
  await withFetch(async () => geminiAnswer("Гречку варят пятнадцать минут."), async () => {
    const payload = await call(mod, question("сколько варить гречку", false), { GEMINI_API_KEY: "k" });
    assert.equal(payload.response.end_session, true);
  });
});

test("one-shot mode also leaves the skill after a failure", async () => {
  const mod = await loadWith({ HEDGE_AFTER_MS: "0" });
  await withFetch(async () => jsonResponse({}, 429), async () => {
    const payload = await call(mod, question("расскажи анекдот"), { GEMINI_API_KEY: "k" });
    assert.match(payload.response.text, /лимит/);
    assert.equal(payload.response.end_session, true);
  });
});

test("dialog mode keeps the session open and passes the history", async () => {
  const mod = await loadWith({ SESSION_MODE: "dialog" });
  await withFetch(async () => geminiAnswer("Столица Франции — Париж."), async calls => {
    const body = question("а столица франции", false);
    body.state = { session: { history: [{ role: "user", text: "привет" }, { role: "model", text: "Привет!" }] } };
    const payload = await call(mod, body, { GEMINI_API_KEY: "k" });
    assert.equal(payload.response.end_session, false);
    assert.deepEqual(payload.session_state.h, ["привет", "Привет!", "а столица франции", "Столица Франции — Париж."]);
    assert.equal(calls[0].body.contents.length, 3);
  });
});

test("device command still closes the skill without calling the model", async () => {
  const mod = await loadWith({});
  await withFetch(async () => geminiAnswer("не должно вызываться"), async calls => {
    const payload = await call(mod, question("поставь таймер на пять минут"), { GEMINI_API_KEY: "k" });
    assert.equal(payload.response.end_session, true);
    assert.match(payload.response.text, /обычная Алиса/);
    assert.equal(calls.length, 0);
  });
});

test("answer cut by the token limit ends with a complete sentence", async () => {
  const mod = await loadWith({});
  const cut = "Чёрная дыра — это область пространства с очень сильной гравитацией. Она образуется, когда массивная звезда";
  await withFetch(async () => geminiAnswer(cut, "MAX_TOKENS"), async () => {
    const payload = await call(mod, question("что такое чёрная дыра"), { GEMINI_API_KEY: "k" });
    assert.equal(payload.response.text, "Чёрная дыра — это область пространства с очень сильной гравитацией.");
  });
  assert.equal(trimToLastSentence("Готово."), "Готово.");
  assert.equal(trimToLastSentence("Без единой точки и"), "Без единой точки и…");
});

test("thinking parts are not read aloud", async () => {
  const mod = await loadWith({});
  const thought = [{ text: "Пользователь спрашивает про планеты, надо посчитать.", thought: true }];
  await withFetch(async () => geminiAnswer("Восемь.", "STOP", thought), async () => {
    const payload = await call(mod, question("сколько планет"), { GEMINI_API_KEY: "k" });
    assert.equal(payload.response.text, "Восемь.");
  });
});

test("optional thinking level is passed to Gemini", async () => {
  const mod = await loadWith({});
  await withFetch(async () => geminiAnswer("Ок."), async calls => {
    await call(mod, question("привет как дела"), { GEMINI_API_KEY: "k", GEMINI_THINKING_LEVEL: "minimal" });
    assert.deepEqual(calls[0].body.generationConfig.thinkingConfig, { thinkingLevel: "minimal" });
  });
});

test("slow model gets a parallel second request and the first answer wins", async () => {
  const mod = await loadWith({ HEDGE_AFTER_MS: "100", GEMINI_TIMEOUT_MS: "3000" });
  const fake = (url, options, n) => new Promise((resolve, reject) => {
    if (n === 1) {
      // Первый запрос «завис»: отвечает только на отмену.
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    } else {
      setTimeout(() => resolve(geminiAnswer("Ответ со второй попытки.")), 50);
    }
  });
  await withFetch(fake, async calls => {
    const startedAt = Date.now();
    const payload = await call(mod, question("расскажи про море"), { GEMINI_API_KEY: "k" });
    assert.equal(payload.response.text, "Ответ со второй попытки.");
    assert.equal(calls.length, 2);
    assert.ok(Date.now() - startedAt < 1500, "ответ пришёл, не дожидаясь зависшего запроса");
  });
});

test("temporary server error is retried at once, a bad key is not", async () => {
  const mod = await loadWith({ HEDGE_AFTER_MS: "1500" });
  await withFetch(async (url, options, n) => n === 1 ? jsonResponse({}, 503) : geminiAnswer("Со второго раза."), async calls => {
    const payload = await call(mod, question("привет как дела"), { GEMINI_API_KEY: "k" });
    assert.equal(payload.response.text, "Со второго раза.");
    assert.equal(calls.length, 2);
  });
  await withFetch(async () => jsonResponse({}, 403), async calls => {
    const payload = await call(mod, question("привет как дела"), { GEMINI_API_KEY: "k" });
    assert.match(payload.response.text, /API-ключ/);
    assert.equal(calls.length, 1);
  });
});

test("hung model gives a polite timeout answer inside the Alice limit", async () => {
  const mod = await loadWith({ TOTAL_RESPONSE_BUDGET_MS: "1200", GEMINI_TIMEOUT_MS: "1000", HEDGE_AFTER_MS: "0" });
  const fake = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  });
  await withFetch(fake, async () => {
    const startedAt = Date.now();
    const payload = await call(mod, question("расскажи про море"), { GEMINI_API_KEY: "k" });
    assert.match(payload.response.text, /Не успела/);
    assert.ok(Date.now() - startedAt < 1300);
  });
});

// ---------- Память, умная модель с подстраховкой, уточнения по итогам проверки ----------

import { isDeviceCommand, packState, unpackState, raceWithBackup } from "../api/index.js";

const from = (user, command, extra = {}) => ({
  session: { new: true, user: { user_id: user }, application: { application_id: `device-of-${user}` } },
  request: { command, original_utterance: command },
  ...extra
});
const modelOf = call => call.url.match(/models\/([^:]+):/)[1];
const hang = options => new Promise((resolve, reject) => {
  options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
});
const later = (ms, value) => new Promise(resolve => setTimeout(() => resolve(value), ms));

test("the next question remembers the previous one although the skill closed", async () => {
  const mod = await loadWith({});
  await withFetch(async (url, options, n) => geminiAnswer(n === 1 ? "Пётр Первый — российский император." : "Он умер в 1725 году."), async calls => {
    const first = await call(mod, from("u1", "кто такой пётр первый"), { GEMINI_API_KEY: "k" });
    assert.equal(first.response.end_session, true);
    assert.equal(calls[0].body.contents.length, 1);

    const headers = {};
    const second = await call(mod, from("u1", "а когда он умер"), { GEMINI_API_KEY: "k" }, headers);
    assert.equal(second.response.text, "Он умер в 1725 году.");
    assert.deepEqual(calls[1].body.contents.map(item => [item.role, item.parts[0].text]), [
      ["user", "кто такой пётр первый"],
      ["model", "Пётр Первый — российский император."],
      ["user", "а когда он умер"]
    ]);
    assert.equal(headers["X-Memory"], "server:2");

    // Чужой разговор другому пользователю не подмешивается.
    await call(mod, from("u2", "сколько будет дважды два"), { GEMINI_API_KEY: "k" });
    assert.equal(calls[2].body.contents.length, 1);
  });
});

test("memory fades after the configured time and can be switched off", async () => {
  const short = await loadWith({ MEMORY_MINUTES: "0.001" }); // 60 мс
  await withFetch(async () => geminiAnswer("Ответ."), async calls => {
    await call(short, from("u1", "первый вопрос"), { GEMINI_API_KEY: "k" });
    await later(120);
    await call(short, from("u1", "второй вопрос"), { GEMINI_API_KEY: "k" });
    assert.equal(calls[1].body.contents.length, 1);
  });

  const off = await loadWith({ MEMORY_MINUTES: "0" });
  await withFetch(async () => geminiAnswer("Ответ."), async calls => {
    const state = { application: packState([{ role: "user", text: "раньше" }, { role: "model", text: "было" }]) };
    await call(off, from("u1", "первый вопрос", { state }), { GEMINI_API_KEY: "k" });
    const payload = await call(off, from("u1", "второй вопрос", { state }), { GEMINI_API_KEY: "k" });
    assert.equal(calls[1].body.contents.length, 1);
    assert.equal("application_state" in payload, false);
  });
});

test("Yandex device state restores the conversation on a cold server", async () => {
  const mod = await loadWith({});
  const saved = packState([
    { role: "user", text: "кто такой пётр первый" },
    { role: "model", text: "Пётр Первый — российский император." }
  ]);
  await withFetch(async () => geminiAnswer("Он умер в 1725 году."), async calls => {
    const headers = {};
    const payload = await call(mod, from("u1", "а когда он умер", { state: { application: saved } }), { GEMINI_API_KEY: "k" }, headers);
    assert.equal(calls[0].body.contents.length, 3);
    assert.equal(headers["X-Memory"], "device:2");
    assert.equal(payload.response.end_session, true);
    assert.equal("session_state" in payload, false);
    assert.deepEqual(payload.application_state.h, [
      "кто такой пётр первый", "Пётр Первый — российский император.", "а когда он умер", "Он умер в 1725 году."
    ]);
  });

  // Устаревшее состояние (старше получаса) не используется.
  const stale = { at: Math.floor(Date.now() / 1000) - 3600, h: saved.h };
  const cold = await loadWith({});
  await withFetch(async () => geminiAnswer("Ответ."), async calls => {
    await call(cold, from("u1", "новый вопрос", { state: { application: stale } }), { GEMINI_API_KEY: "k" });
    assert.equal(calls[0].body.contents.length, 1);
  });
});

test("without the Yandex storage no state is sent back", async () => {
  const mod = await loadWith({});
  await withFetch(async () => geminiAnswer("Ответ."), async () => {
    const payload = await call(mod, from("u1", "вопрос"), { GEMINI_API_KEY: "k" });
    assert.equal("application_state" in payload, false);
    assert.equal("session_state" in payload, false);
  });
});

test("packed state always fits the Yandex limit and keeps the latest exchange", () => {
  const long = "Очень длинный ответ про историю государства российского. ".repeat(40);
  const history = [];
  for (let i = 1; i <= 6; i += 1) {
    history.push({ role: "user", text: `Вопрос номер ${i}: ${"подробности ".repeat(30)}` }, { role: "model", text: `Ответ ${i}. ${long}` });
  }
  const state = packState(history, 1_800_000_000_000);
  assert.ok(Buffer.byteLength(JSON.stringify(state), "utf8") <= 900);
  assert.equal(state.at, 1_800_000_000);
  assert.equal(state.h.length % 2, 0);
  assert.ok(state.h.length >= 2);
  assert.match(state.h.at(-2), /^Вопрос номер 6/);
  assert.match(state.h.at(-1), /^Ответ 6\./);

  const short = packState([{ role: "user", text: "раз" }, { role: "model", text: "два" }, { role: "user", text: "три" }, { role: "model", text: "четыре" }]);
  assert.deepEqual(unpackState(short).history.map(item => item.text), ["раз", "два", "три", "четыре"]);
  assert.deepEqual(unpackState({ history: [{ role: "user", text: "старый формат" }] }).history, [{ role: "user", text: "старый формат" }]);
  assert.equal(unpackState({ h: ["вопрос", 5] }), null);
  assert.equal(unpackState(null), null);
});

test("smart model answers when it is fast enough", async () => {
  const mod = await loadWith({});
  await withFetch(async () => geminiAnswer("Умный ответ."), async calls => {
    const headers = {};
    const payload = await call(mod, from("u1", "почему небо голубое", { meta: { timezone: "Asia/Yekaterinburg" } }),
      { GEMINI_API_KEY: "k", GEMINI_MODEL: "fast-model", GEMINI_SMART_MODEL: "smart-model" }, headers);
    assert.equal(payload.response.text, "Умный ответ.");
    assert.equal(calls.length, 1);
    assert.equal(modelOf(calls[0]), "smart-model");
    assert.deepEqual(calls[0].body.generationConfig.thinkingConfig, { thinkingLevel: "low" });
    assert.equal(calls[0].body.generationConfig.maxOutputTokens, 4000);
    assert.match(calls[0].body.systemInstruction.parts[0].text, /Сейчас [а-я]+, \d{1,2} [а-я]+ \d{4}/);
    assert.equal(headers["X-Answer-Model"], "smart-model");
    assert.equal(headers["X-Smart-Model"], "ok");
  });
});

test("smart model is preferred even when the fast one answers first", async () => {
  const mod = await loadWith({ HEDGE_AFTER_MS: "100", GEMINI_TIMEOUT_MS: "3000" });
  const fake = (url, options) => url.includes("smart-model")
    ? later(500, geminiAnswer("Умный ответ."))
    : later(50, geminiAnswer("Быстрый ответ."));
  await withFetch(fake, async calls => {
    const payload = await call(mod, question("почему небо голубое"),
      { GEMINI_API_KEY: "k", GEMINI_MODEL: "fast-model", GEMINI_SMART_MODEL: "smart-model" });
    assert.equal(payload.response.text, "Умный ответ.");
    assert.deepEqual(calls.map(modelOf), ["smart-model", "fast-model"]);
    assert.equal(calls[1].body.generationConfig.maxOutputTokens, 800);
    assert.equal("thinkingConfig" in calls[1].body.generationConfig, false);
  });
});

test("when the smart model is too slow the fast answer is used in time", async () => {
  const mod = await loadWith({ TOTAL_RESPONSE_BUDGET_MS: "1700", GEMINI_TIMEOUT_MS: "1100" });
  const fake = (url, options) => url.includes("smart-model") ? hang(options) : later(100, geminiAnswer("Быстрый ответ."));
  await withFetch(fake, async calls => {
    const headers = {};
    const startedAt = Date.now();
    const payload = await call(mod, question("почему небо голубое"),
      { GEMINI_API_KEY: "k", GEMINI_MODEL: "fast-model", GEMINI_SMART_MODEL: "smart-model" }, headers);
    const elapsed = Date.now() - startedAt;
    assert.equal(payload.response.text, "Быстрый ответ.");
    assert.equal(calls.length, 2);
    assert.ok(elapsed >= 1000 && elapsed < 1500, `умную ждали до срока, но не дольше: ${elapsed} мс`);
    assert.equal(headers["X-Answer-Model"], "fast-model");
    assert.equal(headers["X-Smart-Model"], "timeout");
  });
});

test("any failure of the smart model falls back to the fast one at once", async () => {
  const mod = await loadWith({});
  for (const status of [404, 429, 400, 503]) {
    const fake = async url => url.includes("smart-model") ? jsonResponse({}, status) : geminiAnswer("Быстрый ответ.");
    await withFetch(fake, async calls => {
      const headers = {};
      const startedAt = Date.now();
      const payload = await call(mod, question("почему небо голубое"),
        { GEMINI_API_KEY: "k", GEMINI_MODEL: "fast-model", GEMINI_SMART_MODEL: "smart-model" }, headers);
      assert.equal(payload.response.text, "Быстрый ответ.");
      assert.deepEqual(calls.map(modelOf), ["smart-model", "fast-model"]);
      assert.ok(Date.now() - startedAt < 500);
      assert.match(headers["X-Smart-Model"], new RegExp(String(status)));
    });
  }
});

test("when both models fail the user hears the reason of the fast one", async () => {
  const mod = await loadWith({});
  const fake = async url => jsonResponse({}, url.includes("smart-model") ? 404 : 429);
  await withFetch(fake, async calls => {
    const payload = await call(mod, question("почему небо голубое"),
      { GEMINI_API_KEY: "k", GEMINI_MODEL: "fast-model", GEMINI_SMART_MODEL: "smart-model" });
    assert.match(payload.response.text, /лимит/);
    assert.equal(calls.length, 2);
    assert.equal(payload.response.end_session, true);
  });
});

test("raceWithBackup never answers twice and reports the first failure of a single model", async () => {
  const fail = code => Object.assign(new Error(code), { retryable: true });
  await assert.rejects(
    raceWithBackup({ primary: async () => { throw fail("FIRST"); }, backup: async () => { throw fail("SECOND"); }, timeoutMs: 3000 }),
    /FIRST/
  );
  let backups = 0;
  const answer = await raceWithBackup({
    primary: () => later(30, "основной"),
    backup: () => { backups += 1; return later(5, "запасной"); },
    timeoutMs: 3000,
    backupAfterMs: 10,
    waitForPrimary: true
  });
  assert.equal(answer, "основной");
  assert.equal(backups, 1);
  // Синхронное исключение в запросе не роняет процесс, а становится обычным отказом.
  await assert.rejects(raceWithBackup({ primary: () => { throw new Error("SYNC"); }, backup: async () => "x", timeoutMs: 3000 }), /SYNC/);
});

test("temporary error is retried even when there is no time for the silence timer", async () => {
  const mod = await loadWith({ GEMINI_TIMEOUT_MS: "2000" });
  await withFetch(async (url, options, n) => n === 1 ? jsonResponse({}, 503) : geminiAnswer("Со второго раза."), async calls => {
    const payload = await call(mod, question("привет как дела"), { GEMINI_API_KEY: "k" });
    assert.equal(payload.response.text, "Со второго раза.");
    assert.equal(calls.length, 2);
  });
});

test("an answer blocked by the safety filter is not retried", async () => {
  const mod = await loadWith({});
  await withFetch(async () => jsonResponse({ candidates: [{ finishReason: "SAFETY" }] }), async calls => {
    const payload = await call(mod, question("расскажи что-нибудь"), { GEMINI_API_KEY: "k" });
    assert.match(payload.response.text, /не смогла обработать/);
    assert.equal(calls.length, 1);
  });
});

test("Yandex ping is answered without calling the model", async () => {
  const mod = await loadWith({});
  await withFetch(async () => geminiAnswer("не должно вызываться"), async calls => {
    const payload = await call(mod, { session: { new: true }, request: { command: "ping", original_utterance: "ping" } }, { GEMINI_API_KEY: "k" });
    assert.equal(payload.response.text, "pong");
    assert.equal(calls.length, 0);
  });
});

test("questions that mention a timer or a reminder are not mistaken for commands", () => {
  for (const phrase of ["напомни, кто написал войну и мир", "кто изобрёл будильник", "что такое пауза в музыке",
    "почему ночью тише чем днём", "а как работает таймер", "расскажи про будильник"]) {
    assert.equal(isDeviceCommand(phrase), false, phrase);
  }
  for (const phrase of ["поставь таймер на пять минут", "напомни мне через час выключить плиту", "сделай громче",
    "включи музыку", "разбуди меня в семь", "выключи"]) {
    assert.equal(isDeviceCommand(phrase), true, phrase);
  }
});

test("cut answers do not end on an abbreviation, initials or a list number", () => {
  assert.equal(
    trimToLastSentence("Роман «Евгений Онегин» написал великий русский поэт. Его автор А. С. Пушкин работал над ним с 1823 по"),
    "Роман «Евгений Онегин» написал великий русский поэт."
  );
  assert.equal(
    trimToLastSentence("Сделайте так: 1. Промойте крупу как следует. 2. Залейте водой один к двум. 3. Доведите до"),
    "Сделайте так: 1. Промойте крупу как следует. 2. Залейте водой один к двум."
  );
  assert.equal(trimToLastSentence("Число пи примерно равно 3."), "Число пи примерно равно 3.…");
  assert.equal(
    trimToLastSentence("Гречку варят пятнадцать минут на слабом огне.\nПосле этого дайте ей постоять ещё"),
    "Гречку варят пятнадцать минут на слабом огне."
  );
  assert.equal(
    trimToLastSentence("Учитель посмотрел на класс и сказал: «Это чистая правда.» И добавил ещё кое-что, но"),
    "Учитель посмотрел на класс и сказал: «Это чистая правда.»"
  );
});

test("dialog mode still tells the user how to leave the skill", async () => {
  const dialog = await loadWith({ SESSION_MODE: "dialog" });
  const oneshot = await loadWith({});
  await withFetch(async () => geminiAnswer("Ок."), async calls => {
    await call(dialog, question("сделай свет поярче", false), { GEMINI_API_KEY: "k" });
    await call(oneshot, question("сделай свет поярче", false), { GEMINI_API_KEY: "k" });
    assert.match(calls[0].body.systemInstruction.parts[0].text, /Алиса, хватит/);
    assert.doesNotMatch(calls[1].body.systemInstruction.parts[0].text, /Алиса, хватит/);
  });
});

test("health check shows the version and which models are used", async () => {
  const mod = await loadWith({});
  let payload;
  const res = { status() { return this; }, json(value) { payload = value; }, setHeader() {} };
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  try {
    await mod.default({ method: "GET" }, res);
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value !== undefined) process.env[key] = value;
  }
  assert.match(payload.version, /^\d{4}-\d{2}-\d{2}/);
  assert.equal(payload.mode, "oneshot");
  assert.equal(payload.smart_model, "gemini-4-hydrogen");
  assert.equal(payload.memory_minutes, 30);
});

test("with default settings a hung Gemini still gets an answer inside the Yandex limit", async () => {
  // Одна модель: первый запрос и запасной висят до отмены.
  const single = await loadWith({});
  await withFetch((url, options) => hang(options), async calls => {
    const startedAt = Date.now();
    const payload = await call(single, question("расскажи про море"), { GEMINI_API_KEY: "k" });
    assert.match(payload.response.text, /Не успела/);
    assert.equal(payload.response.end_session, true);
    assert.equal(calls.length, 2);
    assert.ok(Date.now() - startedAt < 4500, `ответ за ${Date.now() - startedAt} мс`);
  });

  // Умная и быстрая модели висят обе, поиск тоже.
  const pair = await loadWith({});
  await withFetch((url, options) => hang(options), async calls => {
    const startedAt = Date.now();
    const payload = await call(pair, question("какая погода сегодня в москве"),
      { GEMINI_API_KEY: "k", SERPER_API_KEY: "s", GEMINI_MODEL: "fast-model", GEMINI_SMART_MODEL: "smart-model" });
    assert.match(payload.response.text, /Не успела/);
    assert.deepEqual(calls.slice(1).map(modelOf), ["smart-model", "fast-model"]);
    assert.ok(Date.now() - startedAt < 4500, `ответ за ${Date.now() - startedAt} мс`);
  });
});

test("only temporary failures are retried, and at most once", async () => {
  const mod = await loadWith({});
  const cases = [
    ["лимит запросов", async () => jsonResponse({}, 429), 1, /лимит/],
    ["блокировка запроса", async () => jsonResponse({ promptFeedback: { blockReason: "SAFETY" } }), 1, /не смогла обработать/],
    ["лимит ушёл на размышления", async () => jsonResponse({ candidates: [{ finishReason: "MAX_TOKENS" }] }), 1, /Не получилось/],
    ["сбой сети", async (url, options, n) => { if (n === 1) throw new TypeError("fetch failed"); return geminiAnswer("Ответ."); }, 2, /^Ответ\.$/],
    ["пустой ответ", async (url, options, n) => n === 1 ? jsonResponse({ candidates: [{ finishReason: "STOP" }] }) : geminiAnswer("Ответ."), 2, /^Ответ\.$/],
    ["два сбоя подряд", async () => jsonResponse({}, 503), 2, /Не получилось/]
  ];
  for (const [name, fake, expectedCalls, expectedText] of cases) {
    await withFetch(fake, async calls => {
      const payload = await call(mod, question("привет как дела"), { GEMINI_API_KEY: "k" });
      assert.equal(calls.length, expectedCalls, name);
      assert.match(payload.response.text, expectedText, name);
    });
  }
});

test("HEDGE_AFTER_MS=0 switches off the second request on silence but not the retry after an error", async () => {
  const mod = await loadWith({ HEDGE_AFTER_MS: "0", TOTAL_RESPONSE_BUDGET_MS: "1500", GEMINI_TIMEOUT_MS: "900" });
  await withFetch((url, options) => hang(options), async calls => {
    await call(mod, question("расскажи про море"), { GEMINI_API_KEY: "k" });
    assert.equal(calls.length, 1);
  });
  await withFetch(async (url, options, n) => n === 1 ? jsonResponse({}, 503) : geminiAnswer("Со второго раза."), async calls => {
    const payload = await call(mod, question("расскажи про море"), { GEMINI_API_KEY: "k" });
    assert.equal(payload.response.text, "Со второго раза.");
    assert.equal(calls.length, 2);
  });
});

test("dialog mode keeps the session and its history after a failure; a misspelt mode means one-shot", async () => {
  const dialog = await loadWith({ SESSION_MODE: "dialog" });
  await withFetch(async () => jsonResponse({}, 429), async () => {
    const body = question("а столица франции", false);
    body.state = { session: packState([{ role: "user", text: "привет" }, { role: "model", text: "Привет!" }]) };
    const payload = await call(dialog, body, { GEMINI_API_KEY: "k" });
    assert.match(payload.response.text, /лимит/);
    assert.equal(payload.response.end_session, false);
    assert.deepEqual(payload.session_state.h, ["привет", "Привет!"]);
  });

  const typo = await loadWith({ SESSION_MODE: "dialogue" });
  await withFetch(async () => geminiAnswer("Ответ."), async () => {
    const payload = await call(typo, question("вопрос"), { GEMINI_API_KEY: "k" });
    assert.equal(payload.response.end_session, true);
  });
});

test("inside an open session the question may come in original_utterance", async () => {
  const mod = await loadWith({});
  await withFetch(async () => geminiAnswer("Ответ."), async calls => {
    await call(mod, { session: { new: false }, request: { command: "", original_utterance: "сколько будет дважды два" } }, { GEMINI_API_KEY: "k" });
    assert.equal(calls[0].body.contents.at(-1).parts[0].text, "сколько будет дважды два");
  });
});
