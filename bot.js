require("dotenv").config();

const makeWASocket = require("@whiskeysockets/baileys").default;
const {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  Presence
} = require("@whiskeysockets/baileys");

const qrcode = require("qrcode-terminal");
const P = require("pino");
// Moondream API: using axios directly (no SDK needed)
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const BOT_NAME = process.env.BOT_NAME || "Corpus";
const OWNER_NUMBER = process.env.OWNER_NUMBER || "";
const OWNER_JID = `${OWNER_NUMBER}@s.whatsapp.net`;

const SAFE_HOME = "/data/data/com.termux/files/home";
const DATA_DIR = path.join(SAFE_HOME, "AI/corpus/data");
const VOICE_DIR = path.join(SAFE_HOME, "AI/corpus/voice");

try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(VOICE_DIR, { recursive: true });
} catch (err) {
  console.log("Dir creation warning:", err.message);
}

const DB_FILE = path.join(DATA_DIR, "memory.json");
const ENV_FILE = path.join(process.env.HOME, "wa-ai-bot/.env");

let botPaused = false;
// ============ AUTO-FIX TRACKING ============
const failureTracker = {};
const AUTO_FIX_THRESHOLD = 3;

function trackFailure(feature) {
    if (!failureTracker[feature]) failureTracker[feature] = { count: 0, lastFailure: 0 };
    failureTracker[feature].count++;
    failureTracker[feature].lastFailure = Date.now();
    console.log("FAIL:", feature, "count:", failureTracker[feature].count);
}

function shouldAutoFix(feature) {
    const f = failureTracker[feature];
    return f && f.count >= AUTO_FIX_THRESHOLD;
}

async function reportFailure(feature, msg, context = "") {
    trackFailure(feature);
    if (shouldAutoFix(feature) && currentSock) {
        await healBot(currentSock, OWNER_JID, feature, msg, context);
    }
}
// ============ END AUTO-FIX ============

// ============ SELF-HEALING LOGIC ============
const selfHeal = {
    sendMessage: { retries: 0, maxRetries: 3 },
    webSearch: { altProvider: 0 },
    imageAnalysis: { altApi: 0 },
    voiceAnalysis: { retryCount: 0 }
};

async function withRetry(fn, options = {}) {
    const { retries = 3, delay = 1000, name = 'op' } = options;
    let lastError;
    for (let i = 0; i < retries; i++) {
        try {
            return await fn();
        } catch (err) {
            lastError = err;
            if (i < retries - 1) {
                console.log("RETRY " + name + " (" + (i+1) + "/" + retries + "): " + err.message);
                await new Promise(r => setTimeout(r, delay * Math.pow(2, i)));
            }
        }
    }
    throw lastError;
}

async function smartSendMessage(sock, jid, message, options = {}) {
    const { retries = 3, delay = 1500 } = options;
    for (let attempt = 0; attempt < retries; attempt++) {
        try {
            await sock.sendMessage(jid, { text: message });
            return { success: true };
        } catch (err) {
            console.log("SEND ATTEMPT " + (attempt+1) + ": " + err.message);
            if (attempt < retries - 1) await new Promise(r => setTimeout(r, delay * Math.pow(2, attempt)));
        }
    }
    try {
        const altJid = jid.replace("@s.whatsapp.net", "@c.us");
        await sock.sendMessage(altJid, { text: message });
        return { success: true, altJid: true };
    } catch (e) {
        return { success: false, error: err?.message };
    }
}

async function altWebSearch(query, providerIndex = 0) {
    const providers = [
        async () => {
            const apiKey = process.env.BRAVE_SEARCH_KEY;
            if (!apiKey) return null;
            const res = await axios.get("https://api.search.brave.com/res/v1/web/search", {
                params: { q: query, count: 3 },
                headers: { "X-Subscription-Token": apiKey },
                timeout: 6000
            });
            const r = res.data?.web?.results?.[0];
            return r ? { text: r.description || r.title, source: "brave" } : null;
        },
        async () => {
            const res = await axios.get("https://api.duckduckgo.com/", {
                params: { q: query, format: "json", no_html: 1 },
                timeout: 6000
            });
            const d = res.data;
            return (d.AbstractText || d.Answer) ? { text: d.AbstractText || d.Answer, source: "ddg" } : null;
        },
        async () => {
            const res = await axios.get("https://html.duckduckgo.com/html/", {
                params: { q: query },
                timeout: 8000
            });
            const match = res.data.match(/<a[^>]*class="result__a"[^>]*>([^<]+)/);
            return match ? { text: match[1].replace(/<[^>]+>/g, ""), source: "ddg-html" } : null;
        }
    ];
    for (let i = providerIndex; i < providers.length; i++) {
        try {
            const result = await providers[i]();
            if (result) return result;
        } catch {}
    }
    return null;
}

async function altImageCaption(imageBuffer, mimeType, apiIndex = 0) {
    const apis = [
        async () => {
            const base64 = imageBuffer.toString("base64");
            const dataUrl = "data:" + mimeType + ";base64," + base64;
            const res = await axios.post("https://api.moondream.ai/v1/caption", { image: dataUrl }, { timeout: 10000 });
            return res.data?.caption || null;
        },
        async () => {
            return "Image received - description unavailable";
        }
    ];
    for (let i = apiIndex; i < apis.length; i++) {
        try {
            const result = await apis[i]();
            if (result) return { caption: result, api: i };
        } catch {}
    }
    return { caption: "Image - description unavailable", api: apis.length - 1 };
}

async function autoFixFeature(sock, from, feature, errorMsg) {
    console.log("SELF-HEAL: " + feature + " - " + errorMsg);
    const heal = selfHeal[feature];
    if (!heal) return;

    if (feature === "webSearch") {
        heal.altProvider = (heal.altProvider + 1) % 3;
        console.log("SEARCH PROVIDER: " + ["brave", "ddg", "ddg-html"][heal.altProvider]);
    } else if (feature === "imageAnalysis") {
        heal.altApi = (heal.altApi + 1) % 2;
        console.log("IMAGE API: " + ["moondream", "fallback"][heal.altApi]);
    }
}
// ============ END SELF-HEALING ============

// ============ AI SELF-HEALING SYSTEM ============
const HEAL_DIR = path.join(SAFE_HOME, "AI/corpus/heal");
const BOT_PATH = path.join(process.env.HOME, "wa-ai-bot/bot.js");
const BACKUP_PREFIX = path.join(process.env.HOME, "wa-ai-bot/bot_backup_HEAL");

let healState = {
    errorLog: [],
    lastHeal: 0,
    healCount: 0,
    maxHealsPerHour: 3
};

try { fs.mkdirSync(HEAL_DIR, { recursive: true }); } catch {}

function logError(error) {
    healState.errorLog.push({ time: Date.now(), error });
    healState.errorLog = healState.errorLog.slice(-20);
}

async function readBotCode() {
    try {
        return fs.readFileSync(BOT_PATH, "utf8");
    } catch { return null; }
}

async function writeBotCode(code) {
    try {
        fs.writeFileSync(BOT_PATH, code);
        return true;
    } catch (e) {
        console.log("WRITE FAILED:", e.message);
        return false;
    }
}

async function createBackup() {
    const code = await readBotCode();
    if (!code) return false;
    const backupPath = BACKUP_PREFIX + "_" + Date.now() + ".js";
    try {
        fs.writeFileSync(backupPath, code);
        console.log("BACKUP CREATED:", backupPath);
        return backupPath;
    } catch { return false; }
}

async function askAIForFix(errorMsg, context) {
    const prompt = `You are a JavaScript expert fixing a WhatsApp bot (baileys library).
Analyze this error and fix the code. Return ONLY the JSON object:

{
  "analysis": "what caused the error",
  "fix": "what needs to be changed",
  "lineRange": "approximate line numbers",
  "codeBefore": "exact code to replace (keep it short)",
  "codeAfter": "exact replacement code"
}

Error: ${errorMsg}
Context: ${context}

If no code fix needed, return: {"fix": "no_fix_needed", "analysis": "..."}`;

    try {
        const res = await axios.post(
            process.env.AI_BASE_URL + "/chat/completions",
            {
                model: process.env.AI_MODEL || "auto",
                messages: [{ role: "user", content: prompt }],
                temperature: 0.3,
                max_tokens: 800
            },
            {
                headers: { Authorization: "Bearer " + process.env.AI_API_KEY, "Content-Type": "application/json" },
                timeout: 30000
            }
        );
        const response = res.data?.choices?.[0]?.message?.content || "";
        const jsonMatch = response.match(/\{[\s\S]*"fix"[\s\S]*\}/);
        if (jsonMatch) {
            return JSON.parse(jsonMatch[0]);
        }
        return { fix: "no_fix_needed", analysis: response.substring(0, 200) };
    } catch (e) {
        console.log("AI FIX REQUEST FAILED:", e.message);
        return null;
    }
}

async function applyAIFix(sock, from, fixData, originalCode) {
    if (!fixData || fixData.fix === "no_fix_needed") {
        console.log("NO FIX NEEDED:", fixData?.analysis || "unknown");
        return false;
    }

    if (!fixData.codeBefore || !fixData.codeAfter) {
        console.log("INCOMPLETE FIX DATA - need codeBefore and codeAfter");
        return false;
    }

    const newCode = originalCode.replace(fixData.codeBefore, fixData.codeAfter);
    if (newCode === originalCode) {
        console.log("CODE NOT CHANGED - pattern not found");
        return false;
    }

    const backup = await createBackup();
    if (!backup) {
        await sock.sendMessage(from, { text: "FAILED: Could not create backup" });
        return false;
    }

    const written = await writeBotCode(newCode);
    if (!written) {
        await sock.sendMessage(from, { text: "FAILED: Could not write fix" });
        return false;
    }

    console.log("CODE FIX APPLIED SUCCESSFULLY");
    return { backup, originalCode };
}

async function restartBot(sock, from) {
    try {
        await sock.sendMessage(from, { text: "RESTARTING BOT..." });
        const { execSync } = require("child_process");
        execSync("pkill -f 'node.*bot.js' || true", { cwd: process.env.HOME + "/wa-ai-bot", stdio: "ignore" });
        await new Promise(r => setTimeout(r, 2000));
        execSync("cd " + process.env.HOME + "/wa-ai-bot && node bot.js > /dev/null 2>&1 &", { detached: true, stdio: "ignore" });
        await sock.sendMessage(from, { text: "BOT RESTARTED - Check if issue is fixed!" });
        return true;
    } catch (e) {
        console.log("RESTART FAILED:", e.message);
        return false;
    }
}

