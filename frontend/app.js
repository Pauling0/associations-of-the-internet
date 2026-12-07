// ─────────────────────────────────────────────────────────────────────
// Associations of the Internet — Speech-to-GIF
// Frontend logic: Web Speech API + GIF lookup + slideshow
// ─────────────────────────────────────────────────────────────────────

// GIPHY is asked directly from this page, as its rules require. The key arrives
// with the page's settings (see server.js, GET /config).
const GIPHY = "https://api.giphy.com/v1/gifs";
let giphyKey = "";
const settings = fetch("config").then(r => r.json()).then(c => {
  giphyKey = c.giphyKey || "";
  return c;
}).catch(() => ({}));

// Words to skip when querying Giphy (low semantic value, would clutter slideshow).
const STOP_WORDS = {
  "de-DE": new Set([
    "der", "die", "das", "den", "dem", "des", "ein", "eine", "einen", "einem", "einer", "eines",
    "und", "oder", "aber", "doch", "denn", "sondern",
    "ich", "du", "er", "sie", "es", "wir", "ihr", "mich", "dich", "uns", "euch",
    "mein", "dein", "sein", "ihr", "unser", "euer",
    "ist", "sind", "war", "waren", "bin", "bist", "seid", "sei",
    "hat", "haben", "habe", "hatte", "hatten",
    "wird", "werden", "wurde", "wurden",
    "in", "im", "auf", "an", "zu", "zum", "zur", "von", "vom", "mit", "bei", "nach", "aus", "für", "über", "unter",
    "nicht", "kein", "keine", "auch", "noch", "nur", "schon",
    "wenn", "weil", "dass", "ob", "als", "wie",
    "ja", "nein"
  ]),
  "en-US": new Set([
    "the", "a", "an",
    "and", "or", "but", "so",
    "i", "you", "he", "she", "it", "we", "they", "me", "him", "her", "us", "them",
    "my", "your", "his", "its", "our", "their",
    "is", "am", "are", "was", "were", "be", "been", "being",
    "has", "have", "had",
    "do", "does", "did",
    "will", "would", "shall", "should", "can", "could", "may", "might",
    "in", "on", "at", "to", "of", "for", "with", "by", "from", "about", "as",
    "not", "no", "yes",
    "this", "that", "these", "those"
  ])
};

const MAX_WORDS_PER_REQUEST = 25; // hard client-side cap

// ─────────────────────────────────────────────────────────────────────
// State
// ─────────────────────────────────────────────────────────────────────

const state = {
  lang: "de-DE",
  recognition: null,
  isRecording: false,
  gifs: [],          // [{ word, url }]
  currentIndex: 0,
  isPlaying: false,
  speedMs: 1500,
  sharedText: "",
  canSend: false,    // the GIFs on stage are the visitor's own, not yet sent
  replyTo: null,     // id of the foreign message being answered
  threadId: null,    // conversation on stage (whole sequence)
  threadOffer: null, // conversation the visitor could watch from here
  voice: null,       // { blob, text }: the last spoken sentence, kept in this browser only
  videoFile: null,   // the last exported video
  hasComputerVoice: false,
  showWords: localStorage.getItem("aoti-words") !== "off",
  slideshowTimer: null
};

// ─────────────────────────────────────────────────────────────────────
// DOM refs
// ─────────────────────────────────────────────────────────────────────

const els = {
  langButtons: document.querySelectorAll(".lang-btn"),
  textInput: document.getElementById("text-input"),
  micBtn: document.getElementById("mic-btn"),
  goBtn: document.getElementById("go-btn"),
  speed: document.getElementById("speed"),
  speedLabel: document.getElementById("speed-label"),
  status: document.getElementById("status"),
  gifContainer: document.getElementById("gif-container"),
  playerControls: document.getElementById("player-controls"),
  prevBtn: document.getElementById("prev-btn"),
  playBtn: document.getElementById("play-btn"),
  nextBtn: document.getElementById("next-btn"),
  progress: document.getElementById("progress"),
  currentWord: document.getElementById("current-word"),
  steps: document.getElementById("steps"),
  shareBtn: document.getElementById("share-btn"),
  exampleBtn: document.getElementById("example-btn"),
  replyBanner: document.getElementById("reply-banner"),
  replyCancel: document.getElementById("reply-cancel"),
  sendBtn: document.getElementById("send-btn"),
  fetchBtn: document.getElementById("fetch-btn"),
  talkStatus: document.getElementById("talk-status"),
  mine: document.getElementById("mine"),
  mineList: document.getElementById("mine-list"),
  threads: document.getElementById("threads"),
  threadsList: document.getElementById("threads-list"),
  threadBtn: document.getElementById("thread-btn"),
  shareRow: document.getElementById("share-row"),
  exportBtn: document.getElementById("export-btn"),
  voiceOption: document.getElementById("voice-option"),
  audioSelect: document.getElementById("audio-select"),
  nativeShareBtn: document.getElementById("native-share-btn")
};

