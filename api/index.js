const VERSION = "2026-12-10";
// The fast model answers in about a second; the smart one is tried first and the fast one is the safety net.
const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_SMART_MODEL = "gemini-4-hydrogen";
const MAX_HISTORY_MESSAGES = 12;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;
// Yandex waits 4.5 s for a skill response. Timeouts can be tuned via Vercel env vars.
const envMs = (name, fallback) => Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback;
const envStr = (name, fallback = "") => String(process.env[name] || "").trim() || fallback;
const TOTAL_RESPONSE_BUDGET_MS = envMs("TOTAL_RESPONSE_BUDGET_MS", 4100);
const SERPER_TIMEOUT_MS = envMs("SERPER_TIMEOUT_MS", 600);
const GEMINI_TIMEOUT_MS = envMs("GEMINI_TIMEOUT_MS", 3500);
// The limit is a safety margin, not a target length: the prompt asks for a short answer.
const MAX_OUTPUT_TOKENS = envMs("MAX_OUTPUT_TOKENS", 800);
// Thinking tokens count against the limit, so a thinking model needs much more room than its visible answer.
const SMART_MAX_OUTPUT_TOKENS = envMs("SMART_MAX_OUTPUT_TOKENS", 4000);
// If the model is silent for this long, a second request is sent in parallel. "0" turns it off.
const DEFAULT_HEDGE_AFTER_MS = 1500;
const HEDGE_AFTER_MS = envStr("HEDGE_AFTER_MS") === "0" ? 0 : envMs("HEDGE_AFTER_MS", DEFAULT_HEDGE_AFTER_MS);
const MIN_RETRY_MS = 800;
// With a smart model in front, the fast model must still have this long to answer before the deadline.
const FAST_RESERVE_MS = 2000;
// How long the skill remembers the conversation after the last answer. "0" turns the memory off.
const MEMORY_MS = envStr("MEMORY_MINUTES") === "0" ? 0 : envMs("MEMORY_MINUTES", 30) * 60 * 1000;
const MAX_MEMORY_USERS = 200;
// Yandex accepts at most 1 KB of state per JSON object.
const STATE_MAX_BYTES = 900;
// "oneshot": answer and leave the skill. "dialog": stay in the skill until the user says "хватит".
const SESSION_MODE = envStr("SESSION_MODE", "oneshot").toLowerCase() === "dialog" ? "dialog" : "oneshot";
const ONE_SHOT = SESSION_MODE === "oneshot";

const SYSTEM_PROMPT = [
  "Ты — полезный голосовой помощник в навыке Яндекс Алисы.",
  "Отвечай естественно, по-русски, кратко и так, чтобы ответ было удобно слушать.",
  "Обычно используй 1–3 коротких предложения. Не используй Markdown, таблицы, списки с символами или длинные вступления.",
  "Ответ должен быть законченным и не длиннее 900 символов.",
  "Если вопрос требует актуальных данных и переданы результаты поиска, опирайся на них; не выдумывай отсутствующие факты.",
  "Если не знаешь ответа, честно скажи об этом.",
  "Если вопрос продолжает предыдущий разговор, учитывай, о чём шла речь раньше.",
  "Ты не можешь управлять колонкой, умным домом, музыкой, таймерами, будильниками и напоминаниями. Никогда не говори, что выполнил такое действие; вместо этого скажи, что это умеет обычная Алиса, и "
    + (ONE_SHOT ? "предложи повторить команду ей." : "предложи сказать «Алиса, хватит», а потом повторить команду."),
  ONE_SHOT ? "Не задавай встречных вопросов: после твоего ответа навык закрывается." : ""
].filter(Boolean).join(" ");

// The model does not know what day it is; without the date it guesses.
function systemPrompt(timeZone, now = Date.now()) {
  let date = "";
  for (const zone of [timeZone, envStr("TIME_ZONE"), "Europe/Moscow"]) {
    if (!zone || typeof zone !== "string") continue;
    try {
      date = new Intl.DateTimeFormat("ru-RU", {
        timeZone: zone, weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit"
      }).format(new Date(now));
      break;
    } catch {
      // Unknown time zone name: try the next one.
    }
  }
  return date ? `${SYSTEM_PROMPT} Сейчас ${date}.` : SYSTEM_PROMPT;
}

const DEVICE_COMMAND_REPLY = "Это умеет обычная Алиса, а не я. Выхожу из навыка — повторите команду ещё раз.";

