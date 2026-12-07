// Associations of the Internet — one small Node service, no dependencies.
//
//   1. Serves the static page from ./frontend
//   2. GET /config hands the page the GIPHY key. The page asks GIPHY directly:
//      GIPHY's rules want searches to come from the browser, not through a
//      server, and forbid keeping search results. So nothing from GIPHY is
//      stored here except the ids of the GIFs in conversation messages.
//      POST /limit lets a browser report that GIPHY's hourly budget is used up,
//      so everyone can be told when it is likely to be back.
//   3. Conversation: a sentence can be put into a queue (POST /messages),
//      a stranger gets it as GIFs only (GET /messages/next) and can reply.
//      Every message can be answered exactly once; the reply waits in the
//      queue for the next answer. The author sees the reply to their message
//      through a private link (GET /messages/:id?k=…). A whole conversation
//      can be watched as one sequence of GIFs (GET /threads, /threads/:id).
//
//   4. POST /speak { text, lang } → the sentence spoken by a computer voice (WAV),
//      made on this machine by Piper. Only available when Piper is configured.
//
// Configuration (environment variables):
//   GIPHY_API_KEY       required
//   PORT                default 8080
//   DATA_DIR            where messages are kept, default ./data
//   PIPER_PYTHON        Python that has the piper module; without it there is no computer voice
//   PIPER_VOICES        folder with the voice files (.onnx and .onnx.json)
//   PIPER_VOICE_DE/_EN  voice names, default de_DE-thorsten-medium / en_US-joe-medium
//   TRUST_PROXY         set to 1 when a reverse proxy sits in front (visitor address)
//   CACHE_TTL_SECONDS   default 2592000 (30 days)
//
// Local:  node --env-file=.env server.js

const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");

const PORT = parseInt(process.env.PORT, 10) || 8080;
const HOUR_MS = 60 * 60 * 1000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const MAX_WORDS = 25;
const MAX_OPEN_MESSAGES = 500;
const MAX_MESSAGES = 5000;
const MESSAGES_PER_DAY = 300;      // new conversations per day, all visitors together
const REPLIES_PER_DAY = 1500;      // replies per day, all visitors together
const MESSAGES_PER_IP_PER_DAY = 20;
const SPEAK_PER_IP_PER_DAY = 40;
const SPEAK_WAITING_MAX = 4;       // sentences allowed to wait for the voice at once

const PIPER_PYTHON = process.env.PIPER_PYTHON || "";
const PIPER_VOICES = process.env.PIPER_VOICES || "";
const VOICES = {
  de: process.env.PIPER_VOICE_DE || "de_DE-thorsten-medium",
  en: process.env.PIPER_VOICE_EN || "en_US-joe-medium"
};
const FRONTEND = path.join(__dirname, "frontend");
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

// ── Storage: one JSON file, written after every change ──────────────
fs.mkdirSync(DATA_DIR, { recursive: true });
const MESSAGES_FILE = path.join(DATA_DIR, "messages.json");

function load(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function save(file, value) {
  fs.writeFile(file + ".tmp", JSON.stringify(value), err => {
    if (!err) fs.rename(file + ".tmp", file, () => {});
  });
}

// Messages written before GIFs were stored by id only are dropped on load.
const messages = load(MESSAGES_FILE, []).filter(m => Array.isArray(m.gifs) && m.gifs.every(g => g.id));
const byId = new Map(messages.map(m => [m.id, m]));   // kept in step with `messages`
let threadList = null;                         // cached answer of GET /threads, reset on every change

function removeMessages(ids) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (ids.has(messages[i].id)) {
      byId.delete(messages[i].id);
      messages.splice(i, 1);
    }
  }
  threadList = null;
}
let counters = { day: "", posts: new Map(), speak: new Map(), postsTotal: 0, repliesTotal: 0 };
let limitSeenAt = 0;                           // when a browser first reported GIPHY's 429

function today() {
  return new Date().toISOString().slice(0, 10);
}