// ─────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────

function setStatus(msg, type = "") {
  els.status.textContent = msg;
  els.status.className = "status" + (type ? " " + type : "");
}

// GIPHY allows a fixed number of searches per hour for everyone together.
function limitMessage(err) {
  const at = err.retryAt
    ? new Date(err.retryAt).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })
    : null;
  return "GIPHY erlaubt dieser Seite nur eine bestimmte Zahl von Suchen pro Stunde, und die sind gerade aufgebraucht. " +
    (at ? `Voraussichtlich ab ${at} Uhr geht es weiter.` : "In spätestens einer Stunde geht es weiter.");
}

function tokenize(text, lang) {
  const stops = STOP_WORDS[lang] || new Set();
  return text
    .toLowerCase()
    .replace(/[.,!?;:"„"'()\[\]{}\-–—]/g, " ")
    .split(/\s+/)
    .map(w => w.trim())
    .filter(w => w.length > 1 && !stops.has(w));
}

// GIPHY answered "too many requests": the key's hourly budget is used up for
// everybody. Our server remembers when that was first seen and says when to retry.
async function limitReached() {
  const err = new Error("GIPHY: hourly limit");
  err.code = "hourly_limit";
  try {
    const res = await fetch("limit", { method: "POST" });
    err.retryAt = (await res.json()).retryAt;
  } catch {}
  return err;
}

async function giphy(path, query) {
  await settings;
  if (!giphyKey) throw new Error("no key");
  const res = await fetch(`${GIPHY}${path}?${new URLSearchParams({ api_key: giphyKey, ...query })}`);
  if (res.status === 429) throw await limitReached();
  if (!res.ok) throw new Error(`GIPHY ${res.status}`);
  return (await res.json()).data;
}

// What the page keeps of a GIPHY result: its id and the addresses exactly as given.
const picture = g => ({
  id: g.id,
  url: g.images?.fixed_height?.url || g.images?.original?.url || null,
  mp4: g.images?.fixed_height?.mp4 || null
});

// First search result for a word, or null.
async function fetchGif(word, lang) {
  const data = await giphy("/search", { q: word, limit: 1, offset: 0, rating: "pg-13", lang: lang.split("-")[0] });
  return data[0] ? picture(data[0]) : null;
}

// Pictures for stored ids (conversation messages), in the given order. GIFs that
// GIPHY no longer has are left out.
async function fetchByIds(ids) {
  const found = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const data = await giphy("", { ids: [...new Set(ids.slice(i, i + 50))].join(",") });
    data.forEach(g => found.set(g.id, picture(g)));
  }
  return ids.map(id => found.get(id)).filter(p => p && p.url);
}

// ─────────────────────────────────────────────────────────────────────
// Speech recognition (Web Speech API)
// ─────────────────────────────────────────────────────────────────────

function setupSpeechRecognition() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    els.micBtn.disabled = true;
    els.micBtn.title = "Spracheingabe wird in diesem Browser nicht unterstützt.";
    setStatus("Hinweis: Dein Browser unterstützt keine Spracherkennung. Tipp den Text ein.");
    return;
  }

  const recognition = new SR();
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  recognition.onstart = () => {
    state.isRecording = true;
    els.micBtn.classList.add("recording");
    setStatus("Höre zu… sprich jetzt.");
  };

  recognition.onresult = (event) => {
    let transcript = "";
    for (let i = 0; i < event.results.length; i++) {
      transcript += event.results[i][0].transcript;
    }
    els.textInput.value = transcript;
  };

  recognition.onerror = (event) => {
    setStatus(`Spracherkennung-Fehler: ${event.error}`, "error");
    stopRecording();
  };

  recognition.onend = () => stopRecording();

  state.recognition = recognition;
}