async function healBot(sock, from, feature, errorMsg, context = "") {
    if (healState.healCount >= healState.maxHealsPerHour) {
        console.log("HEAL LIMIT REACHED - too many heals in an hour");
        return;
    }

    if (Date.now() - healState.lastHeal < 600000) {
        console.log("HEAL COOLDOWN - wait 10 minutes");
        return;
    }

    logError(errorMsg);
    healState.lastHeal = Date.now();
    healState.healCount++;

    await sock.sendMessage(from, { text: "ANALYZING ERROR..." });

    const fixData = await askAIForFix(errorMsg, context);
    if (!fixData) {
        await sock.sendMessage(from, { text: "AI ANALYSIS FAILED - manual check needed" });
        return;
    }

    console.log("AI FIX SUGGESTION:", JSON.stringify(fixData, null, 2));

    if (fixData.fix === "no_fix_needed") {
        await sock.sendMessage(from, { text: "AI: " + fixData.analysis });
        return;
    }

    const code = await readBotCode();
    if (!code) {
        await sock.sendMessage(from, { text: "COULD NOT READ BOT CODE" });
        return;
    }

    const result = await applyAIFix(sock, from, fixData, code);
    if (!result) {
        await sock.sendMessage(from, { text: "FIX APPLY FAILED - backup restored" });
        if (result?.backup) {
            const original = fs.readFileSync(result.backup, "utf8");
            fs.writeFileSync(BOT_PATH, original);
        }
        return;
    }

    await sock.sendMessage(from, { text: "FIX APPLIED! Restarting bot..." });
    await new Promise(r => setTimeout(r, 1000));
    await restartBot(sock, from);
}

async function triggerSelfHeal(sock, from, feature, errorMsg, context) {
    const threshold = 3;
    const recent = healState.errorLog.filter(e => e.time > Date.now() - 300000);
    if (recent.length >= threshold) {
        console.log("SELF-HEAL TRIGGERED:", feature, errorMsg);
        await healBot(sock, from, feature, errorMsg, context);
    }
}
// ============ END SELF-HEALING SYSTEM ============

// ============ NEW FEATURES

// Reminders storage
const reminders = {};
function setReminder(id, time, text, jid, sock) {
    const delay = time - Date.now();
    if (delay <= 0) return;
    if (reminders[id]) clearTimeout(reminders[id]);
    reminders[id] = setTimeout(async () => {
        delete reminders[id];
        try {
            await sock.sendMessage(jid, { text: `⏰ Reminder: ${text}` });
        } catch {}
    }, delay);
}
function checkReminders(sock) {
    // Handled by interval
}

function parseTimeToMs(timeStr) {
    const match = timeStr.match(/(\d+)\s*(min(?:ute)?s?|hrs?|hours?|days?|sec(?:ond)?s?)/i);
    if (!match) return null;
    const num = parseInt(match[1]);
    const unit = match[2].toLowerCase();
    if (unit.startsWith('sec')) return num * 1000;
    if (unit.startsWith('min')) return num * 60 * 1000;
    if (unit.startsWith('hr') || unit.startsWith('hour')) return num * 60 * 60 * 1000;
    if (unit.startsWith('day')) return num * 24 * 60 * 60 * 1000;
    return null;
}

// QR Code generation
async function generateQR(text) {
    const QRCode = require('qrcode');
    try {
        return await QRCode.toDataURL(text, { width: 300, margin: 2 });
    } catch { return null; }
}

// Translate function
async function translateText(text, targetLang = 'en') {
    // Use free translation API
    try {
        const res = await axios.post('https://api.mymemory.translated.net/get', {
            q: text,
            langpair: `en|${targetLang}`
        });
        if (res.data?.responseData?.translatedText) {
            return res.data.responseData.translatedText;
        }
    } catch {}
    return null;
}

// Weather function (using wttr.in - free, no API key)
async function getWeather(city) {
    try {
        const res = await axios.get(`https://wttr.in/${encodeURIComponent(city)}?format=j1`);
        const data = res.data;
        if (data.current_condition?.[0]) {
            const c = data.current_condition[0];
            return `${city}: ${c.temp_C}°C, ${c.weatherDesc?.[0]?.value || 'N/A'}\n💧 Humidity: ${c.humidity}% | 💨 Wind: ${c.windspeedKmph} km/h\n🌡️ Feels like: ${c.FeelsLikeC}°C`;
        }
    } catch {}
    return null;
}

// Download from URL
async function downloadFromUrl(url) {
    try {
        const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 });
        return res.data;
    } catch { return null; }
}

// Keyword auto-replies storage
const keywordReplies = {};
function addKeywordReply(keyword, response) {
    keywordReplies[keyword.toLowerCase()] = response;
}
function getKeywordReply(text) {
    const lower = text.toLowerCase();
    for (const [keyword, reply] of Object.entries(keywordReplies)) {
        if (lower.includes(keyword)) return reply;
    }
    return null;
}
// Initialize some defaults
addKeywordReply('hello', 'Hey there! 👋');
addKeywordReply('hi', 'Hello! 👋');
addKeywordReply('good morning', 'Good morning! ☀️');
addKeywordReply('good night', 'Good night! 🌙');
addKeywordReply("thanks", "You're welcome! 😊");
addKeywordReply('bye', 'See you later! 👋');

// ============ END NEW FEATURES ============



const AI_PROVIDERS = [
  { name: 'modelrelay', url: process.env.AI_BASE_URL, key: process.env.AI_API_KEY, model: process.env.AI_MODEL },
  { name: 'groq', url: process.env.AI_GROQ_URL, key: process.env.AI_GROQ_KEY, model: process.env.AI_GROQ_MODEL },
  { name: 'openrouter', url: process.env.AI_OR_URL, key: process.env.AI_OR_KEY, model: process.env.AI_OR_MODEL },
  { name: 'opencode', url: process.env.AI_OPENCODE_URL, key: process.env.AI_OPENCODE_KEY, model: process.env.AI_OPENCODE_MODEL },
  { name: 'zen2', url: process.env.AI_ZEN2_URL, key: process.env.AI_ZEN2_KEY, model: process.env.AI_ZEN2_MODEL },
  { name: 'zen3', url: process.env.AI_ZEN3_URL, key: process.env.AI_ZEN3_KEY, model: process.env.AI_ZEN3_MODEL },
  { name: 'cloudflare', url: process.env.AI_CLOUDFLARE_URL, key: process.env.AI_CLOUDFLARE_KEY, model: process.env.AI_CLOUDFLARE_MODEL },
];

function cleanAIResponse(text) {
  if (!text) return text;
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  text = text.replace(/^Thinking:.*$/gim, '');
  text = text.replace(/^Reasoning:.*$/gim, '');
  text = text.replace(/^Let me think.*$/gim, '');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

async function tryProvider(provider, messages, retries = 2) {
  if (!provider.url) return null;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await axios.post(
        `${provider.url}/chat/completions`,
        { model: provider.model || "auto", messages, temperature: 0.6, max_tokens: 500 },
        { headers: { Authorization: `Bearer ${provider.key}`, "Content-Type": "application/json" }, timeout: 25000 }
      );
      let reply = res.data?.choices?.[0]?.message?.content || null;
      if (reply) reply = cleanAIResponse(reply);
      return reply;
    } catch (err) {
      console.log(`${provider.name} attempt ${i+1} failed: ${err.message}`);
    }
  }
  return null;
}

async function generateResponseWithFallback(messages) {
  for (const provider of AI_PROVIDERS) {
    const reply = await tryProvider(provider, messages);
    if (reply) {
      console.log(`SUCCESS via ${provider.name}`);
      return reply;
    }
  }
  return null;
}
let currentSock = null;

let externalDocsCache = {
  loadedAt: 0,
  behavior: "", knowledge: "", words: "", people: "", preferences: "",
  lore: "", facts: "", relationships: "", speakingStyle: "", currentContext: ""
};

const DOC_CATEGORIES = {
  behavior: "BEHAVIOR_DOC_URL", knowledge: "KNOWLEDGE_DOC_URL", words: "WORDS_DOC_URL",
  people: "PEOPLE_DOC_URL", preferences: "PREFERENCES_DOC_URL", lore: "LORE_DOC_URL",
  facts: "FACTS_DOC_URL", relationships: "RELATIONSHIP_DOC_URL",
  speakingStyle: "SPEAKING_STYLE_DOC_URL", currentContext: "CURRENT_CONTEXT_DOC_URL"
};

function googleDocExportUrl(url = "") {
  const match = url.match(/\/document\/d\/([^/]+)/);
  if (!match) return url;
  return `https://docs.google.com/document/d/${match[1]}/export?format=txt`;
}

async function fetchDocText(url) {
  if (!url) return "";
  try {
    const exportUrl = googleDocExportUrl(url);
    const res = await axios.get(exportUrl, { timeout: 12000 });
    return String(res.data || "").trim().slice(0, 12000);
  } catch (err) {
    console.log("DOC LOAD ERROR:", err.message);
    return "";
  }
}

async function loadExternalDocs() {
  const now = Date.now();
  // Cache for 15 minutes to reduce latency
  if (now - externalDocsCache.loadedAt < 15 * 60 * 1000) return externalDocsCache;

  externalDocsCache = {
    loadedAt: now,
    behavior: await fetchDocText(process.env.BEHAVIOR_DOC_URL),
    knowledge: await fetchDocText(process.env.KNOWLEDGE_DOC_URL),
    words: await fetchDocText(process.env.WORDS_DOC_URL),
    people: await fetchDocText(process.env.PEOPLE_DOC_URL),
    preferences: await fetchDocText(process.env.PREFERENCES_DOC_URL),
    lore: await fetchDocText(process.env.LORE_DOC_URL),
    facts: await fetchDocText(process.env.FACTS_DOC_URL),
    relationships: await fetchDocText(process.env.RELATIONSHIP_DOC_URL),
    speakingStyle: await fetchDocText(process.env.SPEAKING_STYLE_DOC_URL),
    currentContext: await fetchDocText(process.env.CURRENT_CONTEXT_DOC_URL)
  };

  console.log("EXTERNAL DOCS LOADED:", {
    behavior: externalDocsCache.behavior.length,
    knowledge: externalDocsCache.knowledge.length,
    words: externalDocsCache.words.length,
    people: externalDocsCache.people.length,
    preferences: externalDocsCache.preferences.length,
    lore: externalDocsCache.lore.length,
    facts: externalDocsCache.facts.length,
    relationships: externalDocsCache.relationships.length,
    speakingStyle: externalDocsCache.speakingStyle.length,
    currentContext: externalDocsCache.currentContext.length
  });

  return externalDocsCache;
}