function countersForToday() {
  if (counters.day !== today()) counters = { day: today(), posts: new Map(), speak: new Map(), postsTotal: 0, repliesTotal: 0 };
  return counters;
}

function sendJson(res, status, body, extra = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra });
  res.end(JSON.stringify(body));
}

// A browser got "too many requests" from GIPHY. The key's budget is shared by all
// visitors, so remember when that first happened: an hour later it should be back.
// This is a hint for the message on the page, nothing is blocked because of it.
function handleLimit(res) {
  if (Date.now() - limitSeenAt > HOUR_MS) limitSeenAt = Date.now();
  sendJson(res, 200, { retryAt: new Date(limitSeenAt + HOUR_MS).toISOString() });
}

function clientIp(req) {
  if (process.env.TRUST_PROXY === "1") {
    const last = String(req.headers["x-forwarded-for"] || "").split(",").pop().trim();
    if (last) return last;
  }
  return req.socket.remoteAddress || "unknown";
}

// Limits count per visitor. An IPv6 visitor controls a whole /64, so that is the
// unit; the address is written out in full first, so "::" spellings cannot differ.
function visitorKey(req) {
  let ip = clientIp(req).split("%")[0].toLowerCase();
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) ip = mapped[1];
  if (!net.isIPv6(ip)) return net.isIPv4(ip) ? ip : "unknown";
  if (ip.includes(".")) {                       // other forms with an embedded IPv4 tail
    const cut = ip.lastIndexOf(":") + 1;
    const [a, b, c, d] = ip.slice(cut).split(".").map(Number);
    ip = ip.slice(0, cut) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const [head, tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::")
    ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right]
    : left;
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(":") + "::/64";
}

// ── Computer voice ──────────────────────────────────────────────────
const voiceFile = lang => path.join(PIPER_VOICES, VOICES[lang.startsWith("en") ? "en" : "de"] + ".onnx");
const ttsReady = Boolean(PIPER_PYTHON && PIPER_VOICES &&
  fs.existsSync(voiceFile("de-DE")) && fs.existsSync(voiceFile("en-US")));
let speakQueue = Promise.resolve();   // one sentence at a time, the rest wait
let speakWaiting = 0;