// While the browser transcribes, the microphone is also recorded, so the sentence
// can be exported with the speaker's own voice. The recording never leaves the browser.
let voiceRecorder = null;

async function startVoiceCapture() {
  state.voice = null;
  if (!navigator.mediaDevices || !window.MediaRecorder) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = [];
    voiceRecorder = new MediaRecorder(stream);
    voiceRecorder.ondataavailable = e => chunks.push(e.data);
    voiceRecorder.onstop = () => {
      stream.getTracks().forEach(t => t.stop());
      const text = els.textInput.value.trim();
      if (chunks.length && text) state.voice = { blob: new Blob(chunks, { type: voiceRecorder.mimeType }), text };
      voiceRecorder = null;
      updateSendButton();
    };
    voiceRecorder.start();
  } catch {
    voiceRecorder = null;
  }
}

function startRecording() {
  if (!state.recognition) return;
  state.recognition.lang = state.lang;
  try {
    startVoiceCapture();
    state.recognition.start();
  } catch (err) {
    setStatus(`Mikro konnte nicht gestartet werden: ${err.message}`, "error");
  }
}

function stopRecording() {
  if (voiceRecorder && voiceRecorder.state === "recording") voiceRecorder.stop();
  state.isRecording = false;
  els.micBtn.classList.remove("recording");
  if (els.status.textContent === "Höre zu… sprich jetzt.") setStatus("");
}

// ─────────────────────────────────────────────────────────────────────
// GIF fetching
// ─────────────────────────────────────────────────────────────────────

async function processInput() {
  const text = els.textInput.value.trim();
  if (!text) {
    setStatus("Bitte gib einen Text ein oder benutze das Mikrofon.", "error");
    return;
  }

  const words = tokenize(text, state.lang);
  if (words.length === 0) {
    setStatus("Keine relevanten Wörter gefunden (nur Stopwörter?).", "error");
    return;
  }

  const limited = words.slice(0, MAX_WORDS_PER_REQUEST);
  if (words.length > MAX_WORDS_PER_REQUEST) {
    setStatus(`Hinweis: nur die ersten ${MAX_WORDS_PER_REQUEST} Wörter werden umgewandelt.`);
  }

  els.goBtn.disabled = true;
  setStatus(`Suche GIFs für ${limited.length} Wörter…`);

  // Fetch in parallel — Worker handles cache + rate limit
  const results = await Promise.allSettled(limited.map(w => fetchGif(w, state.lang)));

  const gifs = [];
  let failed = 0;
  let limitError = null;
  results.forEach((r, i) => {
    if (r.status === "fulfilled" && r.value && r.value.url) {
      gifs.push({ word: limited[i], ...r.value });
    } else {
      failed++;
      if (r.status === "rejected") {
        if (r.reason?.code === "hourly_limit") limitError = r.reason;
        console.warn(`Fehler für "${limited[i]}":`, r.reason?.message);
      }
    }
  });

  els.goBtn.disabled = false;

  // The search budget is used up: say when it is back instead of showing half a sentence.
  if (limitError) {
    setStatus(limitMessage(limitError), "error");
    return;
  }

  if (gifs.length === 0) {
    // "No result" and "the lookup itself failed" are different problems.
    const broken = results.some(r => r.status === "rejected");
    setStatus(broken
      ? (location.protocol === "file:"
        ? "Die Seite ist als Datei geöffnet. Sie braucht ihren Server, lokal unter http://localhost:8080."
        : "Die GIF-Suche ist gerade nicht erreichbar. Versuch es gleich noch einmal.")
      : "Zu diesen Wörtern gibt es keine GIFs. Versuch es mit einem anderen Satz.", "error");
    return;
  }

  state.gifs = gifs;
  state.sharedText = text;
  state.threadId = null;
  state.threadOffer = null;
  state.canSend = true;
  updateSendButton();
  state.currentIndex = 0;
  setStatus(
    `${gifs.length} GIF${gifs.length === 1 ? "" : "s"} geladen` +
    (failed ? ` (${failed} ohne Treffer)` : ""),
    "success"
  );
  startSlideshow();
}

// ─────────────────────────────────────────────────────────────────────
// Slideshow player
// ─────────────────────────────────────────────────────────────────────