// sessionState lives until the session ends; applicationState is kept by Yandex for this device between sessions.
function aliceResponse(text, endSession = false, { sessionState, applicationState } = {}) {
  const result = {
    version: "1.0",
    response: {
      text: fitAliceText(text),
      end_session: endSession
    }
  };
  // Session state is pointless once the session is over.
  if (!endSession && sessionState) result.session_state = sessionState;
  if (applicationState) result.application_state = applicationState;
  return result;
}

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (text.length <= MAX_ALICE_TEXT) return text || "Не удалось подготовить ответ.";

  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);
  const sentenceEnd = Math.max(
    candidate.lastIndexOf(". "),
    candidate.lastIndexOf("! "),
    candidate.lastIndexOf("? ")
  );
  if (sentenceEnd >= 300) return candidate.slice(0, sentenceEnd + 1).trim();

  const lastSpace = candidate.lastIndexOf(" ");
  return (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…";
}

// An answer cut off by the token limit ends mid-sentence. Keep only complete sentences.
function trimToLastSentence(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return text;

  const sentenceEnd = /[.!?…]+["»”)]*(?=\s|$)/g;
  let end = -1;
  let match;
  while ((match = sentenceEnd.exec(text))) {
    // «т. е.», «А. С. Пушкин», «в г.», «3.» — a dot after a single letter or a number is not the end of a sentence.
    if (match[0][0] === "." && /(?:^|[\s(«"„])(?:\p{L}|\d+)$/u.test(text.slice(0, match.index))) continue;
    end = match.index + match[0].length;
  }
  if (end === text.length) return text;
  if (end >= 40) return text.slice(0, end);
  return text + "…";
}

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|вчера|завтра|на этой неделе|в этом (году|месяце)|последн|новост|погод|курс|найди|поищи|узнай|актуальн|сколько стоит|сколько сейчас|(?<![а-яё])цен[аыуе](?![а-яё])|стоимост|свежие данные|что нового|кто выиграл|счёт матча|счет матча|результат|расписани|когда выйдет|когда будет|кто сейчас|\b20[2-3]\d\b/i.test(text);
}

const QUESTION_START = /^(?:(?:а|и|ну|скажи|подскажи|расскажи|объясни|напомни|мне|пожалуйста)\s+)*(?:кто|что|чего|чем|чему|как|какой|какая|какое|какие|каких|почему|зачем|отчего|когда|где|куда|откуда|сколько|чей|чья|чьё|чьи|правда ли|можно ли|расскажи|объясни)(?![а-яё])/;

function isDeviceCommand(text) {
  const t = String(text || "").toLowerCase().trim();
  // «напомни, кто написал…», «кто изобрёл будильник», «что такое пауза» are questions, not commands.
  if (QUESTION_START.test(t.replace(/[,.!?]/g, " ").replace(/\s+/g, " "))) return false;
  return /таймер|будильник|разбуди|напомни|напоминани|секундомер|громче|тише|громкост|без звука|(?<![а-яё])пауз[аы]?(?![а-яё])|следующ(ий|ую) (трек|песн)|(включи|выключи|поставь|запусти|останови)\s+(музык|песн|трек|радио|плейлист|подкаст|альбом|мультик|фильм|сериал|видео|свет|ламп|люстр|розетк|кондиционер|обогреват|телевизор|пылесос|чайник)|(?<![а-яё])(включи|выключи)(?![а-яё])\s*$/.test(t);
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(item => item && (item.role === "user" || item.role === "model") && typeof item.text === "string")
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({ role: item.role, text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS) }));
}

// ---------- Memory: the skill remembers the last questions even though every answer ends the session ----------

// Lives as long as the server instance stays warm. Yandex application state, when enabled, covers the rest.
const memory = new Map();

function memoryKey(body) {
  const session = body?.session || {};
  const id = session.user?.user_id || session.application?.application_id || session.user_id;
  return typeof id === "string" ? id : "";
}

function clip(text, limit) {
  return text.length <= limit ? text : text.slice(0, Math.max(1, limit - 1)).trimEnd() + "…";
}

// Packs the history into a state object that fits the Yandex limit: recent question/answer pairs, shortened.
function packState(history, now = Date.now()) {
  const messages = safeHistory(history);
  let pairs = [];
  for (let i = 0; i < messages.length - 1; i += 1) {
    if (messages[i].role === "user" && messages[i + 1].role === "model") {
      pairs.push([messages[i].text, messages[i + 1].text]);
      i += 1;
    }
  }

  let answerLimit = 220;
  for (;;) {
    const state = {
      at: Math.floor(now / 1000),
      h: pairs.flatMap(([question, answer]) => [clip(question, Math.min(140, answerLimit)), clip(answer, answerLimit)])
    };
    if (Buffer.byteLength(JSON.stringify(state), "utf8") <= STATE_MAX_BYTES) return state;
    if (pairs.length > 1) pairs = pairs.slice(1);
    else if (answerLimit > 60) answerLimit = Math.floor(answerLimit / 2);
    else return { at: state.at, h: [] };
  }
}

// Reads both the packed form ({ at, h }) and the old one ({ history }).
function unpackState(state, fallbackAt = 0) {
  if (!state || typeof state !== "object") return null;
  const at = Number(state.at) > 0 ? Number(state.at) * 1000 : fallbackAt;
  let history = [];
  if (Array.isArray(state.h)) {
    history = safeHistory(state.h.map((text, i) => ({ role: i % 2 ? "model" : "user", text })));
    if (history.length !== state.h.length) history = [];
  } else if (Array.isArray(state.history)) {
    history = safeHistory(state.history);
  }
  return history.length ? { at, history } : null;
}

// Picks the freshest copy of the conversation: this server's memory, the open session, or the device state.
function recall(body, isNewSession, now = Date.now()) {
  const candidates = [];
  const remembered = MEMORY_MS ? memory.get(memoryKey(body)) : null;
  if (remembered) candidates.push({ ...remembered, source: "server" });

  // Session state belongs to the session that is open right now, so it is never stale.
  const session = isNewSession ? null : unpackState(body?.state?.session, now);
  if (session) candidates.push({ ...session, source: "session" });

  const application = MEMORY_MS ? unpackState(body?.state?.application) : null;
  if (application) candidates.push({ ...application, source: "device" });

  let best = null;
  for (const candidate of candidates) {
    if (candidate.source !== "session" && now - candidate.at > MEMORY_MS) continue;
    // Yandex state is stored with one-second precision; on a tie the fuller server copy wins.
    if (!best || Math.floor(candidate.at / 1000) > Math.floor(best.at / 1000)) best = candidate;
  }
  return best || { at: 0, history: [], source: "none" };
}

function remember(body, history, now = Date.now()) {
  const key = memoryKey(body);
  if (!MEMORY_MS || !key) return;
  // Re-inserting moves the entry to the end, so the Map stays ordered from the oldest to the newest.
  memory.delete(key);
  memory.set(key, { at: now, history });
  for (const [otherKey, entry] of memory) {
    if (memory.size <= MAX_MEMORY_USERS && now - entry.at <= MEMORY_MS) break;
    memory.delete(otherKey);
  }
}

function llmError(code, retryable = false) {
  const error = new Error(code);
  error.retryable = retryable;
  return error;
}

function isTimeoutError(error) {
  return error?.name === "AbortError" || error?.name === "TimeoutError" || error?.message === "AbortError";
}

// Network failures and server-side errors are worth one more try; a bad key or a quota is not.
function isRetryable(error) {
  return Boolean(error?.retryable) || error?.name === "TypeError";
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

async function searchWeb(query, timeoutMs) {
  const key = process.env.SERPER_API_KEY;
  if (!key || timeoutMs < 150) return "";

  const serperStartedAt = Date.now();
  try {
    const { response, data } = await fetchJson(
      "https://google.serper.dev/search",
      {
        method: "POST",
        headers: {
          "X-API-KEY": key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ q: query, gl: "ru", hl: "ru", num: 3 })
      },
      Math.min(SERPER_TIMEOUT_MS, timeoutMs)
    );
    console.log(`Serper answered HTTP ${response.status} in ${Date.now() - serperStartedAt} ms`);

    if (!response.ok) {
      console.warn("Serper request failed with HTTP", response.status);
      return "";
    }

    const items = (Array.isArray(data.organic) ? data.organic : [])
      .slice(0, 3)
      .map((item, i) => {
        const title = String(item.title || "").slice(0, 180);
        const snippet = String(item.snippet || "").slice(0, 350);
        const link = String(item.link || "").slice(0, 240);
        return `${i + 1}. ${title}: ${snippet} ${link}`.trim();
      });

    const answerBox = data.answerBox?.answer || data.answerBox?.snippet;
    if (answerBox) items.unshift(`Краткий ответ поисковика: ${String(answerBox).slice(0, 350)}`);
    return items.length ? items.join("\n") : "";
  } catch (error) {
    console.warn(`Serper request failed after ${Date.now() - serperStartedAt} ms (${error?.name}); continuing without search.`);
    return "";
  }
}

function buildPrompt(text, searchContext) {
  return searchContext
    ? `${text}\n\nРезультаты поиска в интернете:\n${searchContext}\nИспользуй их только там, где они относятся к вопросу.`
    : text;
}

function failOnHttpError(status, label) {
  console.error(`${label} request failed with HTTP`, status);
  let error;
  if (status === 401 || status === 403) error = llmError("LLM_KEY_REJECTED");
  else if (status === 429) error = llmError("LLM_QUOTA");
  else error = llmError("LLM_REQUEST_FAILED", status >= 500);
  error.status = status;
  throw error;
}

const BLOCKED_FINISH = /^(SAFETY|RECITATION|PROHIBITED_CONTENT|BLOCKLIST|SPII)$/;

// options: { model, maxOutputTokens, thinkingLevel, timeZone }
async function askGemini(options, text, history, searchContext, timeoutMs) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw llmError("MISSING_LLM_KEY");
  if (timeoutMs < 250) throw llmError("TIME_BUDGET_EXHAUSTED");

  const model = options.model;
  if (!/^[A-Za-z0-9._-]+$/.test(model)) throw llmError("INVALID_MODEL_NAME");

  const contents = safeHistory(history).map(item => ({
    role: item.role,
    parts: [{ text: item.text }]
  }));
  contents.push({ role: "user", parts: [{ text: buildPrompt(text, searchContext) }] });

  const generationConfig = {
    temperature: 0.5,
    maxOutputTokens: options.maxOutputTokens
  };
  // low | medium | high (and minimal for flash-lite models). Not sent when empty: the model default applies.
  const thinkingLevel = String(options.thinkingLevel || "").toLowerCase();
  if (/^[a-z]+$/.test(thinkingLevel) && !/^(default|auto|none|off)$/.test(thinkingLevel)) {
    generationConfig.thinkingConfig = { thinkingLevel };
  }

  const budgetMs = Math.min(GEMINI_TIMEOUT_MS, timeoutMs);
  const startedAt = Date.now();
  const { response, data } = await fetchJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt(options.timeZone) }] },
        contents,
        generationConfig
      })
    },
    budgetMs
  );

  console.log(`Gemini ${model} answered HTTP ${response.status} in ${Date.now() - startedAt} ms (budget ${budgetMs} ms)`);
  if (!response.ok) failOnHttpError(Number(response.status), `Gemini ${model}`);

  const candidate = data?.candidates?.[0];
  const finishReason = String(candidate?.finishReason || "");
  const answer = (candidate?.content?.parts || [])
    .map(part => part?.thought !== true && typeof part?.text === "string" ? part.text : "")
    .join("")
    .trim();

  const usage = data?.usageMetadata || {};
  console.log(`Gemini ${model} finish=${finishReason} answer_tokens=${usage.candidatesTokenCount ?? "?"} thinking_tokens=${usage.thoughtsTokenCount ?? 0}`);

  if (!answer) {
    if (data?.promptFeedback?.blockReason || BLOCKED_FINISH.test(finishReason)) throw llmError("LLM_BLOCKED");
    // The whole limit went into thinking: asking again would end the same way.
    throw llmError("LLM_EMPTY_RESPONSE", finishReason !== "MAX_TOKENS");
  }
  if (finishReason === "MAX_TOKENS") {
    console.warn("Gemini reached the output token limit; the answer is cut to the last full sentence.");
    return trimToLastSentence(answer);
  }
  return answer;
}