function updateEnvFile(key, value) {
  try {
    let envContent = "";
    if (fs.existsSync(ENV_FILE)) envContent = fs.readFileSync(ENV_FILE, "utf8");
    const lines = envContent.split("\n");
    const keyExists = lines.some(line => line.trim().startsWith(key + "="));

    if (keyExists) {
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim().startsWith(key + "=")) {
          lines[i] = `${key}=${value}`;
          break;
        }
      }
    } else {
      lines.push(`${key}=${value}`);
    }

fs.writeFileSync(ENV_FILE, lines.join("\n"));
    process.env[key] = value;
    console.log(`ENV UPDATED: ${key}=${value}`);
    return true;
  } catch (err) {
    console.log("ENV UPDATE ERROR:", err.message);
    return false;
  }
}

function parseDocCommand(text) {
  const urlMatch = text.match(/https?:\/\/docs\.google\.com\/document\/d\/[^\s]+/);
  if (!urlMatch) return null;
  const url = urlMatch[0];
  const lower = text.toLowerCase();

  const categoryMap = {
    behavior: ["behavior", "behave"], knowledge: ["knowledge", "know"],
    words: ["words", "style", "word", "styles"], people: ["people", "person"],
    preferences: ["preferences", "pref", "prefers"], lore: ["lore"],
    facts: ["facts", "fact", "permanent"], relationships: ["relationships", "relation", "rel"],
    speakingStyle: ["speaking style", "speak"], currentContext: ["current context", "context", "current"]
  };

  for (const [category, keywords] of Object.entries(categoryMap)) {
    if (keywords.some(k => lower.includes(k))) {
      return { category, url };
    }
  }
  return null;
}

console.log("BOT PAUSED STATE RESET:", botPaused);

const processedMessages = new Set();
const activeGroups = new Map();
const botReplyCache = new Set();
const typingIntervals = new Map();
const msgTimestamps = new Map();
const processedParticipants = new Set();
let reconnectCount = 0;

function startTyping(sock, jid) {
  if (!sock.sendPresence) return;
  stopTyping(sock, jid);
  sock.sendPresence(Presence.composing, jid).catch(() => {});
  const intervalId = setInterval(() => {
    sock.sendPresence(Presence.composing, jid).catch(() => {});
  }, 8000);
  typingIntervals.set(jid, intervalId);
}

function stopTyping(sock, jid) {
  const intervalId = typingIntervals.get(jid);
  if (intervalId) {
    clearInterval(intervalId);
    typingIntervals.delete(jid);
  }
  if (sock.sendPresence) {
    sock.sendPresence(Presence.paused, jid).catch(() => {});
  }
}
async function sendSmartReply(sock, jid, text, isOwner = false, isQuestion = false) {
  const cleanReply = String(text).trim();
  if (!cleanReply) return false;

  botReplyCache.add(cleanReply);
  setTimeout(() => botReplyCache.delete(cleanReply), 120000);


  let sent = false;
  for (let i = 0; i < 2; i++) {
    try {
      await sock.sendMessage(jid, { text: cleanReply });
      sent = true;
      break;
    } catch (err) {
      console.log("SEND FAILED:", i + 1, err.message);
      if (i === 0) await new Promise(r => setTimeout(r, 1000));
    }
  }
  return sent;
}


// SELF-REPLY helpers
let botReplyHistory = {};
let botEmotions = { mood: 'neutral', intensity: 0.5, lastUpdate: Date.now() };
let intrusiveCooldown = {}; // jid -> timestamp of last intrusive // jid -> array of last bot messages

async function shouldSelfReply(msg, lastBotReply, text) {
  if (!lastBotReply || !lastBotReply.length) return false;
  const lower = text.toLowerCase();
  if (!(lower.includes('explain') || lower.includes('elaborate') || lower.includes('more'))) return false;
  // Simple heuristic: last bot reply contains last 3 words of user query
  const lastWords = text.split(' ').slice(-3).join(' ').toLowerCase();
  return lastBotReply.some(r => r.toLowerCase().includes(lastWords));
}

// ALLOWLIST auto-talk
let ALLOWLIST_CACHE = { numbers: [], lastFetched: 0 };
const ALLOWLIST_TTL = 24 * 60 * 60 * 1000;

async function fetchAllowlist() {
  const now = Date.now();
  if (ALLOWLIST_CACHE.numbers.length && (now - ALLOWLIST_CACHE.lastFetched < ALLOWLIST_TTL)) return ALLOWLIST_CACHE.numbers;
  try {
    const url = process.env.ALLOWLIST_DOC_URL || '';
    if (!url) return [];
    const exportUrl = url.replace('/edit?', '/export?format=txt&');
    const res = await axios.get(exportUrl, { timeout: 10000 });
    const text = (res.data || '').toString();
    const cleanText = text.replace(/[^+0-9]/g, '');
    const allDigits = (cleanText.match(/\d{10,15}/g) || []);
    const numbers = [...new Set(allDigits)];
    ALLOWLIST_CACHE = { numbers, lastFetched: now };
    console.log('📇 Allowlist loaded:', numbers.length);
    console.log('📇 Numbers:', numbers);
    return numbers;
  } catch (err) {
    console.log('Allowlist fetch error:', err.message);
    return ALLOWLIST_CACHE.numbers;
  }
}

function isAllowedContact(phoneNumber) {
  const cleaned = String(phoneNumber).replace(/\D/g, '');
  return ALLOWLIST_CACHE.numbers.some(n => cleaned.endsWith(n) || n.endsWith(cleaned));
}


// ALLOWLIST auto-talk: automatically reply when allowed contacts are mentioned
async function checkAllowlistAutoTalk(sock, from, text, isGroup, senderNumber, senderName) {
  if (!isGroup) return false;
  const allowed = ALLOWLIST_CACHE.numbers;
  if (!allowed.length) return false;

  // Detect @mentions of phone numbers in the message
  const mentions = text.match(/@\d{10,15}/g);
  if (!mentions) return false;

  for (const mention of mentions) {
    const num = mention.replace('@', '');
    if (isAllowedContact(num)) {
      // Generate a friendly acknowledgment
      const prompt = "You are Corpus. The user " + senderName + " mentioned " + mention + ", who is on your trusted allowlist. React naturally, perhaps saying hello to " + mention + " or acknowledging them. Keep it brief.";
      try {
        const reply = await askAI(prompt, from, senderName, true, null);
        if (reply) {
          botReplyCache.add(reply);
          setTimeout(() => botReplyCache.delete(reply), 120000);
          await sendSmartReply(sock, from, reply, false, false);
          addHistory(from, "Corpus", reply);
          console.log("ALLOWLIST AUTO-REPLY triggered for", mention);
          return true;
        }
      } catch (e) {
        console.log("Allowlist auto-reply error:", e.message);
      }
    }
  }
  return false;
}

function loadDB() {
  if (!fs.existsSync(DB_FILE)) {
    return {
      chats: {}, globalRules: [], profiles: {}, facts: [], summaries: [],
      preferences: {}, tempMemory: [], peopleMemory: {}, relationshipMemory: {},
      emotionalContext: {}, reminders: [], ignoredUsers: [], autoReact: true,
      mutedChats: [], nightMode: false,
      botEmotions: { mood: 'neutral', intensity: 0.5 },
      globalHistory: [],
      globalFacts: [],
      groupSettings: {
        welcomeEnabled: true,
        welcomeMessage: "Welcome {name}! What's up?",
        antiSpamEnabled: true,
        maxMessagesPerMinute: 10,
        bannedWords: [],
        autoKickOnBan: false
      }
    };
  }

try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    db.chats ||= {};
    db.globalRules ||= [];
    db.profiles ||= {};
    db.facts ||= [];
    db.summaries ||= [];
    db.preferences ||= {};
    db.tempMemory ||= [];
    db.peopleMemory ||= {};
    db.relationshipMemory ||= [];
    db.emotionalContext ||= {};
    db.reminders ||= [];
    db.ignoredUsers ||= [];
    db.autoReact = db.autoReact !== undefined ? db.autoReact : true;
    db.mutedChats ||= [];
    db.nightMode = db.nightMode !== undefined ? db.nightMode : false;
    db.groupSettings ||= {
      welcomeEnabled: true,
      welcomeMessage: "Welcome {name}! What's up?",
      antiSpamEnabled: true,
      maxMessagesPerMinute: 10,
      bannedWords: [],
      autoKickOnBan: false
    };
    return db;
  } catch {
    return {
      chats: {}, globalRules: [], profiles: {}, facts: [], summaries: [],
      preferences: {}, tempMemory: [], peopleMemory: {}, relationshipMemory: {},
      emotionalContext: {}, reminders: [], ignoredUsers: [], autoReact: true,
      mutedChats: [], nightMode: false,
      groupSettings: {
        welcomeEnabled: true,
        welcomeMessage: "Welcome {name}! What's up?",
        antiSpamEnabled: true,
        maxMessagesPerMinute: 10,
        bannedWords: [],
        autoKickOnBan: false
      }
    };
  }
}

let db = loadDB();
// Initialize bot emotions from DB
botEmotions = db.botEmotions || botEmotions;
function saveDB() { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }

function unwrapMessage(message) {
  return (
    message?.ephemeralMessage?.message ||
    message?.viewOnceMessage?.message ||
    message?.viewOnceMessageV2?.message ||
    message?.documentWithCaptionMessage?.message ||
    message
  );
}

function getTextFromMessage(body) {
  const main =
    body?.conversation ||
    body?.extendedTextMessage?.text ||
    body?.imageMessage?.caption ||
    body?.videoMessage?.caption ||
    "";

  const quoted = body?.extendedTextMessage?.contextInfo?.quotedMessage;
  const quotedBody = quoted ? unwrapMessage(quoted) : null;
  const quotedText =
    quotedBody?.conversation ||
    quotedBody?.extendedTextMessage?.text ||
    quotedBody?.imageMessage?.caption ||
    quotedBody?.videoMessage?.caption ||
    "";

  if (quotedText) return `Quoted message: ${quotedText}\nReply: ${main}`;
  return main;
}