function renderCurrentGif() {
  const gif = state.gifs[state.currentIndex];
  if (!gif) return;

  els.gifContainer.innerHTML = "";
  const img = document.createElement("img");
  img.src = gif.url;
  img.alt = gif.word || "GIF aus einer fremden Nachricht";
  els.gifContainer.appendChild(img);

  els.progress.textContent = `${state.currentIndex + 1} / ${state.gifs.length}`;
  // The label ("Satz 2 von 5") always shows; the word only if the visitor wants it.
  els.currentWord.textContent = (state.showWords && gif.word) || gif.label || "";

  // One square per word: black = shown, pink = on screen now.
  if (els.steps.children.length !== state.gifs.length) {
    els.steps.replaceChildren(...state.gifs.map(() => document.createElement("span")));
  }
  [...els.steps.children].forEach((sq, i) => {
    sq.className = (i < state.currentIndex ? "done" : i === state.currentIndex ? "now" : "") +
      (state.gifs[i].first ? " first" : "");
  });
}

function startSlideshow() {
  state.videoFile = null;
  updateSendButton();
  els.playerControls.hidden = false;
  state.isPlaying = true;
  els.playBtn.textContent = "Pause";
  renderCurrentGif();
  scheduleNextFrame();
}

function scheduleNextFrame() {
  clearTimeout(state.slideshowTimer);
  if (!state.isPlaying) return;

  state.slideshowTimer = setTimeout(() => {
    if (state.currentIndex < state.gifs.length - 1) {
      state.currentIndex++;
      renderCurrentGif();
      scheduleNextFrame();
    } else {
      state.isPlaying = false;
      els.playBtn.textContent = "Nochmal";
    }
  }, state.speedMs);
}

function togglePlay() {
  if (state.gifs.length === 0) return;

  // If we've finished, restart from beginning
  if (!state.isPlaying && state.currentIndex >= state.gifs.length - 1) {
    state.currentIndex = 0;
    state.isPlaying = true;
    els.playBtn.textContent = "Pause";
    renderCurrentGif();
    scheduleNextFrame();
    return;
  }

  state.isPlaying = !state.isPlaying;
  els.playBtn.textContent = state.isPlaying ? "Pause" : "Weiter";
  if (state.isPlaying) scheduleNextFrame();
  else clearTimeout(state.slideshowTimer);
}

function step(delta) {
  if (state.gifs.length === 0) return;
  state.isPlaying = false;
  els.playBtn.textContent = "Weiter";
  clearTimeout(state.slideshowTimer);

  state.currentIndex = Math.max(0, Math.min(state.gifs.length - 1, state.currentIndex + delta));
  renderCurrentGif();
}

// ─────────────────────────────────────────────────────────────────────
// Event wiring
// ─────────────────────────────────────────────────────────────────────

function setLang(lang) {
  state.lang = lang;
  els.langButtons.forEach(b => {
    const on = b.dataset.lang === lang;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", on);
  });
}

els.langButtons.forEach(btn => btn.addEventListener("click", () => setLang(btn.dataset.lang)));

els.exampleBtn.addEventListener("click", () => {
  setLang(els.exampleBtn.dataset.lang);
  els.textInput.value = els.exampleBtn.dataset.text;
  processInput();
});

// Share: the sentence travels in the URL, the GIFs are looked up again on arrival.
function shareUrl() {
  const u = new URL(location.href);
  u.search = "";
  u.hash = "";
  if (state.threadId) {
    u.searchParams.set("g", state.threadId);
    return u.toString();
  }
  u.searchParams.set("text", state.sharedText || els.textInput.value.trim());
  u.searchParams.set("lang", state.lang === "en-US" ? "en" : "de");
  return u.toString();
}

els.shareBtn.addEventListener("click", async () => {
  const url = shareUrl();
  try {
    await navigator.clipboard.writeText(url);
    setStatus("Link kopiert.", "success");
  } catch {
    setStatus(url);
  }
});

els.micBtn.addEventListener("click", () => {
  if (state.isRecording) {
    state.recognition?.stop();
  } else {
    startRecording();
  }
});

els.goBtn.addEventListener("click", processInput);

els.textInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    processInput();
  }
});

els.speed.addEventListener("input", () => {
  state.speedMs = parseInt(els.speed.value, 10);
  els.speedLabel.textContent = (state.speedMs / 1000).toFixed(2).replace(/\.?0+$/, "") + " s";
});