// Starts primary(ms). The backup starts after backupAfterMs of silence (when it is a number) or right after the
// primary fails: on any failure with backupOnAnyError, otherwise only on a temporary one.
// An answer of the primary always wins. With waitForPrimary a ready backup answer is held back
// until the primary answers or gives up, so the better model is heard whenever it fits into the time.
function raceWithBackup({ primary, backup, timeoutMs, backupAfterMs, backupOnAnyError = false, waitForPrimary = false }) {
  const startedAt = Date.now();
  const remaining = () => timeoutMs - (Date.now() - startedAt);
  const run = (ask, ms) => Promise.resolve().then(() => ask(ms));

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let primaryError;
    let backupError;
    let backupAnswer;
    let backupState = "idle"; // idle | running | ready | failed

    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle(value);
    };
    // With two different models the error of the fast one says more about what the user should do.
    const failure = () => (waitForPrimary && backupError) || primaryError || backupError;

    const startBackup = reason => {
      if (settled || backupState !== "idle" || remaining() < MIN_RETRY_MS) return;
      backupState = "running";
      console.log(`Model ${reason} after ${Date.now() - startedAt} ms, sending a second request in parallel`);
      run(backup, remaining()).then(
        answer => {
          backupState = "ready";
          backupAnswer = answer;
          if (!waitForPrimary || primaryError) finish(resolve, answer);
        },
        error => {
          backupState = "failed";
          backupError = error;
          if (primaryError) finish(reject, failure());
        }
      );
    };

    if (Number.isFinite(backupAfterMs) && backupAfterMs >= 0) {
      timer = setTimeout(() => startBackup("is still silent"), backupAfterMs);
    }

    run(primary, timeoutMs).then(
      answer => finish(resolve, answer),
      error => {
        primaryError = error;
        clearTimeout(timer);
        if (backupState === "ready") return finish(resolve, backupAnswer);
        if (backupOnAnyError || isRetryable(error)) startBackup("failed");
        if (backupState !== "running") finish(reject, failure());
      }
    );
  });
}