function synthesize(text, lang) {
  return new Promise((resolve, reject) => {
    const child = spawn(PIPER_PYTHON, ["-m", "piper", "-m", voiceFile(lang), "-f", "-"],
      { stdio: ["pipe", "pipe", "ignore"] });
    const chunks = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
    child.stdout.on("data", c => chunks.push(c));
    child.on("error", err => { clearTimeout(timer); reject(err); });
    child.on("close", code => {
      clearTimeout(timer);
      const wav = Buffer.concat(chunks);
      code === 0 && wav.length > 44 ? resolve(wav) : reject(new Error("piper failed"));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(text + "\n");
  });
}

async function handleSpeak(req, res) {
  if (!ttsReady) return sendJson(res, 503, { error: "no_voice" });
  let body;
  try {
    body = JSON.parse(await readBody(req, 2000));
  } catch {
    return sendJson(res, 400, { error: "Invalid request" });
  }
  // One line of plain text: no control characters, nothing the voice would read as markup.
  const text = typeof body.text === "string"
    ? body.text.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "";
  const lang = /^[a-z]{2}-[A-Z]{2}$/.test(body.lang) ? body.lang : "de-DE";
  if (!text) return sendJson(res, 400, { error: "Invalid text" });

  const c = countersForToday();
  const who = visitorKey(req);
  const used = c.speak.get(who) || 0;
  if (used >= SPEAK_PER_IP_PER_DAY) return sendJson(res, 429, { error: "daily_limit" });
  if (speakWaiting >= SPEAK_WAITING_MAX) return sendJson(res, 429, { error: "busy" });
  c.speak.set(who, used + 1);

  speakWaiting += 1;
  const job = speakQueue.then(() => synthesize(text, lang));
  speakQueue = job.catch(() => {});
  try {
    const wav = await job;
    res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": wav.length, "Cache-Control": "no-store" });
    res.end(wav);
  } catch {
    sendJson(res, 500, { error: "voice_failed" });
  } finally {
    speakWaiting -= 1;
  }
}

// ── Conversation ────────────────────────────────────────────────────
// A message: { id, key, at, lang, text, gifs: [{ word, id }], replyTo, replyId }
// (`id` inside gifs is GIPHY's id of the GIF; the browser fetches the picture fresh.)
// `key` is the author's secret. Strangers only ever get the GIF addresses,
// never the text or the words.

function readBody(req, limit = 20000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("too large"));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const isGiphyId = value => typeof value === "string" && /^[A-Za-z0-9]{4,40}$/.test(value);

const picturesOnly = m => ({ id: m.id, at: m.at, gifs: m.gifs.map(g => g.id) });

async function handlePostMessage(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: "Invalid request" });
  }
  const text = typeof body.text === "string" ? body.text.trim().slice(0, 200) : "";
  const lang = /^[a-z]{2}-[A-Z]{2}$/.test(body.lang) ? body.lang : "de-DE";
  const gifs = Array.isArray(body.gifs) ? body.gifs.slice(0, MAX_WORDS) : [];
  const valid = gifs.length > 0 && gifs.every(g =>
    g && typeof g.word === "string" && g.word.length <= 60 && isGiphyId(g.id));
  if (!text || !valid) return sendJson(res, 400, { error: "Invalid message" });

  const c = countersForToday();
  const ip = visitorKey(req);
  const sent = c.posts.get(ip) || 0;
  if (sent >= MESSAGES_PER_IP_PER_DAY) return sendJson(res, 429, { error: "daily_limit" });

  // A flood must not push out everything in a day. New sentences and replies
  // have separate budgets, so a flood of one cannot stop the other.
  if (!body.replyTo && c.postsTotal >= MESSAGES_PER_DAY) return sendJson(res, 429, { error: "daily_limit" });
  if (body.replyTo && c.repliesTotal >= REPLIES_PER_DAY) return sendJson(res, 429, { error: "daily_limit" });
  makeRoom();

  let parent = null;
  if (body.replyTo) {
    parent = byId.get(body.replyTo);
    if (!parent) return sendJson(res, 404, { error: "Message not found" });
    if (parent.replyId) return sendJson(res, 409, { error: "already_answered" });
  } else {
    // Too many sentences waiting: the one that has waited longest without any answer gives way.
    while (messages.filter(m => !m.replyId).length >= MAX_OPEN_MESSAGES) {
      const waiting = messages.find(m => !m.replyId && !m.replyTo);
      if (!waiting) break;
      removeMessages(new Set([waiting.id]));
    }
  }

  const message = {
    id: crypto.randomBytes(6).toString("hex"),
    key: crypto.randomBytes(12).toString("hex"),
    at: new Date().toISOString(),
    lang,
    text,
    gifs: gifs.map(g => ({ word: g.word, id: g.id })),
    replyTo: parent ? parent.id : null,
    replyId: null
  };
  if (parent) parent.replyId = message.id;
  messages.push(message);
  byId.set(message.id, message);
  threadList = null;
  c.posts.set(ip, sent + 1);
  if (parent) c.repliesTotal += 1;
  else c.postsTotal += 1;
  save(MESSAGES_FILE, messages);
  sendJson(res, 201, { id: message.id, key: message.key });
}

// Oldest unanswered message that is not one of the caller's own. Replies wait
// in the same queue, so a conversation grows link by link, possibly between
// many people: every message gets exactly one answer.
function handleNextMessage(res, url) {
  const own = new Set((url.searchParams.get("not") || "").split(",").slice(0, 200));
  const next = messages.find(m => !m.replyId && !own.has(m.id));
  sendJson(res, 200, { message: next ? picturesOnly(next) : null });
}

// All messages of the conversation a message belongs to, first to last.
function threadOf(message) {
  let first = message;
  while (first.replyTo && byId.has(first.replyTo)) first = byId.get(first.replyTo);
  const chain = [];
  for (let m = first; m; m = m.replyId ? byId.get(m.replyId) : null) chain.push(m);
  return chain;
}