els.prevBtn.addEventListener("click", () => step(-1));
els.nextBtn.addEventListener("click", () => step(1));
els.playBtn.addEventListener("click", togglePlay);

// ─────────────────────────────────────────────────────────────────────
// Init
// ─────────────────────────────────────────────────────────────────────

setupSpeechRecognition();
els.speedLabel.textContent = (state.speedMs / 1000).toFixed(1) + " s";

// ─────────────────────────────────────────────────────────────────────
// Conversation: queue, reply, own messages
// ─────────────────────────────────────────────────────────────────────

function setTalkStatus(msg, type = "") {
  els.talkStatus.textContent = msg;
  els.talkStatus.className = "status" + (type ? " " + type : "");
}

// Own messages live in this browser only: [{ id, key, at }]
function ownMessages() {
  try {
    return JSON.parse(localStorage.getItem("aoti-messages")) || [];
  } catch {
    return [];
  }
}

function messageUrl(m) {
  const u = new URL(location.href);
  u.search = "";
  u.hash = "";
  u.searchParams.set("m", m.id);
  u.searchParams.set("k", m.key);
  return u.toString();
}

function renderOwnMessages() {
  const list = ownMessages();
  els.mine.hidden = list.length === 0;
  els.mineList.replaceChildren(...list.slice().reverse().map(m => {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = messageUrl(m);
    a.textContent = "Nachricht vom " + new Date(m.at).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
    li.appendChild(a);
    return li;
  }));
}

function updateSendButton() {
  els.sendBtn.hidden = !state.canSend;
  els.sendBtn.textContent = state.replyTo ? "Antwort abschicken" : "Satz abschicken";
  els.replyBanner.hidden = !state.replyTo;
  const mode = document.body.dataset.mode;
  els.shareBtn.hidden = !(state.threadId || (state.sharedText && mode === "satz"));
  els.shareRow.hidden = state.gifs.length === 0 || Boolean(state.replyTo && !state.canSend);
  // Sound for the export. Only for the visitor's own sentence: a voice would give
  // away the wording of somebody else's message.
  const sounds = [["none", "ohne Ton"]];
  if (state.sharedText && state.hasComputerVoice) sounds.push(["computer", "Computerstimme"]);
  if (state.voice && state.voice.text === state.sharedText) sounds.push(["own", "meine Stimme"]);
  const wanted = els.audioSelect.value;
  els.audioSelect.replaceChildren(...sounds.map(([value, label]) => new Option(label, value)));
  // No sound unless the visitor picks one.
  els.audioSelect.value = sounds.some(s => s[0] === wanted) ? wanted : "none";
  els.voiceOption.hidden = sounds.length === 1;
  els.nativeShareBtn.hidden = !(state.videoFile && navigator.canShare && navigator.canShare({ files: [state.videoFile] }));
  els.threadBtn.hidden = !(state.threadOffer && mode === "gespraech");
}

// Show somebody else's message: pictures only, no words.
async function showForeign(message) {
  const pictures = await fetchByIds(message.gifs);
  if (pictures.length === 0) throw new Error("no pictures");
  state.gifs = pictures.map(p => ({ word: "", ...p }));
  state.currentIndex = 0;
  state.canSend = false;
  state.replyTo = message.id;
  state.threadId = null;
  state.threadOffer = null;
  state.sharedText = "";
  els.textInput.value = "";
  updateSendButton();
  startSlideshow();
  els.gifContainer.scrollIntoView({ behavior: "smooth", block: "center" });
}

async function fetchForeign() {
  els.fetchBtn.disabled = true;
  try {
    const not = ownMessages().map(m => m.id).join(",");
    const res = await fetch(`messages/next?not=${not}`);
    const { message } = await res.json();
    if (!message) {
      setTalkStatus("Gerade wartet keine Nachricht. Schick selbst einen Satz ab.");
    } else {
      setTalkStatus("");
      await showForeign(message);
      setStatus("Das hat jemand gesagt. Antworte mit einem eigenen Satz.");
    }
  } catch (err) {
    setTalkStatus(err.code === "hourly_limit" ? limitMessage(err)
      : "Die Nachricht konnte gerade nicht geladen werden. Versuch es gleich noch einmal.", "error");
  }
  els.fetchBtn.disabled = false;
}