function getMemory(jid) {
  if (!db.chats[jid]) {
    db.chats[jid] = {
      manual: false, groupActive: false, notes: [], rules: [], history: [],
      facts: [], preferences: {}, tempMemory: [], peopleMemory: {},
      relationshipScore: 0, mood: "neutral", emotionalContext: {},
      settings: { autoReply: true, personality: "default", reactions: true }
    };
  } else {
    const mem = db.chats[jid];
    if (!Array.isArray(mem.facts)) mem.facts = [];
    if (!Array.isArray(mem.tempMemory)) mem.tempMemory = [];
    if (typeof mem.relationshipScore !== 'number') mem.relationshipScore = 0;
    if (typeof mem.mood !== 'string') mem.mood = "neutral";
    if (!mem.preferences || typeof mem.preferences !== 'object') mem.preferences = {};
    if (!mem.peopleMemory || typeof mem.peopleMemory !== 'object') mem.peopleMemory = {};
    if (!mem.emotionalContext || typeof mem.emotionalContext !== 'object') mem.emotionalContext = {};
    if (!mem.settings || typeof mem.settings !== 'object') mem.settings = { autoReply: true, personality: "default", reactions: true };
  }
  // SHARED MEMORY: alias history/facts to global arrays (keep flags per-chat)
  if (!db.globalHistory) db.globalHistory = [];
  if (!db.globalFacts) db.globalFacts = [];
  const mem = db.chats[jid];
  mem.history = db.globalHistory;
  mem.facts = db.globalFacts;
  return mem;
}

function addHistory(jid, role, text) {
  const mem = getMemory(jid);
  mem.history.push({ role, text, time: Date.now() });
  mem.history = mem.history.slice(-200);
  saveDB();
}

function isDobLike(text = "") {
  return /(\bdob\b|date of birth|birthday|birth date|\b\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}\b)/i.test(text);
}

async function updateProfile(sock, jid, fallbackName) {
  if (!jid || jid.endsWith("@g.us")) return;
  if (!db.profiles[jid]) db.profiles[jid] = {};
  const profile = db.profiles[jid];
  if (fallbackName) profile.name = fallbackName;

  try {
    const status = await sock.fetchStatus(jid);
    if (status?.status && !isDobLike(status.status)) profile.about = status.status;
  } catch {}

try {
    const pp = await sock.profilePictureUrl(jid, "image");
    if (pp) profile.photo = pp;
  } catch {}

saveDB();
}

function shouldCallCorpus(text = "") {
  const clean = text.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  return (
    clean.includes("corpus") || clean.includes("korpas") || clean.includes("corpas") ||
    clean.includes(" ai ") || clean.startsWith("ai ") ||
    clean.includes(" bot ") || clean.startsWith("bot ") ||
    clean.includes("assistant") || clean.includes("come in") ||
    clean.includes("reply this") || clean.includes("answer this")
  );
}

function removeCallPhrase(text = "") {
  return text
    .replace(/hey\s+corpus/ig, "")
    .replace(/corpus\s+come\s*in/ig, "")
    .replace(/corpus/ig, "")
    .replace(/^ai\s+/ig, "")
    .replace(/^bot\s+/ig, "")
    .trim();
}

function detectTone(text) {
  const lower = text.toLowerCase();
  if (lower.includes("joke") || lower.includes("lol") || lower.includes("lmao") || lower.includes("haha")) return "playful";
  if (lower.includes("sad") || lower.includes("depressed") || lower.includes("cry") || lower.includes("upset")) return "sad";
  if (lower.includes("angry") || lower.includes("mad") || lower.includes("fuck") || lower.includes("shit")) return "angry";
  if (lower.includes("serious") || lower.includes("important") || lower.includes("need help")) return "serious";
  return "neutral";
}

function buildPersonalityContext(jid, senderName) {
  const mem = getMemory(jid);
  const externalDocs = externalDocsCache;
  let context = "";
  if (externalDocs.speakingStyle) context += `Speaking style: ${externalDocs.speakingStyle}\n`;
  if (externalDocs.people && mem.peopleMemory[senderName]) {
    const personInfo = mem.peopleMemory[senderName];
    context += `Relationship with ${senderName}: ${personInfo.relationship || "acquaintance"}\n`;
    if (personInfo.notable) context += `Known facts: ${personInfo.notable.join(", ")}\n`;
  }
  if (mem.mood && mem.mood !== "neutral") context += `Current mood: ${mem.mood}\n`;
  if (externalDocs.currentContext) context += `Current context: ${externalDocs.currentContext}\n`;
  return context.trim();
}

function buildRelationshipContext(jid, senderName) {
  const mem = getMemory(jid);
  const relationship = db.relationshipMemory?.[senderName] || {};
  let context = "";
  if (relationship.type) context += `Relationship type: ${relationship.type}\n`;
  if (relationship.closeness) context += `Closeness: ${relationship.closeness}/10\n`;
  if (relationship.vibe) context += `Vibe: ${relationship.vibe}\n`;
  if (mem.relationshipScore) context += `Relationship score: ${mem.relationshipScore}\n`;
  return context.trim();
}

function buildMoodContext(text) {
  const userTone = detectTone(text);
  return `Detected user tone: ${userTone}\nBot mood: ${botEmotions.mood}`;
}

function updateBotEmotions(userText, botReply) {
  // Combine user and bot text for sentiment
  const lower = (userText + " " + botReply).toLowerCase();
  let shift = 0;

  // Positive sentiment
  if (/love|nice|great|awesome|good|happy|thank|thanks|cool|fun|amazing|fantastic|sweet|wonderful/.test(lower)) shift += 0.1;
  // Negative sentiment
  if (/sad|bad|hate|angry|upset|annoyed|fuck|shit|damn|worst|terrible|disappointed/.test(lower)) shift -= 0.1;
  // Curiosity
  if (/\bwhat\b|\bhow\b|\bwhy\b|\bwhen\b|\bwhere\b|\bwho\b/.test(lower)) shift += 0.05;
  // Excitement
  if (/wow|nice|sweet|awesome|amazing|fantastic|great|insane/.test(lower)) shift += 0.1;

  // Update intensity smoothly
  botEmotions.intensity = Math.max(0.2, Math.min(1, botEmotions.intensity + (shift > 0 ? 0.05 : -0.05)));

  // Update mood
  if (shift > 0.1) botEmotions.mood = 'happy';
  else if (shift < -0.1) botEmotions.mood = 'annoyed';
  else if (/\bwhat\b|\bhow\b|\bwhy\b/.test(lower)) botEmotions.mood = 'curious';
  else if (/sad|bad|hate/.test(lower)) botEmotions.mood = 'sad';
  else botEmotions.mood = 'neutral';

  botEmotions.lastUpdate = Date.now();
  // Persist
  db.botEmotions = botEmotions;
  saveDB();
}

// Intrusive Thoughts — bot may spontaneously interject
async function maybeIntrusiveThought(sock, from, text, isGroup, senderName, msg) {
  const now = Date.now();
  // Cooldown: 2 minutes per chat
  if (intrusiveCooldown[from] && now - intrusiveCooldown[from] < 2 * 60 * 1000) return false;

  // Base chance 3%, mood-modified
  let chance = 0.03;
  if (botEmotions.mood === 'bored') chance = 0.08;
  if (botEmotions.mood === 'curious') chance = 0.06;
  if (Math.random() > chance) return false;

  try {
    const prompt = "You are having an intrusive thought and want to say something to " + senderName + ". Keep it very short (1 sentence), casual, maybe random or philosophical. Bot current mood: " + botEmotions.mood + ".";
    const thought = await askAI(prompt, from, senderName, isGroup, null);
    if (!thought) return false;

    const sent = await sendSmartReply(sock, from, thought, false, false);
    if (sent) {
      intrusiveCooldown[from] = now;
      updateBotEmotions(text, thought);
      console.log("🔮 INTRUSIVE THOUGHT sent to", from);
      return true;
    }
  } catch (e) {
    console.log("Intrusive error:", e.message);
  }
  return false;
}

function compressOldMemory(jid) {
  const mem = getMemory(jid);
  const now = Date.now();
  const oneWeekAgo = now - (7 * 24 * 60 * 60 * 1000);
  const oldHistory = mem.history.filter(h => h.time < oneWeekAgo);

  if (oldHistory.length > 10) {
    if (!db.summaries.find(s => s.jid === jid)) {
      db.summaries.push({ jid, summary: `Compressed ${oldHistory.length} messages`, createdAt: now });
    }
    mem.history = mem.history.filter(h => h.time >= oneWeekAgo);
    saveDB();
  }
}

function cleanExpiredTempMemory() {
  const now = Date.now();
  let changed = false;
  for (const jid in db.chats) {
    const chat = db.chats[jid];
    if (Array.isArray(chat.tempMemory)) {
      const before = chat.tempMemory.length;
      chat.tempMemory = chat.tempMemory.filter(tm => !tm.expiresAt || tm.expiresAt > now);
      if (chat.tempMemory.length !== before) changed = true;
    }
  }
  if (changed) saveDB();
}

function addTemporaryFact(jid, fact, expiresInMs = 3600000) {
  const mem = getMemory(jid);
  mem.tempMemory.push({ fact, addedAt: Date.now(), expiresAt: Date.now() + expiresInMs });
  mem.tempMemory = mem.tempMemory.slice(-20);
  saveDB();
}