// One model: if it is slow or fails with a temporary error, one more attempt runs in parallel
// and whichever answer comes first is used.
function askWithRetry(ask, timeoutMs) {
  return raceWithBackup({
    primary: ask,
    backup: ask,
    timeoutMs,
    // The silence timer needs room for a second attempt; a retry after an error only needs MIN_RETRY_MS.
    backupAfterMs: HEDGE_AFTER_MS && timeoutMs >= HEDGE_AFTER_MS + MIN_RETRY_MS ? HEDGE_AFTER_MS : undefined
  });
}

function smartModelName(fastModel) {
  const name = envStr("GEMINI_SMART_MODEL", DEFAULT_SMART_MODEL);
  return /^(off|none|no|0|-)$/i.test(name) || name === fastModel ? "" : name;
}

function describeError(error) {
  if (isTimeoutError(error)) return "timeout";
  return `${error?.message || "error"}${error?.status ? ` ${error.status}` : ""}`;
}

// Returns the answer; report (optional) receives which model answered and what happened to the smart one.
function askModel(text, history, searchContext, timeoutMs, { timeZone, report = {} } = {}) {
  const fastModel = envStr("GEMINI_MODEL", DEFAULT_MODEL);
  const smartModel = smartModelName(fastModel);
  const fast = ms => askGemini(
    { model: fastModel, maxOutputTokens: MAX_OUTPUT_TOKENS, thinkingLevel: envStr("GEMINI_THINKING_LEVEL"), timeZone },
    text, history, searchContext, ms
  );
  report.model = fastModel;

  if (!smartModel) return askWithRetry(fast, timeoutMs);

  report.smart = "late";
  const smart = ms => askGemini(
    {
      model: smartModel,
      maxOutputTokens: Math.max(SMART_MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS),
      thinkingLevel: envStr("GEMINI_SMART_THINKING_LEVEL", "low"),
      timeZone
    },
    text, history, searchContext, ms
  ).then(
    answer => {
      report.model = smartModel;
      report.smart = "ok";
      return answer;
    },
    error => {
      report.smart = describeError(error);
      throw error;
    }
  );

  return raceWithBackup({
    primary: smart,
    backup: fast,
    timeoutMs,
    // The fast model starts early enough to answer before the deadline, whatever happens to the smart one.
    backupAfterMs: Math.max(0, Math.min(HEDGE_AFTER_MS || DEFAULT_HEDGE_AFTER_MS, timeoutMs - FAST_RESERVE_MS)),
    backupOnAnyError: true,
    waitForPrimary: true
  });
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_LLM_KEY":
      return "Сервер пока не настроен. Проверьте переменную GEMINI_API_KEY в настройках Vercel.";
    case "LLM_KEY_REJECTED":
      return "Не удалось подключиться к Gemini. Проверьте API-ключ в настройках Vercel.";
    case "LLM_QUOTA":
      return "Сейчас превышен лимит запросов к Gemini. Попробуйте немного позже.";
    case "LLM_BLOCKED":
      return "Я не смогла обработать этот запрос. Попробуйте спросить иначе.";
    case "TIME_BUDGET_EXHAUSTED":
    case "AbortError":
      return "Не успела подготовить ответ. Попробуйте задать вопрос ещё раз, чуть короче.";
    default:
      return "Не получилось получить ответ от нейросети. Попробуйте ещё раз чуть позже.";
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    const fastModel = envStr("GEMINI_MODEL", DEFAULT_MODEL);
    return res.status(200).json({
      ok: true,
      service: "alice-gemini-serper",
      version: VERSION,
      mode: SESSION_MODE,
      model: fastModel,
      smart_model: smartModelName(fastModel) || null,
      memory_minutes: MEMORY_MS / 60000,
      message: "Webhook is ready. Yandex Dialogs should send POST requests to /api."
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const startedAt = Date.now();
  const remainingMs = () => TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);
  const body = req.body && typeof req.body === "object" ? req.body : {};

  // Yandex checks the webhook with "ping" requests; they must not spend the model quota.
  if (body?.request?.original_utterance === "ping") {
    return res.status(200).json(aliceResponse("pong", false));
  }

  const isNewSession = Boolean(body?.session?.new);
  const command = String(body?.request?.command || "").trim();
  // On the first request original_utterance may hold the launch phrase itself, so only command counts.
  const text = isNewSession ? command : (command || String(body?.request?.original_utterance || "").trim());
  // Yandex sends "state" only when the skill storage is switched on; without it state would be thrown away.
  const hasStorage = Boolean(body.state && typeof body.state === "object");
  const recalled = recall(body, isNewSession, startedAt);
  const oldHistory = recalled.history;
  const keepSession = () => hasStorage && oldHistory.length ? { sessionState: packState(oldHistory, recalled.at) } : {};
  console.log(`Request: new_session=${isNewSession} mode=${SESSION_MODE} memory=${recalled.source}:${oldHistory.length} command="${text.slice(0, 120)}"`);

  if (!text) {
    // «Алиса, запусти навык …» without a question: greet and wait for the question.
    return res.status(200).json(aliceResponse(
      "Привет! Я могу ответить на вопрос или найти актуальную информацию. Что хочешь узнать?",
      false,
      keepSession()
    ));
  }

  if (isDeviceCommand(text)) {
    console.log("Device command detected, ending skill session");
    return res.status(200).json(aliceResponse(DEVICE_COMMAND_REPLY, true));
  }

  const report = {};
  // Not part of the Alice protocol: shows in a manual check which model answered and where the memory came from.
  const describe = () => {
    res.setHeader?.("X-Answer-Model", String(report.model || ""));
    res.setHeader?.("X-Smart-Model", String(report.smart || "off"));
    res.setHeader?.("X-Memory", `${recalled.source}:${oldHistory.length}`);
    res.setHeader?.("X-Elapsed-Ms", String(Date.now() - startedAt));
  };

  try {
    let searchContext = "";
    if (isSearchIntent(text) && process.env.SERPER_API_KEY) {
      // Search has a very short budget because Alice expects a response within 4.5 seconds.
      searchContext = await searchWeb(text, Math.min(SERPER_TIMEOUT_MS, Math.max(0, remainingMs() - 2000)));
    }

    const answer = await askModel(
      text,
      oldHistory,
      searchContext,
      Math.max(0, Math.min(GEMINI_TIMEOUT_MS, remainingMs() - 600)),
      { timeZone: body?.meta?.timezone, report }
    );

    const history = [
      ...oldHistory,
      { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "model", text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }
    ].slice(-MAX_HISTORY_MESSAGES);
    const now = Date.now();
    remember(body, history, now);
    const state = hasStorage ? packState(history, now) : undefined;

    describe();
    // One-shot mode: answer and hand control back to Alice, so music and commands work at once.
    return res.status(200).json(aliceResponse(answer, ONE_SHOT, {
      sessionState: state,
      applicationState: MEMORY_MS ? state : undefined
    }));
  } catch (error) {
    // fetch() aborted by AbortController throws an error with name "AbortError" (message differs).
    const safeError = isTimeoutError(error) ? new Error("TIME_BUDGET_EXHAUSTED") : error;
    console.warn("Alice webhook returned a fallback response:", safeError?.message || "unknown error", `after ${Date.now() - startedAt} ms`);
    describe();
    return res.status(200).json(aliceResponse(errorForUser(safeError), ONE_SHOT, keepSession()));
  }
}

export {
  aliceResponse, fitAliceText, trimToLastSentence, isSearchIntent, isDeviceCommand, safeHistory,
  askWithRetry, raceWithBackup, packState, unpackState
};