async function sendMessage() {
  if (!state.canSend) return;
  els.sendBtn.disabled = true;
  try {
    const res = await fetch("messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: state.sharedText,
        lang: state.lang,
        gifs: state.gifs.map(g => ({ word: g.word, id: g.id })),
        replyTo: state.replyTo
      })
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 201) {
      const list = ownMessages();
      list.push({ id: body.id, key: body.key, at: new Date().toISOString() });
      localStorage.setItem("aoti-messages", JSON.stringify(list.slice(-50)));
      setStatus(state.replyTo
        ? "Antwort abgeschickt. Unter „Deine Nachrichten“ siehst du, ob das Gespräch weitergeht."
        : "Abgeschickt. Unter „Deine Nachrichten“ siehst du, ob jemand geantwortet hat.", "success");
      state.canSend = false;
      state.replyTo = null;
      updateSendButton();
      renderOwnMessages();
      renderThreads();
    } else if (body.error === "already_answered") {
      setStatus("Auf diese Nachricht hat inzwischen jemand anderes geantwortet. Hol dir eine neue.", "error");
    } else if (body.error === "daily_limit") {
      setStatus("Du hast heute schon sehr viele Nachrichten geschickt. Morgen geht es weiter.", "error");
    } else if (body.error === "queue_full") {
      setStatus("Gerade warten schon sehr viele Sätze auf eine Antwort. Antworte erst auf einen davon.", "error");
    } else {
      setStatus("Die Nachricht konnte nicht gespeichert werden. Versuch es noch einmal.", "error");
    }
  } catch {
    setStatus("Die Nachricht konnte nicht gespeichert werden. Versuch es noch einmal.", "error");
  }
  els.sendBtn.disabled = false;
}

// Opened through a private link: show the reply if there is one, otherwise the own message.
async function openOwnMessage(id, key) {
  try {
    const res = await fetch(`messages/${encodeURIComponent(id)}?k=${encodeURIComponent(key)}`);
    if (!res.ok) throw new Error();
    const m = await res.json();
    const offer = m.thread && m.thread.count > 1 ? m.thread.id : null;
    if (m.reply) {
      await showForeign(m.reply);
      state.threadOffer = offer;
      updateSendButton();
      setStatus(`Auf deinen Satz „${m.text}“ kam diese Antwort. Du kannst zurückantworten.`, "success");
    } else {
      setLang(m.lang);
      const pictures = await fetchByIds(m.gifs.map(g => g.id));
      const words = new Map(m.gifs.map(g => [g.id, g.word]));
      state.gifs = pictures.map(p => ({ word: words.get(p.id) || "", ...p }));
      state.currentIndex = 0;
      state.sharedText = m.text;
      state.threadId = null;
      state.threadOffer = offer;
      els.textInput.value = m.text;
      updateSendButton();
      startSlideshow();
      setStatus("Auf diesen Satz hat noch niemand geantwortet. Schau später wieder vorbei.");
    }
  } catch (err) {
    setStatus(err.code === "hourly_limit" ? limitMessage(err) : "Diese Nachricht gibt es nicht mehr.", "error");
  }
}