// When the store is full, the conversation that has been silent longest goes.
function makeRoom() {
  while (messages.length >= MAX_MESSAGES) {
    const chains = messages.filter(m => !m.replyTo).map(threadOf);
    if (chains.length === 0) return removeMessages(new Set([messages[0].id]));
    chains.sort((a, b) => a[a.length - 1].at.localeCompare(b[b.length - 1].at));
    removeMessages(new Set(chains[0].map(m => m.id)));
  }
}

// Conversations with at least one answer, most recently continued first.
function handleListThreads(res) {
  threadList = threadList || messages
    .filter(m => !m.replyTo && m.replyId)
    .map(m => threadOf(m))
    .map(chain => ({ id: chain[0].id, count: chain.length, at: chain[chain.length - 1].at }))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 30);
  sendJson(res, 200, { threads: threadList });
}

// A whole conversation as pictures: anyone may watch, nobody gets the words.
function handleGetThread(res, id) {
  const m = byId.get(id);
  if (!m) return sendJson(res, 404, { error: "Conversation not found" });
  const chain = threadOf(m);
  sendJson(res, 200, { id: chain[0].id, messages: chain.map(x => ({ at: x.at, gifs: x.gifs.map(g => g.id) })) });
}

// The author's view of one message: their own words, and the reply as pictures.
function handleGetMessage(res, url, id) {
  const m = byId.get(id);
  const k = url.searchParams.get("k") || "";
  const ok = m && /^[0-9a-f]{24}$/.test(k) && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(m.key));
  if (!ok) return sendJson(res, 404, { error: "Message not found" });
  const reply = m.replyId ? byId.get(m.replyId) : null;
  sendJson(res, 200, {
    id: m.id, at: m.at, lang: m.lang, text: m.text, gifs: m.gifs,
    thread: { id: threadOf(m)[0].id, count: threadOf(m).length },
    reply: reply ? picturesOnly(reply) : null
  });
}

function handleStatic(req, res, url) {
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Bad request");
  }
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.normalize(path.join(FRONTEND, rel));
  if (!file.startsWith(FRONTEND + path.sep) || !TYPES[path.extname(file)]) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not found");
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(file)],
      "Cache-Control": file.endsWith(".woff2") ? "public, max-age=31536000, immutable" : "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin"
    });
    res.end(req.method === "HEAD" ? undefined : buf);
  });
}

function route(req, res) {
  let url;
  try {
    // Prefixing the origin keeps a path like "//example.org" from being read as a host.
    url = new URL("http://localhost" + req.url);
  } catch {
    res.writeHead(400);
    return res.end();
  }
  if (req.method === "POST" && url.pathname === "/limit") return handleLimit(res);
  if (req.method === "POST" && url.pathname === "/speak") {
    return handleSpeak(req, res).catch(() => sendJson(res, 500, { error: "Internal error" }));
  }
  if (req.method === "POST" && url.pathname === "/messages") {
    return handlePostMessage(req, res).catch(() => sendJson(res, 500, { error: "Internal error" }));
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { error: "Method not allowed" });
  }
  if (url.pathname === "/messages/next") return handleNextMessage(res, url);
  if (url.pathname === "/config") return sendJson(res, 200, { voice: ttsReady, giphyKey: process.env.GIPHY_API_KEY || "" });
  if (url.pathname === "/threads") return handleListThreads(res);
  const thread = url.pathname.match(/^\/threads\/([0-9a-f]{12})$/);
  if (thread) return handleGetThread(res, thread[1]);
  const one = url.pathname.match(/^\/messages\/([0-9a-f]{12})$/);
  if (one) return handleGetMessage(res, url, one[1]);
  handleStatic(req, res, url);
}

if (require.main !== module) {
  module.exports = { visitorKey };
  return;
}

http.createServer((req, res) => {
  try {
    route(req, res);
  } catch {
    if (!res.headersSent) sendJson(res, 500, { error: "Internal error" });
    else res.end();
  }
}).listen(PORT, () => console.log(`listening on :${PORT}`));