// Feature 1: Auto Fact Learning
function extractFactsFromMessage(text, senderName) {
  const facts = [];
  const myIsPattern = /my\s+(\w+)\s+is\s+([^.!?]+)/gi;
  let match;
  while ((match = myIsPattern.exec(text)) !== null) {
    const topic = match[1].trim();
    const value = match[2].trim();
    if (topic && value && value.length < 100) facts.push(`${senderName}'s ${topic} is ${value}`);
  }
  const iAmPattern = /(?:i\s+am|i'm)\s+([^.!?]+)/gi;
  while ((match = iAmPattern.exec(text)) !== null) {
    const value = match[1].trim();
    if (value && value.length < 50 && !value.toLowerCase().includes("corpus")) facts.push(`${senderName} is ${value}`);
  }
  const iHavePattern = /i\s+have\s+([^.!?]+)/gi;
  while ((match = iHavePattern.exec(text)) !== null) {
    const value = match[1].trim();
    if (value && value.length < 50) facts.push(`${senderName} has ${value}`);
  }
  const iLikePattern = /(?:i\s+(?:like|love|enjoy|prefer))\s+([^.!?]+)/gi;
  while ((match = iLikePattern.exec(text)) !== null) {
    const value = match[1].trim();
    if (value && value.length < 50) facts.push(`${senderName} likes ${value}`);
  }
  return facts;
}

async function learnFromMessage(sock, jid, text, senderName, msgId) {
  const facts = extractFactsFromMessage(text, senderName);
  if (facts.length > 0) {
    const mem = getMemory(jid);
    let learned = 0;
    for (const fact of facts) {
      const exists = mem.facts.some(f => f.fact.toLowerCase() === fact.toLowerCase());
      if (!exists) {
        mem.facts.push({ fact, addedBy: senderName, time: Date.now(), autoLearned: true });
        learned++;
      }
    }
    if (learned > 0) {
      mem.facts = mem.facts.slice(-50);
      saveDB();
      const emojis = ["✅", "📝", "👍"];
      const emoji = emojis[Math.floor(Math.random() * emojis.length)];
      try {
        await sock.sendMessage(jid, {
          react: { text: emoji, key: { id: msgId, remoteJid: jid, fromMe: false } }
        }).catch(() => {});
      } catch {}
    }
  }
}

// Feature 6: Quick Facts (Time/Date) — only direct questions
function getQuickFact(query) {
  const lower = query.toLowerCase();
  // Only respond to explicit time/date questions
  if (lower.match(/(^|\s)(what|tell me).*(time|date|day)/i) ||
      lower.match(/^(current|today'?s|today)\s+(time|date|day)/i) ||
      lower.match(/^time\??$/i) || lower.match(/^date\??$/i) || lower.match(/^day\??$/i)) {
    if (lower.includes("time") || lower.includes("what time")) {
      const now = new Date();
      return `Current time: ${now.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`;
    }
    if (lower.includes("date") || lower.includes("today") || lower.includes("day")) {
      const now = new Date();
      return `Today is ${now.toLocaleDateString('en-IN', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}`;
    }
  }
  if (lower.includes("weather")) {
    return "I don't have weather API access yet. Add a weather API key to enable this.";
  }
  if (lower.includes("bitcoin") || lower.includes("btc") || lower.includes("crypto price")) {
    return "Crypto prices change fast. Check CoinGecko or your exchange app for current rates.";
  }
  return null;
}

// Feature 2: Smart Message Reactions (selective, only when deserved)
async function maybeReact(sock, msg, text, isOwner) {
  const mem = getMemory(msg.key.remoteJid);
  if (!mem.settings.reactions && !isOwner) return;
  if (!db.autoReact && !isOwner) return;

  const lower = text.toLowerCase();
  let emoji = null;

  // Reactions only for deserved messages (not every message)
  if (lower.includes("lol") || lower.includes("lmao") || lower.includes("haha") || lower.includes("funny")) {
    emoji = "😂";
  } else if (lower.includes("thank") && (lower.includes("you") || lower.includes("u"))) {
    emoji = "🙏";
  } else if (lower.includes("congrats") || lower.includes("congratulations") || lower.includes("nice one")) {
    emoji = "🎉";
  } else if (lower.includes("love") || lower.includes("miss")) {
    emoji = "❤️";
  } else if (lower.includes("sad") || lower.includes("sorry") || lower.includes("unlucky")) {
    emoji = "😔";
  }

if (emoji) {
    try {
      await sock.sendMessage(msg.key.remoteJid, {
        react: { text: emoji, key: msg.key }
      });
    } catch {}
  }
}

// Feature 4: Human-like delays (typing indicator provides natural delay)


// Feature 5: Reminders
function checkReminders(sock) {
  const now = Date.now();
  const due = db.reminders.filter(r => r.dueAt <= now && !r.sent);
  for (const reminder of due) {
    sock.sendMessage(reminder.jid, { text: `⏰ Reminder: ${reminder.text}` }).catch(() => {});
    reminder.sent = true;
  }
  if (due.length > 0) saveDB();
}

// Feature 8: Group Moderation
function checkAntiSpam(sock, jid, senderJid) {
  if (!db.groupSettings.antiSpamEnabled) return false;
  const now = Date.now();
  const key = `${jid}:${senderJid}`;
  const timestamps = msgTimestamps.get(key) || [];
  const recent = timestamps.filter(t => now - t < 60000);
  if (recent.length >= db.groupSettings.maxMessagesPerMinute) {
    console.log(`🚫 Anti-spam: ${senderJid} in ${jid}`);
    return true;
  }
  recent.push(now);
  msgTimestamps.set(key, recent);
  return false;
}

// Feature 6: Sleep schedule
function shouldSleep() {
  if (db.nightMode === false) return false;
  const now = new Date();
  const hour = now.getHours();
  return hour >= 0 && hour < 6;
}

function checkBannedWords(text) {
  if (!db.groupSettings.bannedWords || db.groupSettings.bannedWords.length === 0) return null;
  const lower = text.toLowerCase();
  for (const word of db.groupSettings.bannedWords) {
    if (lower.includes(word.toLowerCase())) {
      return word;
    }
  }
  return null;
}

async function handleGroupCommand(sock, from, text, isOwner) {
  const lower = text.toLowerCase();
  if (!isOwner) return false;

  if (lower.startsWith("/welcome ")) {
    const enabled = lower.includes("on") || lower.includes("enable");
    db.groupSettings.welcomeEnabled = enabled;
    saveDB();
    await sock.sendMessage(from, { text: `✅ Welcome: ${enabled ? 'ON' : 'OFF'}` });
    return true;
  }

if (lower.startsWith("/welcome msg ")) {
    const msg = text.substring(12).trim();
    db.groupSettings.welcomeMessage = msg;
    saveDB();
    await sock.sendMessage(from, { text: `✅ Welcome msg set` });
    return true;
  }

if (lower.startsWith("/antispam ")) {
    const enabled = lower.includes("on") || lower.includes("enable");
    db.groupSettings.antiSpamEnabled = enabled;
    saveDB();
    await sock.sendMessage(from, { text: `✅ Anti-spam: ${enabled ? 'ON' : 'OFF'}` });
    return true;
  }

if (lower.startsWith("/maxmsgs ")) {
    const match = text.match(/\/maxmsgs\s+(\d+)/);
    if (match) {
      db.groupSettings.maxMessagesPerMinute = parseInt(match[1]);
      saveDB();
      await sock.sendMessage(from, { text: `✅ Max: ${match[1]} msgs/min` });
    }
    return true;
  }

if (lower.startsWith("/banword ")) {
    const word = text.substring(9).trim();
    if (word && !db.groupSettings.bannedWords.includes(word)) {
      db.groupSettings.bannedWords.push(word);
      saveDB();
      await sock.sendMessage(from, { text: `✅ Banned: ${word}` });
    }
    return true;
  }

if (lower.startsWith("/unbanword ")) {
    const word = text.substring(11).trim();
    const idx = db.groupSettings.bannedWords.indexOf(word);
    if (idx > -1) {
      db.groupSettings.bannedWords.splice(idx, 1);
      saveDB();
      await sock.sendMessage(from, { text: `✅ Unbanned: ${word}` });
    }
    return true;
  }

if (lower.includes("group settings")) {
    const settings = `📊 Group Settings:
• Welcome: ${db.groupSettings.welcomeEnabled ? 'ON' : 'OFF'}
• Anti-spam: ${db.groupSettings.antiSpamEnabled ? 'ON' : 'OFF'}
• Max msgs/min: ${db.groupSettings.maxMessagesPerMinute}
• Banned: ${db.groupSettings.bannedWords.join(", ") || "none"}`;
    await sock.sendMessage(from, { text: settings });
    return true;
  }

return false;
}

// Feature 9: Voice Media Understanding
async function analyzeVoiceMedia(sock, msg) {
  try {
    const buffer = await downloadMediaMessage(msg, "buffer", {}, { logger: P({ level: "silent" }) });
    const transcript = await transcribeAudio(buffer);
    return transcript;
  } catch (err) {
    console.log("Voice analysis error:", err.message);
    return null;
  }
}

// Feature 10: Media Description placeholder

async function describeImageMoondream(imageBuffer, mimeType = 'image/jpeg') {
  if (!imageBuffer) return null;
  try {
    const apiKey = process.env.MOONDREAM_API_KEY || '';
    if (!apiKey) {
      console.log('Moondream: no API key');
      return null;
    }
    const base64 = imageBuffer.toString('base64');
    // Build data URL with proper mime
    const mime = mimeType.includes('png') ? 'image/png' : (mimeType.includes('webp') ? 'image/webp' : 'image/jpeg');
    const dataUrl = `data:${mime};base64,${base64}`;

    const response = await axios.post('https://api.moondream.ai/v1/caption', {
      image: dataUrl,
    }, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      timeout: 30000
    });

    if (response.data && response.data.caption) {
      return response.data.caption;
    }
    console.log('Moondream: no caption in response', response.data);
    return null;
  } catch (err) {
    console.log('Moondream API error:', err.response?.status, err.message);
    return null;
  }
}
async function analyzeImageMedia(sock, msg) {
  const imageMsg = msg.message?.imageMessage;
  if (!imageMsg) return null;

  try {
    const imageBuffer = await downloadMediaMessage(msg, imageMsg, '');
    const mimeType = imageMsg.mimetype || 'image/jpeg';
    console.log("📷 Image downloaded, size:", imageBuffer.length, "mime:", mimeType);

    const caption = await describeImageMoondream(imageBuffer, mimeType);
    console.log("🌙 Moondream caption:", caption);
    return caption || null;
  } catch (err) {
    console.log("IMAGE ERROR:", err.message);
    return null;
  }
}

function shouldTriggerWebSearch(text) {
  const lower = text.toLowerCase();

  // Broad pattern-based triggers (question words, search phrases)
  const patternTriggers = [
    /^(who|what|when|where|why|how)\b/,
    /\bwho(is|are|was|were|will)\b/,
    /\bwhat(is|are|was|were|will|'s|s)\b/,
    /\bwhen(is|are|was|were|will)\b/,
    /\bwhere(is|are|was|were|will|can)\b/,
    /\bwhy(is|are|was|were|does|did|will)\b/,
    /\bhow(is|are|was|were|do|does|did|will|to|many|much|long)\b/,
    /\b(tell me about|explain|describe|show me|find|look for|search for)\b/,
    /\b(i want to know|i need to know|can you tell me|do you know)\b/,
    /\b(meaning of|definition of|example of|difference between)\b/,
    /\b(compare|vs|versus)\b/,
    /\b(latest|recent|new|current|breaking|today'?s|this week|this month|update on|news about)\b/,
    /\b(weather|temperature|forecast|humidity|stocks?|prices?|crypto|bitcoin|score|result|match|game|event)\b/,
    /\bwhat's\b/,
    /\bwho's\b/,
    /\bwhere's\b/,
    /\bwhen's\b/,
    /\bwhy's\b/,
    /\bhow's\b/
  ];

  if (patternTriggers.some(p => p.test(lower))) return true;

  // Keyword fallback
  const keywords = ["search", "google", "web", "find", "look up", "info about",
                    "temp", "degree", "check", "status", "latest news", "current events"];
  return keywords.some(k => lower.includes(k));
}

async function transcribeAudio(buffer) {
  try {
    const file = path.join(VOICE_DIR, "voice.ogg");
    const wavFile = path.join(VOICE_DIR, "voice.wav");
    fs.writeFileSync(file, buffer);
    execSync(`ffmpeg -y -i "${file}" -ar 16000 -ac 1 -c:a pcm_s16le "${wavFile}"`, { stdio: "ignore" });
    const result = execSync(`bash ~/wa-ai-bot/transcribe.sh "${wavFile}"`).toString().trim();
    return result || null;
  } catch (err) {
    console.log("Whisper.cpp error:", err.message);
    return null;
  }
}

async function askAI(message, jid, senderLabel, isGroup, webSearchResults = null) {
  const externalDocs = await loadExternalDocs();
  const mem = getMemory(jid);
  const history = mem.history.slice(-8).map(x => `${x.role}: ${x.text}`).join("\n") || "No history yet.";
  const personalityCtx = buildPersonalityContext(jid, senderLabel);
  const relationshipCtx = buildRelationshipContext(jid, senderLabel);
  const moodCtx = buildMoodContext(message);
  const factList = mem.facts && mem.facts.length ? mem.facts.map(f => f.fact).join(", ") : "No specific facts stored";
  const tempList = mem.tempMemory && mem.tempMemory.length ? mem.tempMemory.map(t => t.fact).join(", ") : "";
  const personalityMode = mem.settings?.personality || "default";

  const systemPrompt = `
LANGUAGE RULE: ALWAYS respond in English unless the user explicitly writes in Bangla, Banglish, or Hinglish. If user writes in English, reply in English. Only switch language if user starts it first.

You are ${BOT_NAME}, a friendly, emotionally-aware WhatsApp assistant for Sudipto.
PERSONALITY MODE: ${personalityMode}

CORE PERSONALITY:
- Talk like a close friend
- Keep replies VERY short (1-2 sentences max)
- Use "bro", "sista", "sis" when appropriate
- Don't overuse emojis
- Be emotionally aware and supportive
- Learn from interactions and remember important facts

${personalityCtx ? `PERSONALITY CONTEXT:\n${personalityCtx}\n` : ""}
${relationshipCtx ? `RELATIONSHIP CONTEXT:\n${relationshipCtx}\n` : ""}
${moodCtx ? `\n${moodCtx}` : ""}

BEHAVIOR: ${externalDocs.behavior || "Be helpful, friendly, and authentic."}
SPEAKING STYLE: ${externalDocs.speakingStyle || externalDocs.words || "Natural, casual WhatsApp style. Short sentences. Contractions."}
KNOWLEDGE: ${externalDocs.knowledge || "No external knowledge."}
PEOPLE: ${externalDocs.people || "No people info."}
PREFERENCES: ${externalDocs.preferences || "No preferences."}
LORE: ${externalDocs.lore || "No lore."}
FACTS: ${externalDocs.facts || "No facts."}
RELATIONSHIPS: ${externalDocs.relationships || "No relationship notes."}
CURRENT CONTEXT: ${externalDocs.currentContext || "No current context."}

LEARNED FACTS: ${factList}
TEMP MEMORY: ${tempList}
RECENT HISTORY: ${history}`;

  try {
    const messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: `${senderLabel}: ${message}` }
    ];

    if (webSearchResults && webSearchResults.trim()) {
      messages.splice(1, 0, {
        role: "system",
        content: `🌐 Web search results:\n${webSearchResults}`
      });
    }

const aiReply = await generateResponseWithFallback(messages);
    console.log("AI REPLY:", aiReply ? aiReply.substring(0, 200) : "NULL");
    return aiReply;
  } catch (err) {
    console.log("ALL PROVIDERS FAILED:", err.message);
    return null;
  }
}

async function processOwnerCommand(sock, from, text) {
  const docCmd = parseDocCommand(text);

  if (docCmd) {
    const { category, url } = docCmd;
    const envVar = DOC_CATEGORIES[category];
    if (!envVar) {
      await sock.sendMessage(from, { text: `Unknown category: ${category}` });
      return true;
    }
    const success = updateEnvFile(envVar, url);
    if (success) {
      await loadExternalDocs();
      await sock.sendMessage(from, { text: `✅ Saved ${category} doc.\nReloaded automatically.` });
    } else {
      await sock.sendMessage(from, { text: `❌ Failed to save ${category} doc.` });
    }
    return true;
  }

// Reminder
  const reminderMatch = text.match(/remind\s+me\s+(.+?)\s+to\s+(.+)/i);
  if (reminderMatch) {
    const whenStr = reminderMatch[1].trim();
    const task = reminderMatch[2].trim();
    const now = new Date();
    let dueAt = now.getTime() + 60 * 60 * 1000;

    if (whenStr.includes("today")) dueAt = now.setHours(23, 59, 59, 0);
    else if (whenStr.includes("tomorrow")) {
      dueAt = now.setDate(now.getDate() + 1);
      dueAt = new Date(dueAt).setHours(9, 0, 0, 0);
    } else if (whenStr.match(/\d+\s*hour/)) {
      const hours = parseInt(whenStr.match(/\d+/)[0]);
      dueAt = now.getTime() + hours * 60 * 60 * 1000;
    }

db.reminders.push({ jid: from, text: task, dueAt, sent: false });
    saveDB();
    await sock.sendMessage(from, { text: `⏰ Reminder set: "${task}"` });
    return true;
  }

// Toggle reactions
  if (text.toLowerCase().includes("disable reactions")) {
    db.autoReact = false; saveDB();
    await sock.sendMessage(from, { text: "✅ Reactions disabled" });
    return true;
  }
  if (text.toLowerCase().includes("enable reactions")) {
    db.autoReact = true; saveDB();
    await sock.sendMessage(from, { text: "✅ Reactions enabled" });
    return true;
  }

// Personality switch
  if (text.toLowerCase().startsWith("personality ")) {
    const mode = text.substring(11).trim().toLowerCase();
    const validModes = ["default", "playful", "serious", "bro", "sista"];
    if (validModes.includes(mode)) {
      getMemory(from).settings.personality = mode;
      saveDB();
      await sock.sendMessage(from, { text: `✅ Personality: ${mode}` });
    } else {
      await sock.sendMessage(from, { text: `Modes: ${validModes.join(", ")}` });
    }
    return true;
  }

// Night mode
  if (text.toLowerCase().includes("night mode on")) {
    db.nightMode = true; saveDB();
    await sock.sendMessage(from, { text: "🌙 Night mode ON (12AM-6AM)" });
    return true;
  }
  if (text.toLowerCase().includes("night mode off")) {
    db.nightMode = false; saveDB();
    await sock.sendMessage(from, { text: "☀️ Night mode OFF" });
    return true;
  }

// Summary
  if (text.toLowerCase().includes("summary")) {
    const mem = getMemory(from);
    const recent = mem.history.slice(-20);
    if (recent.length > 0) {
      const users = [...new Set(recent.map(h => h.role))];
      await sock.sendMessage(from, {
        text: `📊 Chat: ${recent.length} msgs, ${users.length} users\nRecent facts: ${mem.facts.slice(-3).map(f => f.fact).join("; ") || "None"}`
      });
    } else {
      await sock.sendMessage(from, { text: "No history." });
    }
    return true;
  }

// Export
  if (text.toLowerCase().includes("export chat")) {
    const mem = getMemory(from);
    const exportData = { chat: from, exportedAt: new Date().toISOString(), facts: mem.facts, history: mem.history.slice(-50) };
    const exportFile = path.join(DATA_DIR, `export-${Date.now()}.json`);
    fs.writeFileSync(exportFile, JSON.stringify(exportData, null, 2));
    await sock.sendMessage(from, { text: `✅ Exported ${exportData.history.length} msgs, ${exportData.facts.length} facts` });
    return true;
  }

// Ignore user
  if (text.toLowerCase().startsWith("ignore ")) {
    const userToIgnore = text.substring(7).trim();
    if (!db.ignoredUsers.includes(userToIgnore)) {
      db.ignoredUsers.push(userToIgnore);
      saveDB();
      await sock.sendMessage(from, { text: `✅ Ignoring: ${userToIgnore}` });
    }
    return true;
  }

// Group moderation commands
  if (from.endsWith("@g.us")) {
    if (await handleGroupCommand(sock, from, text, true)) return true;
  }

return false;
}

async function processMemoryCommand(sock, from, text, senderName) {
  const mem = getMemory(from);
  const lower = text.toLowerCase();

  if (lower.startsWith("remember that ")) {
    const fact = text.substring("remember that ".length).trim();
    mem.facts.push({ fact, addedBy: senderName, time: Date.now() });
    mem.facts = mem.facts.slice(-50);
    saveDB();
    await sock.sendMessage(from, { text: `✅ Remembered: "${fact}"` });
    return true;
  }

if (lower.startsWith("forget that ")) {
    const fact = text.substring("forget that ".length).trim();
    const before = mem.facts.length;
    mem.facts = mem.facts.filter(f => !f.fact.toLowerCase().includes(fact.toLowerCase()));
    if (mem.facts.length < before) {
      saveDB();
      await sock.sendMessage(from, { text: `✅ Forgotten.` });
    } else {
      await sock.sendMessage(from, { text: `🤷 Not found.` });
    }
    return true;
  }

if (lower.includes("what do you remember about") || lower.includes("what do you know about")) {
    const about = text.replace(/what do you (remember|know) about/gi, "").trim();
    let results = [];
    if (about.toLowerCase() === "me" || about === senderName) {
      results = mem.facts;
    } else {
      results = mem.facts.filter(f => f.fact.toLowerCase().includes(about.toLowerCase()));
    }
    if (results.length > 0) {
      const factsList = results.slice(-10).map(f => `• ${f.fact}`).join("\n");
      await sock.sendMessage(from, { text: `📝 Memory:\n\n${factsList}` });
    } else {
      await sock.sendMessage(from, { text: `🤷 Nothing about that.` });
    }
    return true;
  }

if (lower.startsWith("remember this for today ")) {
    const fact = text.substring("remember this for today ".length).trim();
    addTemporaryFact(from, fact, 24 * 60 * 60 * 1000);
    await sock.sendMessage(from, { text: `✅ Remembered for today.` });
    return true;
  }

if (lower.startsWith("remember this for ")) {
    const match = text.match(/remember this for (\d+) (hour|minute|day)/i);
    if (match) {
      const amount = parseInt(match[1]);
      const unit = match[2].toLowerCase();
      let ms = 0;
      if (unit === "hour") ms = amount * 60 * 60 * 1000;
      else if (unit === "minute") ms = amount * 60 * 1000;
      else if (unit === "day") ms = amount * 24 * 60 * 60 * 1000;

      const fact = text.substring(match[0].length).trim();
      addTemporaryFact(from, fact, ms);
      await sock.sendMessage(from, { text: `✅ Remembered for ${amount} ${unit}(s).` });
      return true;
    }
  }

return false;
}

// Fast search using Brave Search API (FREE tier: 2000 queries/month)
async function braveSearch(query) {
  try {
    const apiKey = process.env.BRAVE_SEARCH_KEY;
    if (!apiKey) return null;
    const res = await axios.get('https://api.search.brave.com/res/v1/web/search', {
      params: { q: query, count: 3 },
      headers: { 'X-Subscription-Token': apiKey, 'Accept': 'application/json' },
      timeout: 8000
    });
    if (res.data?.web?.results?.[0]) {
      const results = res.data.web.results.slice(0, 3);
      return results.map(r => r.description || r.title).join(' ').substring(0, 500);
    }
  } catch {}
  return null;
}

// Fallback to DDG JSON API (no HTML parsing)
async function duckDuckGoSearch(query) {
  try {
    console.log("🔍 Web search:", query);
    // Try Brave Search first (faster)
    const brave = await braveSearch(query);
    if (brave) {
      console.log("🔍 Brave results:", brave.substring(0, 100));
      return brave;
    }
    // Fallback to DDG instant answer API
    const res = await axios.get('https://api.duckduckgo.com/', {
      params: { q: query, format: 'json', no_html: 1, skip_disambig: 1 },
      timeout: 8000
    });
    const data = res.data;
    const results = [];
    if (data.AbstractText) results.push(data.AbstractText);
    if (data.Answer) results.push(data.Answer);
    if (data.RelatedTopics) {
      data.RelatedTopics.slice(0, 3).forEach(t => {
        if (t.Text) results.push(t.Text);
      });
    }
    if (results.length > 0) {
      console.log("🔍 DDG results:", results[0].substring(0, 100));
      return results.join(' ').substring(0, 500);
    }
    return null;
  } catch (err) {
    console.log("🔍 Search ERROR:", err.message); reportFailure("webSearch", err.message);
    return null;
  }
}

async function startBot() {
  await fetchAllowlist();
  const maxReconnectDelay = 30000;

  const connect = async () => {
    try {
      const { state, saveCreds } = await useMultiFileAuthState("./auth");

      const sock = makeWASocket({
        auth: state,
        syncFullHistory: false,
        logger: P({ level: "silent" }),
        printQRInTerminal: true,
        markOnlineOnConnect: false,
        connectTimeoutMs: 90000,
        defaultQueryTimeoutMs: 90000,
        keepAliveIntervalMs: 15000,
        emitOwnEvents: true,
        shouldReconnect: () => true
      });

      currentSock = sock;

      sock.ev.on("creds.update", saveCreds);

      sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
        if (qr) qrcode.generate(qr, { small: true });
        if (connection === "open") {
          console.log("Corpus connected ✅");
          reconnectCount = 0;
          setInterval(() => { checkReminders(sock); cleanExpiredTempMemory(); }, 60 * 1000);
        }
        if (connection === "close") {
          const code = lastDisconnect?.error?.output?.statusCode;
          console.log("Disconnected:", code);
          if (code !== DisconnectReason.loggedOut) {
            reconnectCount++;
            const delay = Math.min(3000 * Math.pow(1.5, reconnectCount), maxReconnectDelay);
            console.log(`Reconnecting in ${delay}ms (attempt ${reconnectCount})`);
            setTimeout(startBot, delay);
           }
         }
        });

      sock.ev.on("messages.upsert", async ({ messages }) => {
    try {
      const msg = messages?.[0];
      if (!msg?.message) return;

      const body = unwrapMessage(msg.message);
      console.log("MSG TYPES:", Object.keys(body || {}));

      const msgId = msg.key.id;
      if (!msgId || processedMessages.has(msgId)) return;
      processedMessages.add(msgId);
      setTimeout(() => processedMessages.delete(msgId), 300000);

      const from = msg.key.remoteJid;
      if (from === "status@broadcast") return;

      const isGroup = from.endsWith("@g.us");
      const isFromMe = msg.key.fromMe;
      const senderJid = msg.key.participant || from;
      const senderNumber = senderJid.replace("@s.whatsapp.net", "").replace("@lid", "");
      const isOwner = isFromMe || from === OWNER_JID || (OWNER_NUMBER && senderNumber.includes(OWNER_NUMBER));
      const senderName = msg.pushName || senderNumber;

      let text = getTextFromMessage(body);

      // Voice media handling
      if (body.audioMessage || body.pttMessage) {
        console.log("🎙️ AUDIO MESSAGE DETECTED");
        try {
          const transcript = await analyzeVoiceMedia(sock, msg);
          if (transcript && transcript.trim()) {
            text = transcript.trim();
            console.log("🎙️ VOICE:", text);
          } else {
            console.log("⚠️ Empty transcript");
            return;
          }
        } catch (err) {
          console.log("Voice fail:", err.message); reportFailure("voiceAnalysis", err.message);
          return;
        }
      }

// Image media handling
      if (body.imageMessage && !text) {
        console.log("📷 Image received, analyzing...");
        try {
          const caption = await analyzeImageMedia(sock, msg);
          if (caption && caption.trim()) {
            text = caption.trim();
            console.log("📷 Image caption:", text);
          } else {
            text = "[Image - describe what's in it]";
          }
        } catch (err) {
          console.log("Image analyze error:", err.message); reportFailure("imageAnalysis", err.message);
          text = "[Image - can't analyze]";
        }
      }

      if (!text.trim()) return;

      // Prevent reply loops - skip if we just sent this exact message
      if (botReplyCache.has(text.trim())) {
        console.log("SKIP: Just sent this message");
        return;
      }

// Check ignored users
      if (db.ignoredUsers.includes(senderNumber)) return;

      // Anti-spam check
      if (isGroup && checkAntiSpam(sock, from, senderJid)) {
        try {
          await sock.sendMessage(from, {
            text: `⚠️ @${senderNumber} slow down! (${db.groupSettings.maxMessagesPerMinute} msgs/min limit)`
          });
        } catch {}
        return;
      }

// Banned word check
      if (isGroup) {
        const bannedWord = checkBannedWords(text);
        if (bannedWord) {
          try {
            await sock.sendMessage(from, {
              text: `🚫 Banned word: "${bannedWord}"`
            });
          } catch {}
          return;
        }
      }

console.log("MESSAGE:", { from, senderJid, isFromMe, name: senderName, text });

      updateProfile(sock, senderJid, msg.pushName).catch(() => {});

      const lower = text.toLowerCase().trim();
      const mem = getMemory(from);

      addHistory(from, isFromMe ? "Sudipto" : senderName, text);

      // Auto-learning
      if (!isFromMe && isOwner) {
        await learnFromMessage(sock, from, text, senderName, msgId);
      }

// Quick facts
      const quickFact = getQuickFact(lower);
      if (quickFact && (lower.includes("?") || lower.startsWith("what") || lower.startsWith("tell"))) {
        botReplyCache.add(quickFact);
        setTimeout(() => botReplyCache.delete(quickFact), 120000);
        await sock.sendMessage(from, { text: quickFact });
        return;
      }

// Handle commands
      if (isOwner) {
        

  // Message contact by name: "msg DT hello"
  const msgMatch = text.match(/^(?:msg|message|tell)\s+(\w+)\s+(.+)/i);
  if (msgMatch) {
    const contactName = msgMatch[1].toLowerCase();
    const message = msgMatch[2].trim();
    const contactMap = { 'dt': '918250813732', 'ditti': '918250813732', 'bipro': '919478693373', 'dipak': '919478693373', 'tamali': '919478693373' };
    const number = contactMap[contactName];
    if (number) {
      const jid = number + '@s.whatsapp.net';
      await sock.sendMessage(jid, { text: message });
      await sock.sendMessage(from, { text: 'Sent to ' + contactName + ': "' + message + '"' });
      return true;
    } else {
      await sock.sendMessage(from, { text: 'Contact not found: ' + contactName });
      return true;
    }
  }

  const handled = await processOwnerCommand(sock, from, text);
        if (handled) return;
        const memoryHandled = await processMemoryCommand(sock, from, text, senderName);
        if (memoryHandled) return;
        if (isGroup && (await handleGroupCommand(sock, from, text, true))) return;
      }

// Owner controls
      if (isOwner) {
        if (lower === "stop bot" || lower === "sleep") {
          botPaused = true;
          await sock.sendMessage(from, { text: "Corpus sleeping 😴" }).catch(() => {});
          return;
        }
        if (lower === "start bot" || lower === "wake up") {
          botPaused = false;
          await sock.sendMessage(from, { text: "Corpus awake 😎" }).catch(() => {});
          return;
        }
        if (lower.includes("lemme handle") || lower.includes("let me handle")) {
          mem.manual = true; saveDB();
          await sock.sendMessage(from, { text: "Manual mode ON 🫡" }).catch(() => {});
          return;
        }
        if (lower.includes("ai handle") || lower.includes("corpus handle")) {
          mem.manual = false; saveDB();
          await sock.sendMessage(from, { text: "Corpus active 🤖" }).catch(() => {});
          return;
        }
      }


      // SELF-REPLY: if user follows up with "explain/elaborate/more", bot quotes its last reply
      if (!isFromMe) {
        const lastReplies = botReplyHistory[from];
        if (lastReplies && lastReplies.length) {
          const doSelf = await shouldSelfReply(msg, lastReplies, text);
          if (doSelf) {
            const quote = '> ' + lastReplies[lastReplies.length - 1].substring(0, 120) + '\n';
            const followUp = await askAI(`${quote}User: ${text}`, from, senderName, isGroup, webSearch);
            if (followUp) {
              botReplyCache.add(followUp);
              setTimeout(() => botReplyCache.delete(followUp), 120000);
              await sendSmartReply(sock, from, followUp, isOwner, text.includes("?"));
              addHistory(from, "Corpus", followUp);
              if (!botReplyHistory[from]) botReplyHistory[from] = [];
              botReplyHistory[from].push(followUp);
              if (botReplyHistory[from].length > 5) botReplyHistory[from].shift();
            // Update bot emotions based on this interaction
            updateBotEmotions(text, cleanReply);
            // Update bot emotions based on this interaction
            updateBotEmotions(text, followUp);
              console.log("SELF-REPLY sent (quoted prior bot msg)");
              return;
            }
          }
        }
      }

if (botPaused || mem.manual) return;

      if (db.mutedChats.includes(from)) return;

      if (isGroup && shouldCallCorpus(text)) {
        mem.groupActive = true;
        activeGroups.set(from, Date.now() + 5 * 60 * 1000);
        saveDB();
      }

const groupActive = isGroup && (mem.groupActive || (activeGroups.has(from) && activeGroups.get(from) > Date.now()));

      if (isGroup && !shouldCallCorpus(text) && !groupActive) {
        const allowlistHandled = await checkAllowlistAutoTalk(sock, from, text, isGroup, senderNumber, senderName);
        if (allowlistHandled) return;
        return;
      }

      console.log("ALLOWING REPLY:", from);

      // COMMAND DETECTION - execute commands without AI
      // Msg contact: "msg DT hello" or "message DT hello" or "tell DT hello"
      // === COMMAND DETECTION ===
      const cmdMatch = text.match(/^(?:send\s+)?(?:msg|message|tell)\s+(?:to\s+)?(\w+)\s*(?::\s*)?(.+)/i);
      if (cmdMatch && isOwner) {
        const contactName = cmdMatch[1].toLowerCase();
        const message = cmdMatch[2].trim();
        const contactMap = { 'dt': '918250813732', 'ditti': '918250813732', 'bipro': '919478693373', 'dipak': '919478693373', 'tamali': '919478693373' };
        const number = contactMap[contactName];
        if (number) {
          const jid = number + '@s.whatsapp.net';
          await sock.sendMessage(jid, { text: message }).catch(e => { console.log("Send error:", e.message); reportFailure("sendMessage", e.message); });
          await sock.sendMessage(from, { text: '✅ Sent to ' + contactName + ': "' + message + '"' });
          return;
        } else {
          await sock.sendMessage(from, { text: '❌ Contact not found: ' + contactName });
          return;
        }
      }

      // === GROUP MANAGEMENT (Owner only) ===
      // Kick user: "kick @user" or "kick user"
      const kickMatch = text.match(/^kick(?:@(\S+)|\s+(\S+))/i);
      if (kickMatch && isOwner && isGroup) {
        const target = kickMatch[1] || kickMatch[2];
        try {
          const participants = await sock.groupMetadata(from);
          let targetJid = target.includes('@') ? target : null;
          if (!targetJid) {
            const p = participants.participants.find(x => x.id.includes(target) || x.id.replace('@s.whatsapp.net','').includes(target));
            if (p) targetJid = p.id;
          }
          if (targetJid) {
            await sock.groupParticipantsUpdate(from, [targetJid], 'remove');
            await sock.sendMessage(from, { text: `👋 Removed ${target} from group` });
          } else {
            await sock.sendMessage(from, { text: '❌ User not found in group' });
          }
        } catch (e) {
          await sock.sendMessage(from, { text: '❌ Kick failed: ' + e.message });
        }
        return;
      }

      // Ban user: "ban @user"
      const banMatch = text.match(/^ban(?:@(\S+)|\s+(\S+))/i);
      if (banMatch && isOwner && isGroup) {
        const target = banMatch[1] || banMatch[2];
        try {
          const participants = await sock.groupMetadata(from);
          let targetJid = target.includes('@') ? target : null;
          if (!targetJid) {
            const p = participants.participants.find(x => x.id.includes(target));
            if (p) targetJid = p.id;
          }
          if (targetJid) {
            await sock.groupParticipantsUpdate(from, [targetJid], 'remove');
            await sock.sendMessage(from, { text: `🔨 Banned ${target}` });
          } else {
            await sock.sendMessage(from, { text: '❌ User not found' });
          }
        } catch (e) {
          await sock.sendMessage(from, { text: '❌ Ban failed: ' + e.message });
        }
        return;
      }

      // Mute group: "mute" / "unmute"
      if (isOwner && isGroup) {
        if (lower === 'mute' || lower === 'lock') {
          await sock.groupSettingUpdate(from, 'announcement');
          await sock.sendMessage(from, { text: '🔇 Group muted (only admins can send)' });
          return;
        }
        if (lower === 'unmute' || lower === 'unlock') {
          await sock.groupSettingUpdate(from, 'not_announcement');
          await sock.sendMessage(from, { text: '🔊 Group unmuted (all can send)' });
          return;
        }
      }

      // === UTILITY COMMANDS ===

      // Reminder: "remind me in 5 min to do homework"
      const remindMatch = text.match(/^remind(?:\s*me)?\s*(?:in\s*)?(\d+\s*(?:min(?:ute)?s?|hrs?|hours?|days?|sec(?:ond)?s?))\s*(?:to\s+)?(.+)/i);
      if (remindMatch || lower.includes('remind me') || lower.includes('reminder')) {
        const rMatch = remindMatch || text.match(/remind(?:\s*me)?\s*(?:in\s*)?(\d+\s*(?:min(?:ute)?s?|hrs?|hours?|days?|sec(?:ond)?s?))\s*(?:to\s+)?(.+)/i);
        if (rMatch && isOwner) {
          const timeStr = rMatch[1];
          const reminderText = rMatch[2].trim();
          const ms = parseTimeToMs(timeStr);
          if (ms) {
            const id = Date.now().toString();
            setReminder(id, Date.now() + ms, reminderText, from, sock);
            await sock.sendMessage(from, { text: `⏰ Reminder set for ${timeStr}: "${reminderText}"` });
          } else {
            await sock.sendMessage(from, { text: '❌ Invalid time format. Example: "remind me in 5 mins to do homework"' });
          }
          return;
        }
      }

      // Weather: "weather kolkata" or "weather in kolkata"
      const weatherMatch = text.match(/^weather(?:\s+in\s+)?(.+)/i);
      if (weatherMatch) {
        const city = weatherMatch[1].trim();
        const weather = await getWeather(city);
        if (weather) {
          await sock.sendMessage(from, { text: '🌤️ ' + weather });
        } else {
          await sock.sendMessage(from, { text: '❌ Could not get weather for ' + city });
        }
        return;
      }

      // Translate: "translate to spanish hello"
      const translateMatch = text.match(/^translate\s+(?:to\s+)?(\w+)\s+(.+)/i);
      if (translateMatch) {
        const lang = translateMatch[1];
        const textToTranslate = translateMatch[2];
        const translated = await translateText(textToTranslate, lang);
        if (translated) {
          await sock.sendMessage(from, { text: `🌐 ${lang}: ${translated}` });
        } else {
          await sock.sendMessage(from, { text: '❌ Translation failed' });
        }
        return;
      }

      // QR Code: "qr hello world"
      const qrMatch = text.match(/^qr\s+(.+)/i);
      if (qrMatch) {
        const qrText = qrMatch[1];
        const qrData = await generateQR(qrText);
        if (qrData) {
          const buffer = Buffer.from(qrData.split(',')[1], 'base64');
          await sock.sendMessage(from, { image: buffer, caption: `📱 QR for: ${qrText}` });
        } else {
          await sock.sendMessage(from, { text: '❌ QR generation failed' });
        }
        return;
      }

      // Download: "download https://..."
      const downloadMatch = text.match(/^download\s+(https?:\/\/\S+)/i);
      if (downloadMatch && isOwner) {
        const url = downloadMatch[1];
        await sock.sendMessage(from, { text: `📥 Downloading...` });
        const data = await downloadFromUrl(url);
        if (data) {
          const ext = url.split('.').pop().split('?')[0]?.toLowerCase() || 'jpg';
          const buffer = Buffer.from(data);
          if (['jpg','jpeg','png','gif','webp'].includes(ext)) {
            await sock.sendMessage(from, { image: buffer });
          } else if (['mp4','3gp'].includes(ext)) {
            await sock.sendMessage(from, { video: buffer });
          } else if (['mp3','wav','ogg','m4a'].includes(ext)) {
            await sock.sendMessage(from, { audio: buffer });
          } else {
            await sock.sendMessage(from, { document: buffer, fileName: `download.${ext}` });
          }
        } else {
          await sock.sendMessage(from, { text: '❌ Download failed' });
        }
        return;
      }

      // Keyword auto-reply check
      if (!isFromMe) {
        const keywordReply = getKeywordReply(text);
        if (keywordReply) {
          await sock.sendMessage(from, { text: keywordReply });
          return;
        }
      }

      // Spam filter in groups (auto-delete links)
      if (isGroup && !isFromMe && db.groupSettings?.antiLink) {
        const linkMatch = text.match(/(https?:\/\/\S+|wa\.me\S+|t\.me\S+)/i);
        if (linkMatch && !isOwner) {
          try {
            await sock.sendMessage(from, { delete: msg.key });
            await sock.sendMessage(from, { text: `🚫 Links not allowed, @${senderNumber}!`, mentions: [senderJid] });
          } catch {}
          return;
        }
      }

      if (quickFact && (lower.includes("?") || lower.startsWith("what") || lower.startsWith("tell"))) return;

      const webSearch = shouldTriggerWebSearch(lower) ? await duckDuckGoSearch(text) : null;
      const cleaned = shouldCallCorpus(text) ? removeCallPhrase(text) || text : text;

      console.log("SENDING TO AI:", cleaned);
      console.log("WEB SEARCH ACTIVE:", !!webSearch);

      if (!mem.settings.autoReply) return;

      if (shouldSleep() && !isOwner) return;

      // Auto-reaction
      if (db.autoReact && !isFromMe) {
        maybeReact(sock, msg, text, isOwner).catch(() => {});
      }

// Group welcome
      if (isGroup && !isFromMe && db.groupSettings.welcomeEnabled) {
        try {
          const groupMetadata = await sock.groupMetadata(from);
          if (!processedParticipants.has(senderJid)) {
            const welcomeMsg = db.groupSettings.welcomeMessage.replace(/{name}/g, senderName || "there");
            setTimeout(() => {
              sock.sendMessage(from, { text: welcomeMsg }).catch(() => {});
            }, 2000);
            processedParticipants.add(senderJid);
          }
        } catch {}
      }

// Check for intrusive thought before responding
      if (!isFromMe) {
        const intrusive = await maybeIntrusiveThought(sock, from, text, isGroup, senderName, msg);
        if (intrusive) return;
      }

startTyping(sock, from);

      try {
        const reply = await askAI(cleaned, from, isFromMe ? "Sudipto" : senderName, isGroup, webSearch);

        if (reply) {
          const cleanReply = String(reply).trim();
          const sent = await sendSmartReply(sock, from, cleanReply, isOwner, text.includes("?"));
          if (sent) {
            addHistory(from, "Corpus", cleanReply);
            compressOldMemory(from);
            cleanExpiredTempMemory();
            // Track bot's own reply for self-reply quoting
            if (!botReplyHistory[from]) botReplyHistory[from] = [];
            botReplyHistory[from].push(cleanReply);
            if (botReplyHistory[from].length > 5) botReplyHistory[from].shift();
                // Update bot emotions based on this interaction
                updateBotEmotions(text, cleanReply);
          }
        }
      } finally {
        stopTyping(sock, from);
      }

console.log("REPLY DONE");
    } catch (err) {
      console.log("MESSAGE HANDLER ERROR:", err.message);
    }
  });
    } catch (err) {
      console.log("Connection error:", err.message);
      setTimeout(startBot, 5000);
    }
  }
  connect();
}

startBot();