// A whole conversation: every message's GIFs in order, without any words.
async function showThread(id) {
  try {
    const res = await fetch(`threads/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error();
    const thread = await res.json();
    const n = thread.messages.length;
    const pictures = await fetchByIds(thread.messages.flatMap(m => m.gifs));
    const byId = new Map(pictures.map(p => [p.id, p]));
    state.gifs = thread.messages.flatMap((m, i) =>
      m.gifs.filter(id => byId.has(id))
        .map((id, k) => ({ word: "", ...byId.get(id), first: k === 0, label: `Satz ${i + 1} von ${n}` })));
    if (state.gifs.length === 0) throw new Error("no pictures");
    state.currentIndex = 0;
    state.canSend = false;
    state.replyTo = null;
    state.sharedText = "";
    state.threadId = thread.id;
    state.threadOffer = null;
    els.textInput.value = "";
    updateSendButton();
    startSlideshow();
    setStatus(`Ein Gespräch aus ${n} Sätzen. Mit „Link kopieren“ kannst du es weitergeben.`);
    els.gifContainer.scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (err) {
    setStatus(err.code === "hourly_limit" ? limitMessage(err) : "Dieses Gespräch gibt es nicht mehr.", "error");
  }
}

async function renderThreads() {
  try {
    const { threads } = await (await fetch("threads")).json();
    els.threads.hidden = threads.length === 0;
    els.threadsList.replaceChildren(...threads.map(t => {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.className = "link-btn";
      b.textContent = `${t.count} Sätze, zuletzt am ` +
        new Date(t.at).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
      b.addEventListener("click", () => showThread(t.id));
      li.appendChild(b);
      return li;
    }));
  } catch {
    els.threads.hidden = true;
  }
}

els.threadBtn.addEventListener("click", () => showThread(state.threadOffer));
renderThreads();

// ─────────────────────────────────────────────────────────────────────
// Export: the sequence as one video file, optionally with the spoken voice
// ─────────────────────────────────────────────────────────────────────
// Everything happens in this browser: the clips are played onto a canvas and
// the canvas is recorded. That takes as long as the video is.

const VIDEO = { w: 720, h: 720, stage: 600 };

function loadClip(gif) {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.crossOrigin = "anonymous";
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    v.preload = "auto";
    v.onloadeddata = () => resolve(v);
    v.onerror = () => reject(new Error("clip"));
    if (!gif.mp4) return reject(new Error("clip"));
    v.src = gif.mp4;
  });
}

function drawFrame(ctx, clip, caption) {
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, VIDEO.w, VIDEO.h);
  const scale = Math.min(VIDEO.w / clip.videoWidth, VIDEO.stage / clip.videoHeight);
  const w = clip.videoWidth * scale, h = clip.videoHeight * scale;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(clip, (VIDEO.w - w) / 2, (VIDEO.stage - h) / 2, w, h);
  if (caption) {
    ctx.fillStyle = "#fff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    let size = 64;
    do {
      ctx.font = `700 ${size}px "Pixelify Sans", monospace`;
      size -= 4;
    } while (ctx.measureText(caption).width > VIDEO.w - 40 && size > 20);
    ctx.fillText(caption, VIDEO.w / 2, VIDEO.stage + (VIDEO.h - VIDEO.stage) / 2);
  }
}

async function exportVideo() {
  const gifs = state.gifs;
  if (!gifs.length || !window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
    setStatus("Dieser Browser kann kein Video aufnehmen. Nimm stattdessen „Link kopieren“.", "error");
    return;
  }
  const mime = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"]
    .find(m => MediaRecorder.isTypeSupported(m));
  const sound = els.voiceOption.hidden ? "none" : els.audioSelect.value;
  els.exportBtn.disabled = true;
  clearTimeout(state.slideshowTimer);
  state.isPlaying = false;
  els.playBtn.textContent = "Weiter";
  setStatus("Video wird vorbereitet…");

  let audioCtx = null;
  try {
    const clips = await Promise.all(gifs.map(loadClip));
    await document.fonts.load('700 64px "Pixelify Sans"');
    const canvas = document.createElement("canvas");
    canvas.width = VIDEO.w;
    canvas.height = VIDEO.h;
    const ctx = canvas.getContext("2d");
    const stream = canvas.captureStream(30);

    // Without voice every GIF gets the chosen tempo. With voice the recording sets
    // the length, shared out by word length (the browser gives no word timings).
    let durations = gifs.map(() => state.speedMs);
    let voiceSource = null;
    if (sound !== "none") {
      let data;
      if (sound === "own") {
        data = await state.voice.blob.arrayBuffer();
      } else {
        setStatus("Die Computerstimme spricht den Satz ein…");
        const res = await fetch("speak", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: state.sharedText, lang: state.lang })
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          const err = new Error("voice");
          err.code = body.error;
          throw err;
        }
        data = await res.arrayBuffer();
      }
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const buffer = await audioCtx.decodeAudioData(data);
      const weights = gifs.map(g => (g.word || "").length + 2);
      const total = weights.reduce((a, b) => a + b, 0);
      durations = weights.map(w => Math.max(350, buffer.duration * 1000 * w / total));
      const out = audioCtx.createMediaStreamDestination();
      voiceSource = audioCtx.createBufferSource();
      voiceSource.buffer = buffer;
      voiceSource.connect(out);
      stream.addTrack(out.stream.getAudioTracks()[0]);
    }

    const chunks = [];
    const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
    const finished = new Promise(resolve => (recorder.onstop = resolve));
    let soundEnds = 0;
    if (voiceSource) await audioCtx.resume();
    recorder.start();
    if (voiceSource) {
      voiceSource.start();
      // The sound reaches the recording a little late; keep recording until it is through.
      soundEnds = performance.now() + voiceSource.buffer.duration * 1000 + 700;
    }

    for (let i = 0; i < gifs.length; i++) {
      setStatus(`Video wird aufgenommen: Bild ${i + 1} von ${gifs.length}. Lass diesen Tab solange offen.`);
      const clip = clips[i];
      clip.currentTime = 0;
      await clip.play().catch(() => {});
      const end = performance.now() + durations[i];
      await new Promise(resolve => {
        const tick = () => {
          drawFrame(ctx, clip, state.showWords ? gifs[i].word : "");
          if (performance.now() < end) requestAnimationFrame(tick);
          else resolve();
        };
        tick();
      });
      if (i === gifs.length - 1) {
        while (performance.now() < soundEnds) {
          drawFrame(ctx, clip, state.showWords ? gifs[i].word : "");
          await new Promise(requestAnimationFrame);
        }
      }
      clip.pause();
    }
    recorder.stop();
    await finished;

    const type = (recorder.mimeType || mime || "video/webm").split(";")[0];
    const blob = new Blob(chunks, { type });
    state.videoFile = new File([blob], "associations." + (type.includes("mp4") ? "mp4" : "webm"), { type });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = state.videoFile.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    setStatus("Video gespeichert. Die GIFs stammen von GIPHY.", "success");
  } catch (err) {
    setStatus(err.code === "busy"
      ? "Die Computerstimme ist gerade beschäftigt. Versuch es in einer Minute noch einmal oder wähle „ohne Ton“."
      : err.code === "daily_limit"
        ? "Du hast die Computerstimme heute schon sehr oft benutzt. Morgen geht es weiter, „ohne Ton“ geht sofort."
        : err.message === "voice"
          ? "Die Computerstimme ist gerade nicht erreichbar. Wähle „ohne Ton“ oder versuch es später."
          : "Das Video konnte nicht erstellt werden. „Link kopieren“ funktioniert weiterhin.", "error");
  }
  if (audioCtx) audioCtx.close();
  els.exportBtn.disabled = false;
  updateSendButton();
}

const wordsCheck = document.getElementById("words-check");
wordsCheck.checked = state.showWords;
wordsCheck.addEventListener("change", () => {
  state.showWords = wordsCheck.checked;
  localStorage.setItem("aoti-words", state.showWords ? "on" : "off");
  if (state.gifs.length) renderCurrentGif();
});
els.exportBtn.addEventListener("click", exportVideo);
settings.then(c => {
  state.hasComputerVoice = Boolean(c.voice);
  updateSendButton();
});
els.nativeShareBtn.addEventListener("click", async () => {
  try {
    await navigator.share({ files: [state.videoFile], title: "Associations of the Internet" });
  } catch {}
});

// Two ways to use the page: turn one sentence into GIFs, or talk to strangers in GIFs.
const modeButtons = document.querySelectorAll(".mode-btn");

function setMode(mode) {
  document.body.dataset.mode = mode;
  modeButtons.forEach(b => b.setAttribute("aria-pressed", b.dataset.mode === mode));
  if (mode === "satz") state.replyTo = null;
  updateSendButton();
  els.goBtn.textContent = mode === "satz" ? "GIFs zeigen" : "Meinen Satz als GIFs zeigen";
}

modeButtons.forEach(b => b.addEventListener("click", () => setMode(b.dataset.mode)));

els.fetchBtn.addEventListener("click", fetchForeign);
els.sendBtn.addEventListener("click", sendMessage);
els.replyCancel.addEventListener("click", () => {
  state.replyTo = null;
  updateSendButton();
});
renderOwnMessages();

// Opened from a link: ?m=…&k=… (own message) or ?text=…&lang=de|en (shared sentence)
const params = new URLSearchParams(location.search);
// The plain sentence-to-GIF tab is the start; only conversation links open the other one.
setMode(params.get("m") || params.get("g") ? "gespraech" : "satz");

if (params.get("g")) {
  showThread(params.get("g"));
} else if (params.get("m") && params.get("k")) {
  openOwnMessage(params.get("m"), params.get("k"));
} else if (params.get("text")) {
  setLang(params.get("lang") === "en" ? "en-US" : "de-DE");
  els.textInput.value = params.get("text").slice(0, 200);
  processInput();
}
