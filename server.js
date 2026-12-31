const express = require("express");
const fs = require("fs");
const path = require("path");
const os = require("os");
const multer = require("multer");
const { randomUUID } = require("crypto");
const { spawn, spawnSync } = require("child_process");
function resolveKhmerFont() {
  // Prefer the pinned-in-image Noto Sans Khmer file so FFmpeg drawtext and
  // libass subtitles use the same known Khmer OpenType font, not a fallback.
  const bundledFont = "/usr/local/share/fonts/truetype/khmer/NotoSansKhmer-Regular.ttf";
  if (fs.existsSync(bundledFont)) {
    console.log("[KhmerFont] Using bundled Noto Sans Khmer =>", bundledFont);
    return { family: "Noto Sans Khmer", file: bundledFont, dir: path.dirname(bundledFont) };
  }
  const candidates = ["Noto Sans Khmer", "Khmer OS", "Khmer OS System"];
  for (const requestedFamily of candidates) {
    const result = spawnSync("fc-match", ["-f", "%{family}|%{file}", requestedFamily], { encoding: "utf8" });
    const [matchedFamily, fontPath] = String(result.stdout || "").trim().split("|");
    if (result.status === 0 && matchedFamily && fontPath && fs.existsSync(fontPath)) {
      console.log("[KhmerFont] Requested", requestedFamily, "matched", matchedFamily, "=>", fontPath);
      return { family: matchedFamily.split(",")[0].trim(), file: fontPath, dir: path.dirname(fontPath) };
    }
  }
  throw new Error("មិនអាចរកឃើញ Font ខ្មែរដែលបានដំឡើងទេ (Noto Sans Khmer / Khmer OS)");
}


const app = express();
const PORT = Number(process.env.PORT) || 10000;
const GEMINI_API_KEYS = [...new Set([
  ...(process.env.GEMINI_API_KEYS || "").split(/[\n,;\s]+/),
  process.env.GEMINI_API_KEY || ""
].map((key) => key.trim()).filter(Boolean))];
let activeGeminiKeyIndex = 0;
function getGeminiApiKey() {
  return GEMINI_API_KEYS[activeGeminiKeyIndex % Math.max(1, GEMINI_API_KEYS.length)] || "";
}
async function withGeminiKeyRotation(task) {
  if (!GEMINI_API_KEYS.length) throw new Error("មិនទាន់បានកំណត់ GEMINI_API_KEYS ឬ GEMINI_API_KEY នៅ Render ទេ");
  let lastError;
  for (let attempt = 0; attempt < GEMINI_API_KEYS.length; attempt++) {
    activeGeminiKeyIndex = attempt;
    try { return await task(); }
    catch (error) {
      lastError = error;
      const message = String(error?.message || error);
      const retryable = /HTTP (?:400|401|403|404|408|429|500|502|503|504)|quota|rate.?limit|API key|permission|RESOURCE_EXHAUSTED|UNAUTHENTICATED/i.test(message);
      if (!retryable || attempt === GEMINI_API_KEYS.length - 1) throw error;
      console.warn("[GeminiKeyRotation] Key slot", attempt + 1, "failed; trying next configured key:", message.slice(0, 180));
    }
  }
  throw lastError || new Error("Gemini API keys ទាំងអស់បរាជ័យ");
}
const RAW_VIDEO_MODEL = (process.env.GEMINI_VIDEO_MODEL || "").trim();
const RAW_TEXT_MODEL = (process.env.GEMINI_TEXT_MODEL || "").trim();
const GEMINI_VIDEO_MODEL = (!RAW_VIDEO_MODEL || RAW_VIDEO_MODEL.includes("2.0") || RAW_VIDEO_MODEL.includes("2.5"))
  ? "gemini-3.8-flash"
  : RAW_VIDEO_MODEL;
const GEMINI_TEXT_MODEL = (!RAW_TEXT_MODEL || RAW_TEXT_MODEL.includes("2.0") || RAW_TEXT_MODEL.includes("2.5"))
  ? "gemini-3.8-flash"
  : RAW_TEXT_MODEL;

const MAX_VIDEO_UPLOAD_MB = 500;
const MAX_VIDEO_UPLOAD_BYTES = MAX_VIDEO_UPLOAD_MB * 1024 * 1024;
const AUTO_CHUNK_SECONDS = 600; // កាត់វីដេអូជាវគ្គ ១០ នាទី (៦០០ វិនាទី) ដោយស្វ័យប្រវត្តិ
const TMP = path.join(os.tmpdir(), "khmer-ai-translator");
const UPLOAD_DIR = path.join(TMP, "uploads");
const JOBS_FILE = path.join(TMP, "jobs-state.json");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const TTS_CONCURRENCY = 2;
const jobs = new Map();
let activeMediaJobId = null;
let edgeTtsCooldownUntil = 0;

function saveJobsToDisk() {
  try {
    const arr = Array.from(jobs.values()).slice(-20);
    fs.writeFileSync(JOBS_FILE, JSON.stringify(arr), "utf8");
  } catch (_) {}
}

function loadJobsFromDisk() {
  try {
    if (!fs.existsSync(JOBS_FILE)) return;
    const arr = JSON.parse(fs.readFileSync(JOBS_FILE, "utf8"));
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (item && item.id) {
        if (item.status === "processing" || item.status === "queued") {
          if (item.input && fs.existsSync(item.input)) {
            item.status = "queued";
            item.error = null;
            item.message = "Server បានចាប់ផ្តើមឡើងវិញ · កំពុងរៀបចំបន្តពីចំណុចដែលបានរក្សាទុក";
          } else {
            item.status = "failed";
            item.error = "រកមិនឃើញឯកសារដើមសម្រាប់បន្តការងារ។ សូមផ្ទុកវីដេអូម្តងទៀត។";
            item.message = item.error;
          }
        }
        jobs.set(item.id, item);
      }
    }
  } catch (_) {}
}
loadJobsFromDisk();

// Allow the Android Capacitor/WebView app and browser to call this API.
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Accept, X-Requested-With");
  res.setHeader("Access-Control-Max-Age", "86400");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: true, limit: "25mb" }));

const publicDir = path.join(__dirname, "public");
const webDir = path.join(__dirname, "WWW");
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}
if (fs.existsSync(webDir)) {
  app.use(express.static(webDir));
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || ".mp4") || ".mp4";
    cb(null, `${Date.now()}-${randomUUID()}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_VIDEO_UPLOAD_BYTES, files: 21 }
});

// Normalize Khmer Unicode and remove dotted-circle placeholders that break vowel/subscript rendering.
function normalizeKhmerText(value) {
  return String(value || "")
    .normalize("NFC")
    .replace(/[\u200B-\u200F\uFEFF]/g, "")
    .replace(/\u25CC/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[ \t]+/g, " ")
    // Remove accidental spaces inside Khmer syllables, without joining words.
    .replace(/([\u1780-\u17A2]) +([\u17B6-\u17C5\u17C7-\u17D3])/g, "$1$2")
    .replace(/(\u17D2) +([\u1780-\u17A2])/g, "$1$2")
    .trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runWithTimeout(promise, ms, label = "timeout") {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function splitKhmerText(text, maxLen = 170) {
  const clean = normalizeKhmerText(text);
  if (!clean) return [];

  const segmenterAvailable = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function";
  const wordParts = segmenterAvailable
    ? Array.from(new Intl.Segmenter("km", { granularity: "word" }).segment(clean), part => part.segment)
    : clean.split(/(\s+)/).filter(Boolean);
  const graphemes = (value) => segmenterAvailable
    ? Array.from(new Intl.Segmenter("km", { granularity: "grapheme" }).segment(value), part => part.segment)
    : Array.from(value).reduce((clusters, char) => {
        if (/[\u17B6-\u17D3\u17DD\u0300-\u036F]/u.test(char) && clusters.length) clusters[clusters.length - 1] += char;
        else clusters.push(char);
        return clusters;
      }, []);

  const safeParts = [];
  for (const part of wordParts) {
    if (part.length <= maxLen || /^\s+$/.test(part)) {
      safeParts.push(part);
      continue;
    }
    let piece = "";
    for (const cluster of graphemes(part)) {
      if (piece && piece.length + cluster.length > maxLen) {
        safeParts.push(piece);
        piece = "";
      }
      piece += cluster;
    }
    if (piece) safeParts.push(piece);
  }

  const chunks = [];
  let current = "";
  for (const part of safeParts) {
    if (current && current.length + part.length > maxLen && !/^\s/.test(part)) {
      chunks.push(current.trim());
      current = part.trimStart();
    } else {
      current += part;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}
async function synthesizeWithGoogleFallback(text, outPath) {
  const chunks = splitKhmerText(text, 170);
  if (!chunks.length) throw new Error("គ្មានអត្ថបទសម្រាប់បង្កើតសំឡេងទេ");
  const buffers = [];
  for (const chunk of chunks) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunk)}&tl=km&client=tw-ob`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
        "Referer": "https://translate.google.com/"
      }
    });
    if (!res.ok) {
      throw new Error(`Google TTS បរាជ័យ (${res.status})`);
    }
    const arr = await res.arrayBuffer();
    buffers.push(Buffer.from(arr));
  }
  await fs.promises.writeFile(outPath, Buffer.concat(buffers));
}

async function createKhmerSpeech(text, outPath, voiceGender = "female") {
  const voiceName = voiceGender === "male" ? "km-KH-PisethNeural" : "km-KH-SreymomNeural";
  const cleanText = String(text || "").trim();
  if (!cleanText) throw new Error("គ្មានអត្ថបទសម្រាប់បង្កើតសំឡេងទេ");
  let neuralError = null;

  // Prefer the selected Microsoft Khmer Neural voice. Allow longer server-side
  // time for long Khmer lines; Render cold starts and TTS streaming can be slow.
  try {
    const { EdgeTTS } = require("node-edge-tts");
    const tts = new EdgeTTS({
      voice: voiceName,
      lang: "km-KH",
      outputFormat: "audio-24khz-48kbitrate-mono-mp3",
      rate: "-5%",
      pitch: "+0Hz",
      volume: "+0%",
      timeout: 90000
    });
    await runWithTimeout(tts.ttsPromise(cleanText, outPath), 95000, "EdgeTTS timeout");
    const st = await fs.promises.stat(outPath);
    if (st.size > 100) return;
    throw new Error("Edge TTS returned an empty audio file");
  } catch (err) {
    neuralError = err;
  }

  // Try the alternate Edge TTS client before using the compatibility fallback.
  try {
    const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts");
    const tts = new MsEdgeTTS();
    await runWithTimeout(
      (async () => {
        await tts.setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
        const { audioStream } = tts.toStream(cleanText);
        await new Promise((resolve, reject) => {
          const ws = fs.createWriteStream(outPath);
          audioStream.pipe(ws);
          ws.on("finish", resolve);
          ws.on("error", reject);
          audioStream.on("error", reject);
        });
      })(),
      95000,
      "MsEdgeTTS timeout"
    );
    const st = await fs.promises.stat(outPath);
    if (st.size > 100) return;
    throw new Error("Microsoft Edge TTS returned an empty audio file");
  } catch (err) {
    neuralError = err;
  }

  // Keep translation/dubbing jobs usable if Neural TTS is temporarily down.
  try {
    await synthesizeWithGoogleFallback(cleanText, outPath);
    const st = await fs.promises.stat(outPath);
    if (st.size > 100) return;
  } catch (fallbackError) {
    throw new Error("សេវាបង្កើតសំឡេងខ្មែរមិនអាចដំណើរការបាន៖ " + String(fallbackError.message || fallbackError).slice(0, 180));
  }
  if (neuralError) console.warn("Khmer Neural TTS unavailable; used compatibility fallback:", neuralError.message);
}
function getUniqueModels(primary) {
  const list = [primary, "gemini-3.8-flash", "gemini-3.5-flash-lite"].filter(Boolean);
  return [...new Set(list.filter((m) => !m.includes("2.0") && !m.includes("2.5")))];
}

function guessVideoMimeType(filePath) {
  const ext = path.extname(filePath || "").toLowerCase();
  if (ext === ".mov") return "video/quicktime";
  if (ext === ".webm") return "video/webm";
  if (ext === ".mkv") return "video/x-matroska";
  if (ext === ".avi") return "video/x-msvideo";
  return "video/mp4";
}

async function uploadGeminiFile(filePath, mimeType, displayName) {
  const stat = await fs.promises.stat(filePath);
  const startUrl = `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(getGeminiApiKey())}`;
  const uploadTimeout = AbortSignal.timeout(5 * 60 * 1000);
  const startRes = await fetch(startUrl, {
    method: "POST",
    signal: uploadTimeout,
    headers: {
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(stat.size),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ file: { display_name: displayName || "video.mp4" } })
  });
  if (!startRes.ok) {
    const errTxt = await startRes.text();
    throw new Error(`បង្ហោះវីដេអូទៅ Gemini បរាជ័យ (${startRes.status}): ${errTxt.slice(0, 200)}`);
  }
  const uploadUrl = startRes.headers.get("x-goog-upload-url");
  if (!uploadUrl) throw new Error("មិនទទួលបានតំណបង្ហោះវីដេអូពី Gemini");

  const fileStream = fs.createReadStream(filePath);
  const uploadRes = await fetch(uploadUrl, {
    method: "POST",
    signal: uploadTimeout,
    headers: {
      "Content-Length": String(stat.size),
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize"
    },
    body: fileStream,
    duplex: "half"
  });
  if (!uploadRes.ok) {
    const errTxt = await uploadRes.text();
    throw new Error(`បញ្ជូនឯកសារវីដេអូបរាជ័យ (${uploadRes.status}): ${errTxt.slice(0, 200)}`);
  }
  const uploadData = await uploadRes.json();
  let fileInfo = uploadData.file || uploadData;

  for (let attempt = 0; attempt < 50; attempt++) {
    if (fileInfo.state === "ACTIVE") return fileInfo;
    if (fileInfo.state === "FAILED") throw new Error("Gemini មិនអាចអានឯកសារវីដេអូនេះបានទេ");
    await sleep(2000);
    const checkRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileInfo.name}?key=${encodeURIComponent(getGeminiApiKey())}`);
    if (checkRes.ok) {
      const checkData = await checkRes.json();
      fileInfo = checkData.file || checkData;
    }
  }
  throw new Error("Gemini ចំណាយពេលរៀបចំវីដេអូយូរពេក");
}

async function deleteGeminiFile(fileName) {
  if (!fileName || !getGeminiApiKey()) return;
  await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${encodeURIComponent(getGeminiApiKey())}`, {
    method: "DELETE"
  }).catch(() => {});
}

function parseGeminiJson(rawText) {
  const cleaned = String(rawText || "")
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error("AI មិនបានបញ្ជូនទម្រង់ JSON ត្រឹមត្រូវមកវិញទេ");
  }
  return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
}

async function analyzeVideoWithFallback(filePath, originalName, onProgress, sourceLanguage = "auto") {
  return withGeminiKeyRotation(() => analyzeVideoWithFallbackUsingKey(filePath, originalName, onProgress, sourceLanguage));
}
async function analyzeVideoWithFallbackUsingKey(filePath, originalName, onProgress, sourceLanguage = "auto") {
  if (!getGeminiApiKey()) throw new Error("មិនទាន់បានកំណត់ GEMINI_API_KEYS នៅលើ Render ទេ");
  const mimeType = guessVideoMimeType(filePath);
  if (onProgress) onProgress(18, "កំពុងបញ្ជូនវីដេអូទៅឱ្យ AI វិភាគ...");
  const uploaded = await uploadGeminiFile(filePath, mimeType, originalName);
  if (onProgress) onProgress(24, "បានបញ្ជូនវីដេអូទៅ Gemini រួច · កំពុងរៀបចំវិភាគសំឡេង និងអក្សរ...");

  const prompt = [
    "You are an expert Chinese/English/Vietnamese/Thai-to-Khmer movie and drama translator and voice dubbing director.",
    "The user-selected source language is: " + String(sourceLanguage || "auto") + ". If it is auto, identify the language from the audio and video.",
    "Watch and listen to the entire video carefully, including spoken dialogue and on-screen captions.",
    "Use both audio and visible video: identify which visible character is speaking from lip movement, turn-taking, facial expression and natural gestures; align each dialogue start/end to the actual spoken words, using mouth movement and gestures as visual confirmation, not as a reason to invent speech.",
    "When the speaker changes, place the next line at that character’s actual turn. Do not assign a line to a character whose mouth is not moving when another visible character is speaking. If the speaker is off-screen, preserve the audio timing and infer gender from voice only.",
    "Transcribe and translate every spoken line into natural, expressive, conversational Khmer suitable for voice-over dubbing.",
    "Identify the speaker gender ('male' or 'female') for EVERY dialogue segment using the audible voice first and visual context as a secondary clue.",
    "Keep the same speaker gender consistent across that character's dialogue; do not alternate voices for one character. If uncertain, use the clearest voice evidence and choose male or female rather than omitting the speaker field." ,
    "Return ONLY valid JSON with this exact structure (no markdown, no extra commentary):",
    "{",
    '  "videoTitle": "ចំណងជើងរឿងខ្លីជាភាសាខ្មែរដែល AI បង្កើតតាមសាច់រឿង",',
    '  "sourceLanguage": "zh",',
    '  "segments": [',
    '    { "start": 0.5, "end": 3.2, "speaker": "male", "text": "ប្រយោគបកប្រែជាភាសាខ្មែរ" }',
    '  ],',
    '  "onScreenText": [',
    '    { "start": 0.5, "end": 4.0, "x": 0.1, "y": 0.2, "width": 0.3, "height": 0.08, "sourceText": "原文", "text": "អត្ថបទខ្មែរជំនួសអក្សរចិន" }',
    '  ]',
    "}",
    "KHMER ORTHOGRAPHY AND SPEECH ACCURACY:",
    "- Return each Khmer subtitle as complete natural phrases; do not split a word or syllable between adjacent segments.",
    "- Never output the Unicode dotted-circle character (U+25CC / ◌) in Khmer text. Output real Khmer letters, vowels and subscripts only.",
    "- CRITICAL KHMER SPACING: Never insert a space inside a Khmer syllable. Do not separate a consonant from its dependent vowel, coeng sign (្), subscript consonant, or diacritic. Write លោក, រឿង, and អ្នក as complete words, never with spaces inside them.",
    "- Use normal spaces only between complete Khmer words. Keep each word intact in one subtitle segment whenever possible.",
    "- Preserve every Khmer dependent vowel, subscript consonant, diacritic and final consonant; proofread each sentence against the audio.",
    "- Normalize all Khmer text to Unicode NFC before returning JSON.",
    "- Listen to the audio first; transcribe exact spoken meaning before translating. Do not rely on OCR captions as a substitute for speech.",
    "- Translate every complete spoken sentence into natural, grammatical Khmer. Do not summarize, omit short words, or add unspoken words.",
    "- Use standard Khmer Unicode spelling. Preserve all consonants, dependent vowels, independent vowels, subscripts, diacritics and final consonants. Proofread every sentence for missing vowel signs and broken syllables.",
    "- Never split a Khmer word across subtitle segments. Keep complete words and natural phrase boundaries.",
    "- Normalize returned Khmer text to Unicode NFC. Do not transliterate Khmer into Latin letters.",
    "- IMPORTANT: The spoken-dialogue segments are the ONLY source for the main Khmer subtitles and Khmer dubbing. Translate what is actually spoken in the audio, not the Chinese subtitle wording when it differs.",
    "- Write idiomatic standard Khmer that a native Khmer speaker would naturally say. Keep every required vowel sign, subscrip, diacritic and final consonant; never output broken or incomplete Khmer words.",
    "- Before returning each segment, silently proofread the Khmer spelling and grammar. If a phrase is uncertain, use a simpler correct Khmer phrase that preserves the full spoken meaning.",
    "- Do not mix Chinese characters, English text, pinyin, OCR fragments, timestamps, speaker labels or explanations into any Khmer segment.text or videoTitle.",
    "- Keep each subtitle to a complete natural phrase. Prefer one or two readable lines; do not force excessive text into a short display interval.",
    "Rules:",
    "- start and end must be accurate timestamps in seconds matching actual speech.",
    "- Translate every spoken line completely and faithfully; do not omit meaning or cut off sentences. Keep wording natural, but never sacrifice completeness merely to make it shorter.",
    "- Create a short, engaging Khmer story title based on the actual plot; do not leave videoTitle empty.",
    "- Detect ONLY Chinese-language on-screen captions, dialogue subtitles, or story text. Never mask or replace English letters, Latin words, logos, watermarks, UI icons, or unrelated background signs.",
    "- For every Chinese text item, return its exact original characters in sourceText and a complete, faithful, natural Khmer translation in text. Do not omit words or truncate the translation.",
    "- Return one onScreenText item per separate visible text line/block, with start/end seconds and normalized x,y,width,height (0.0 to 1.0) measured against the FULL video frame.",
    "- Bounding boxes must cover every stroke of the Chinese glyphs with a small safety margin; do not include faces or unrelated objects.",
    "- x,y,width,height describe the Chinese text line against the full frame. Include a little padding around the outside strokes so no Chinese fragments remain visible.",
    "- Track changing text: create separate timed items whenever the displayed words or position changes. Use accurate first-visible and last-visible timestamps.",
    "- Do not return duplicate boxes for the same text. Maximum 20 distinct timed text items.",
    "- If no readable Chinese or English caption text exists, return an empty onScreenText array.",
    "- Ensure segments do not overlap and are sorted chronologically."
  ].join("\n");

  const models = getUniqueModels(GEMINI_VIDEO_MODEL);
  let lastError = null;

  try {
    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      if (onProgress) onProgress(28 + i * 5, `AI (${model}) កំពុងស្កេន និងបកប្រែសាច់រឿង...`);
      try {
        const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(getGeminiApiKey())}`;
        const res = await fetch(apiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [
                  { file_data: { mime_type: mimeType, file_uri: uploaded.uri } },
                  { text: prompt }
                ]
              }
            ],
            generationConfig: {
              temperature: 0.3,
              responseMimeType: "application/json"
            }
          })
        });

        const data = await res.json();
        if (!res.ok) {
          throw new Error(data?.error?.message || `HTTP ${res.status}`);
        }
        const textOut = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
        const parsed = parseGeminiJson(textOut);
        const rawSegments = Array.isArray(parsed.segments) ? parsed.segments : [];
        const segments = rawSegments
          .map((s) => ({
            start: Math.max(0, Number(s.start) || 0),
            end: Math.max(0.5, Number(s.end) || (Number(s.start) || 0) + 2),
            speaker: String(s.speaker || "female").toLowerCase().includes("male") && !String(s.speaker || "").toLowerCase().includes("female") ? "male" : "female",
            text: String(s.text || "").normalize("NFC").replace(/[\u200B-\u200F\uFEFF]/g, "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim()
          }))
          .filter((s) => s.text.length > 0)
          .sort((a, b) => a.start - b.start);
        // Enforce non-overlapping subtitle slots even when the AI returns overlapping timestamps.
        for (let i = 0; i < segments.length; i++) {
          const nextStart = i + 1 < segments.length ? segments[i + 1].start : Number.POSITIVE_INFINITY;
          segments[i].end = Math.max(segments[i].start + 0.2, Math.min(segments[i].end, nextStart - 0.04));
        }
        for (let i = segments.length - 1; i >= 0; i--) {
          if (i + 1 < segments.length && segments[i].end > segments[i + 1].start) {
            segments[i].end = Math.max(segments[i].start + 0.2, segments[i + 1].start - 0.04);
          }
        }

        if (!segments.length) {
          throw new Error("AI មិនរកឃើញពាក្យសន្ទនានៅក្នុងវីដេអូនេះទេ");
        }

        return {
          provider: model,
          videoTitle: String(parsed.videoTitle || "").trim(),
          sourceLanguage: String(parsed.sourceLanguage || "auto").trim(),
          onScreenText: (Array.isArray(parsed.onScreenText) ? parsed.onScreenText : []).map((item) => ({
            start: Math.max(0, Number(item.start) || 0),
            end: Math.max(0.2, Number(item.end) || 4),
            x: Math.max(0, Math.min(0.98, Number(item.x) || 0)),
            y: Math.max(0, Math.min(0.98, Number(item.y) || 0)),
            width: Math.max(0.002, Math.min(1, Number(item.width) || 0.002)),
            height: Math.max(0.002, Math.min(1, Number(item.height) || 0.002)),
            sourceText: String(item.sourceText || "").trim(),
            text: String(item.text || "").normalize("NFC").replace(/[\u200B-\u200F\uFEFF]/g, "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim()
          })).filter((item) => item.text).slice(0, 20),
          segments
        };
      } catch (err) {
        lastError = err;
        console.error(`[GeminiAnalyze] Failed with ${model}: ${err.message}`);
      }
    }
    throw lastError || new Error("ការវិភាគវីដេអូជាមួយ Gemini បរាជ័យ");
  } finally {
    await deleteGeminiFile(uploaded.name);
  }
}

async function translateTextWithFallback(text, style = "natural") {
  return withGeminiKeyRotation(() => translateTextWithFallbackUsingKey(text, style));
}
async function translateTextWithFallbackUsingKey(text, style = "natural") {
  if (!getGeminiApiKey()) throw new Error("មិនទាន់បានកំណត់ GEMINI_API_KEYS ទេ");
  const models = getUniqueModels(GEMINI_TEXT_MODEL);
  let lastError = null;
  const prompt = `Translate the following text into fluent, natural Khmer (${style} tone). Return ONLY the Khmer translation without explanations:\n\n${text}`;

  for (const model of models) {
    try {
      const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(getGeminiApiKey())}`;
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.3 }
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      const translated = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
      if (translated) return translated;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("បកប្រែអត្ថបទបរាជ័យ");
                }
            function formatSrtTime(seconds) {
  const totalMs = Math.max(0, Math.round(Number(seconds || 0) * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

function runFfmpeg(args, timeoutMs = 15 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error("FFmpeg ដំណើរការលើសពេលកំណត់"));
    }, timeoutMs);

    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 6000) stderr = stderr.slice(-4000);
    });

    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`មិនអាចបើក FFmpeg បានទេ៖ ${err.message}`));
    });

    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      const tail = stderr.trim().slice(-1200);
      reject(new Error(`FFmpeg បរាជ័យ៖ ${tail}`));
    });
  });
}

function getVideoDimensions(filePath) {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", ["-i", filePath], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 12000) stderr = stderr.slice(-9000);
    });
    proc.on("error", (err) => reject(new Error("មិនអាចអានទំហំវីដេអូបានទេ៖ " + err.message)));
    proc.on("close", () => {
      const match = stderr.match(/Video:\s*[^\n]*?,\s*(\d{2,5})x(\d{2,5})(?:[,\s\[])/);
      if (!match) return reject(new Error("មិនអាចរកឃើញទទឹង និងកម្ពស់វីដេអូសម្រាប់កំណត់តំបន់បិទអក្សរបានទេ"));
      resolve({ width: Number(match[1]), height: Number(match[2]) });
    });
  });
}

function getMediaDurationSeconds(filePath) {
  return new Promise((resolve) => {
    const proc = spawn("ffmpeg", ["-i", filePath], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (c) => {
      stderr += c.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-6000);
    });
    proc.on("close", () => {
      const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (!m) return resolve(0);
      const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      resolve(Number.isFinite(sec) ? sec : 0);
    });
    proc.on("error", () => resolve(0));
  });
}

async function splitVideoIntoChunks(inputPath, outDir, chunkSeconds = AUTO_CHUNK_SECONDS) {
  await fs.promises.mkdir(outDir, { recursive: true });
  const pattern = path.join(outDir, "chunk-%03d.mp4");
  const args = [
    "-y",
    "-i", inputPath,
    "-map", "0:v:0",
    "-map", "0:a?",
    "-c", "copy",
    "-f", "segment",
        "-segment_time", String(chunkSeconds),
    "-reset_timestamps", "1",
    pattern
  ];
  await runFfmpeg(args, 10 * 60 * 1000);
  const names = (await fs.promises.readdir(outDir))
    .filter((n) => n.startsWith("chunk-") && n.endsWith(".mp4"))
    .sort();
  if (!names.length) return [inputPath];
  return names.map((n) => path.join(outDir, n));
}

async function mixAudioBatch(batchItems, batchOutPath) {
  const args = ["-y", "-threads", "1"];
  for (const item of batchItems) args.push("-i", item.path);

  // Trim each Khmer voice clip so it cannot run into the next speaker's slot.
  // This prevents male/female TTS lines from playing over one another.
  const filters = [];
  const labels = [];
  for (let i = 0; i < batchItems.length; i++) {
    const item = batchItems[i];
    const delay = Math.max(0, Math.round(item.start * 1000));
    const maxDuration = Math.max(0.18, Number(item.maxDuration) || 8);
    // Fit speech into its own dialogue slot instead of abruptly chopping the last words.
    const sourceDuration = Math.max(0.18, Number(item.sourceDuration) || maxDuration);
    let tempo = Math.min(1.35, Math.max(1, sourceDuration / maxDuration));
    const tempoFilters = [];
    while (tempo > 2.0) { tempoFilters.push("atempo=2.0"); tempo /= 2.0; }
    if (tempo > 1.001) tempoFilters.push(`atempo=${tempo.toFixed(4)}`);
    const fitAudio = tempoFilters.length ? `,${tempoFilters.join(",")}` : "";
    filters.push(`[${i}:a]asetpts=PTS-STARTPTS${fitAudio},atrim=duration=${maxDuration.toFixed(3)},aresample=44100,adelay=${delay}:all=1[v${i}]`);
    labels.push(`[v${i}]`);
  }
  filters.push(`${labels.join("")}amix=inputs=${batchItems.length}:duration=longest:dropout_transition=0:normalize=0,aresample=44100[bOut]`);

  args.push(
    "-filter_threads", "1",
    "-filter_complex_threads", "1",
    "-filter_complex", filters.join(";"),
    "-map", "[bOut]",
    "-c:a", "aac",
    "-b:a", "128k",
    "-threads", "1",
    batchOutPath
  );
  await runFfmpeg(args, 3 * 60 * 1000);
}

async function createDubbedVideo(options) {
  const { inputPath, outputPath, segments, voice = "auto", workDir, duration, onProgress, videoTitle = "", onScreenText = [] } = options;
  if (!Array.isArray(segments) || !segments.length) throw new Error("មិនមានប្រយោគសម្រាប់បង្កើតសំឡេងទេ");
  await fs.promises.mkdir(workDir, { recursive: true });
  const audioFiles = [];
  const batchFiles = [];
  const mixedAudioPath = path.join(workDir, "mixed-voice.m4a");

  try {
    let targetDuration = Number(duration);
    if (!Number.isFinite(targetDuration) || targetDuration <= 0) {
      targetDuration = await getMediaDurationSeconds(inputPath);
    }
    const maxSegEnd = segments.reduce((m, item) => Math.max(m, Number(item.end) || 0), 0);
    if (!Number.isFinite(targetDuration) || targetDuration <= 0) targetDuration = maxSegEnd + 1;

    // Normalize dialogue timeline to prevent duplicate and overlapping captions.
    const renderSegments = segments
      .map((item) => ({
        ...item,
        start: Math.max(0, Math.min(targetDuration, Number(item.start) || 0)),
        end: Math.max(0, Math.min(targetDuration, Number(item.end) || 0)),
        text: normalizeKhmerText(item.text)
      }))
      .filter((item) => item.text && item.end > item.start)
      .sort((a, b) => a.start - b.start);
    const uniqueSegments = [];
    for (const item of renderSegments) {
      const previous = uniqueSegments[uniqueSegments.length - 1];
      if (previous && previous.text === item.text && item.start <= previous.end + 0.35) {
        previous.end = Math.max(previous.end, item.end);
        continue;
      }
      uniqueSegments.push({ ...item });
    }
    for (let i = 0; i < uniqueSegments.length; i++) {
      const next = uniqueSegments[i + 1];
      if (next && uniqueSegments[i].end > next.start) {
        uniqueSegments[i].end = Math.max(uniqueSegments[i].start + 0.12, next.start);
      }
    }
    if (!uniqueSegments.length) throw new Error("មិនមានប្រយោគខ្មែរដែលអាចបង្ហាញបានទេ");

    if (onProgress) onProgress(50, "កំពុងបង្កើតសំឡេងខ្មែរធម្មជាតិតែមួយ...");
    await runWithConcurrency(uniqueSegments, TTS_CONCURRENCY, async (segment, index) => {
      const audioPath = path.join(workDir, `speech-${String(index).padStart(5, "0")}.mp3`);
      // Match the generated Khmer voice to the detected speaker gender.
      // Unknown/missing speaker labels safely default to the natural female voice.
      const speakerLabel = String(segment.speaker || "").trim().toLowerCase();
      const segmentVoice = /^(male|man|m|ប្រុស)$/.test(speakerLabel) ? "male" : "female";
      await createKhmerSpeech(segment.text, audioPath, segmentVoice);
      audioFiles[index] = audioPath;
    });

    if (onProgress) onProgress(70, "កំពុងរៀបចំបញ្ចូលសំឡេងខ្មែរ...");
    const BATCH_SIZE = 25;
    // Schedule every Khmer line on one shared, non-overlapping voice timeline.
    // If a translated line is longer than the source slot, move the next line forward
    // rather than mixing two speakers over one another.
    let scheduledVoiceEnd = 0;
    const dubbedSegments = [];
    for (let startIdx = 0; startIdx < uniqueSegments.length; startIdx += BATCH_SIZE) {
      const slice = [];
      for (let j = startIdx; j < Math.min(startIdx + BATCH_SIZE, uniqueSegments.length); j++) {
        const sourceStart = Math.max(0, Number(uniqueSegments[j].start) || 0);
        const scheduledStart = Math.max(sourceStart, scheduledVoiceEnd + 0.06);
        const segmentEnd = Math.max(sourceStart + 0.18, Number(uniqueSegments[j].end) || sourceStart + 2);
        const speechDuration = await getMediaDurationSeconds(audioFiles[j]);
        const remainingVideo = Math.max(0.12, targetDuration - scheduledStart);
        const naturalSlot = Math.max(segmentEnd - sourceStart, speechDuration / 1.35);
        const available = Math.max(0.12, Math.min(remainingVideo, naturalSlot));
        slice.push({ path: audioFiles[j], start: scheduledStart, maxDuration: available, sourceDuration: speechDuration });
        // Save the exact playback interval so the burned Khmer subtitle follows the
        // generated Khmer voice, including any small delay needed to avoid overlap.
        dubbedSegments.push({ ...uniqueSegments[j], start: scheduledStart, end: Math.min(targetDuration, scheduledStart + available) });
        scheduledVoiceEnd = scheduledStart + available;
      }
      const batchPath = path.join(workDir, `batch-${batchFiles.length}.m4a`);
      await mixAudioBatch(slice, batchPath);
      batchFiles.push(batchPath);
    }

    const durStr = targetDuration.toFixed(3);
    const finalAudioArgs = ["-y", "-threads", "1"];
    for (const bf of batchFiles) finalAudioArgs.push("-i", bf);

    const finalAudioFilters = [];
    if (batchFiles.length === 1) {
      finalAudioFilters.push(`[0:a]aresample=44100,alimiter=limit=0.95,apad=whole_dur=${durStr}[mixed]`);
    } else {
      const bLabels = batchFiles.map((_, idx) => `[${idx}:a]`).join("");
      finalAudioFilters.push(`${bLabels}amix=inputs=${batchFiles.length}:duration=longest:dropout_transition=0:normalize=0,aresample=44100,alimiter=limit=0.95,apad=whole_dur=${durStr}[mixed]`);
    }

    finalAudioArgs.push(
      "-filter_threads", "1",
      "-filter_complex_threads", "1",
      "-filter_complex", finalAudioFilters.join(";"),
      "-map", "[mixed]",
      "-c:a", "aac",
      "-b:a", "128k",
      "-t", durStr,
      "-threads", "1",
      mixedAudioPath
    );
    await runFfmpeg(finalAudioArgs, 3 * 60 * 1000);

    if (onProgress) onProgress(85, "កំពុងភ្ជាប់សំឡេងខ្មែរចូលវីដេអូ...");
    // OCR replacement: AI returns normalized boxes (0..1). Delogo softly removes
    // the original Chinese caption, then drawtext writes its Khmer translation.
    const videoFilters = [];
    const blurRects = [];
    const hasManualMask = options.manualMask && options.manualMask.enabled !== false;
    const chineseScreenText = (Array.isArray(onScreenText) ? onScreenText : []).filter((item) => /[\u3400-\u4DBF\u4E00-\u9FFF]/.test(String(item.sourceText || "")) && String(item.text || "").trim());
    const hasOcrMasks = chineseScreenText.length > 0;
    // FFmpeg delogo x/y/w/h options are integer pixel coordinates, not iw/ih expressions.
    // Resolve the source dimensions once and convert normalized preview coordinates to pixels.
    const sourceDimensions = (hasManualMask || hasOcrMasks) ? await getVideoDimensions(inputPath) : null;
    const pixelRect = (x, y, w, h) => {
      // Even coordinates avoid crop failures with yuv420p chroma subsampling.
      const evenDown = (n) => Math.max(0, Math.floor(n / 2) * 2);
      const px = evenDown(Math.max(0, Math.min(sourceDimensions.width - 2, Math.round(x * sourceDimensions.width))));
      const py = evenDown(Math.max(0, Math.min(sourceDimensions.height - 2, Math.round(y * sourceDimensions.height))));
      const pw = Math.max(2, evenDown(Math.min(sourceDimensions.width - px, Math.round(w * sourceDimensions.width))));
      const ph = Math.max(2, evenDown(Math.min(sourceDimensions.height - py, Math.round(h * sourceDimensions.height))));
      return { x: px, y: py, w: Math.min(pw, evenDown(sourceDimensions.width - px)), h: Math.min(ph, evenDown(sourceDimensions.height - py)) };
    };
    if (hasManualMask) {
      const m = options.manualMask;
      const mx = Math.max(0, Math.min(0.98, Number(m.x) || 0));
      const my = Math.max(0, Math.min(0.98, Number(m.y) || 0));
      const mw = Math.max(0.02, Math.min(1 - mx, Number(m.w) || 0.22));
      const mh = Math.max(0.02, Math.min(1 - my, Number(m.h) || 0.09));
      const rect = pixelRect(mx, my, mw, mh);
      // Blur only the selected patch and overlay it on the original frame; never paint black.
      blurRects.push({ ...rect, start: 0, end: targetDuration });
    }
    const khmerFont = resolveKhmerFont();
    const fontFile = khmerFont.file;
    // Burn the AI-generated Khmer story title at the top of the first video chunk.
    const escapeFilterPath = (value) => String(value).replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
    const cleanVideoTitle = normalizeKhmerText(videoTitle).replace(/[\r\n]+/g, " ").trim().slice(0, 90);
    if (cleanVideoTitle) {
      const titleFile = path.join(workDir, "khmer-story-title.txt");
      await fs.promises.writeFile(titleFile, cleanVideoTitle, "utf8");
      videoFilters.push(`drawtext=fontfile=${escapeFilterPath(fontFile)}:textfile=${escapeFilterPath(titleFile)}:text_shaping=1:fix_bounds=1:fontcolor=white:fontsize='min(30\\,h/30)':line_spacing=2:borderw=2:bordercolor=black@0.9:box=1:boxcolor=black@0.62:boxborderw=10:x=(w-text_w)/2:y=h*0.035:enable='lt(t,8)'`);
    }
    for (let i = 0; i < Math.min(40, chineseScreenText.length); i++) {
      const item = chineseScreenText[i];
      const rawX = Math.max(0, Math.min(0.999, Number(item.x) || 0));
      const rawY = Math.max(0, Math.min(0.999, Number(item.y) || 0));
      const rawW = Math.max(0.002, Math.min(1 - rawX, Number(item.width) || 0.002));
      const rawH = Math.max(0.002, Math.min(1 - rawY, Number(item.height) || 0.002));
      // Add a narrow safety margin so no Chinese stroke leaks around the blur.
      const x = Math.max(0, rawX - 0.015);
      const y = Math.max(0, rawY - 0.018);
      const bw = Math.min(1 - x, rawW + (rawX - x) + 0.015);
      const bh = Math.min(1 - y, rawH + (rawY - y) + 0.018);
      // drawbox uses input-frame dimensions. Use a soft dark cover and center the
      // Khmer line inside the same tight OCR box with a height-aware font size.
      const boxX = `iw*${x}`, boxY = `ih*${y}`, boxW = `iw*${bw}`, boxH = `ih*${bh}`;
      const start = Math.max(0, Number(item.start) || 0), end = Math.max(start + 0.2, Number(item.end) || start + 4);
      const textFile = path.join(workDir, `khmer-screen-text-${i}.txt`);
      // Preserve the complete Khmer translation and wrap it inside the OCR box.
      const fullKhmerText = normalizeKhmerText(item.text);
      const boxPixelWidth = Math.max(80, Math.round(bw * sourceDimensions.width));
      const estimatedFontPx = Math.max(16, Math.min(32, Math.round(bh * sourceDimensions.height * 0.66)));
      const maxCharsPerLine = Math.max(8, Math.floor(boxPixelWidth / (estimatedFontPx * 0.92)));
      const words = typeof Intl.Segmenter === "function" ? [...new Intl.Segmenter("km", { granularity: "word" }).segment(fullKhmerText)].map(part => part.segment) : fullKhmerText.split(" ");
      const wrappedLines = [];
      let currentLine = "";
      for (const word of words) {
        const candidate = currentLine ? currentLine + " " + word : word;
        if (currentLine && candidate.length > maxCharsPerLine) {
          wrappedLines.push(currentLine);
          currentLine = word;
        } else {
          currentLine = candidate;
        }
      }
      if (currentLine) wrappedLines.push(currentLine);
      await fs.promises.writeFile(textFile, wrappedLines.join("\n"), "utf8");
      const rect = pixelRect(x, y, bw, bh);
      // Strongly soften and fully conceal the original Chinese characters.
      // A pale semi-opaque panel over the blurred sample prevents source strokes
      // from remaining readable while keeping the replacement clean and legible.
      blurRects.push({ ...rect, start, end });
      // drawbox/drawtext need numeric pixel coordinates here; w*0.x expressions
      // are not valid for drawbox dimensions on all FFmpeg builds.
      const textX = rect.x, textY = rect.y, textW = rect.w, textH = rect.h;
      videoFilters.push(`drawbox=x=${textX}:y=${textY}:w=${textW}:h=${textH}:color=white@0.88:t=fill:enable='between(t,${start},${end})'`);
      videoFilters.push(`drawtext=fontfile=${escapeFilterPath(fontFile)}:textfile=${escapeFilterPath(textFile)}:text_shaping=1:fix_bounds=1:fontcolor=white:fontsize=${estimatedFontPx}:line_spacing=2:borderw=2:bordercolor=black@0.85:x=${textX}+(${textW}-text_w)/2:y=${textY}+(${textH}-text_h)/2:enable='between(t,${start},${end})'`);
    }
    // Burn Khmer dialogue captions into the MP4. Previously the app only generated
    // Khmer audio, so a successful dub could still have no visible Khmer subtitles.
    const subtitlePath = path.join(workDir, "khmer-dialogue.srt");
    const subtitleRows = dubbedSegments.map((seg, index) => {
      const start = Math.max(0, Number(seg.start) || 0);
      const end = Math.min(targetDuration, Math.max(start + 0.12, Number(seg.end) || start + 2));
      const caption = normalizeKhmerText(seg.text);
      // Preserve Khmer Unicode marks; wrap at word boundaries rather than cutting syllables.
      const parts = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
        ? Array.from(new Intl.Segmenter("km", { granularity: "word" }).segment(caption), part => part.segment)
        : Array.from(caption);
      const lines = [];
      let line = "";
      for (const part of parts) {
        const candidate = line + part;
        if (line.trim() && Array.from(candidate).length > 30 && !/^\s+$/.test(part)) {
          lines.push(line.trim());
          line = part.trimStart();
        } else {
          line = candidate;
        }
      }
      if (line.trim()) lines.push(line.trim());
      const wrappedCaption = lines.join("\n");
      return String(index + 1) + "\n" + formatSrtTime(start) + " --> " + formatSrtTime(end) + "\n" + wrappedCaption + "\n";
    }).filter(Boolean);
    // Write the subtitle file atomically and verify it exists before FFmpeg opens it.
    await fs.promises.mkdir(workDir, { recursive: true });
    const subtitleTempPath = subtitlePath + ".tmp";
    const subtitleContent = "\uFEFF" + subtitleRows.join("\n");
    await fs.promises.writeFile(subtitleTempPath, subtitleContent, "utf8");
    await fs.promises.rename(subtitleTempPath, subtitlePath);
    await fs.promises.access(subtitlePath, fs.constants.R_OK);
    const subtitleStat = await fs.promises.stat(subtitlePath);
    if (!subtitleStat.isFile() || subtitleStat.size < 8) {
      throw new Error("ឯកសារអក្សរខ្មែរ SRT មិនបានបង្កើតត្រឹមត្រូវទេ");
    }
    console.log("[KhmerSRT] Ready:", subtitlePath, "bytes=", subtitleStat.size, "captions=", subtitleRows.length);

    // Render dialogue captions through libass (HarfBuzz/FriBidi shaping).
    // FFmpeg drawtext can clip or mis-position Khmer dependent vowels and coeng marks
    // on some builds even when text_shaping=1; libass handles Khmer clusters reliably.
    const assPath = path.join(workDir, "khmer-dialogue.ass");
    const toAssTime = (seconds) => {
      const cs = Math.max(0, Math.round(Number(seconds || 0) * 100));
      const hh = Math.floor(cs / 360000);
      const mm = Math.floor((cs % 360000) / 6000);
      const ss = Math.floor((cs % 6000) / 100);
      const cc = cs % 100;
      return `${hh}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${String(cc).padStart(2, "0")}`;
    };
    const assEscape = (value) => String(value || "")
      .replace(/\\/g, "／")
      .replace(/[{}]/g, "")
      .replace(/[\r\n]+/g, " ")
      .trim();
    const wrapKhmerCaption = (value, maxClusters = 30) => {
      const clean = normalizeKhmerText(value);
      const words = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
        ? Array.from(new Intl.Segmenter("km", { granularity: "word" }).segment(clean), part => part.segment)
        : clean.split(/(\s+)/);
      const lines = [];
      let line = "";
      const count = (s) => Array.from(typeof Intl !== "undefined" && Intl.Segmenter
        ? new Intl.Segmenter("km", { granularity: "grapheme" }).segment(s)
        : s).length;
      for (const word of words) {
        const candidate = line + word;
        if (line.trim() && count(candidate) > maxClusters) {
          lines.push(line.trim());
          line = word.trimStart();
        } else {
          line = candidate;
        }
      }
      if (line.trim()) lines.push(line.trim());
      return lines.join("\\N");
    };
    const assRows = [
      "[Script Info]",
      "ScriptType: v4.00+",
      "PlayResX: 720",
      "PlayResY: 1280",
      "WrapStyle: 2",
      "ScaledBorderAndShadow: yes",
      "",
      "[V4+ Styles]",
      "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
      "Style: KhmerDialogue,Noto Sans Khmer,32,&H00FFFFFF,&H000000FF,&H00101010,&H80000000,0,0,0,0,100,100,0,0,1,2,0.5,2,34,34,34,1",
      "",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
    ];
    for (const seg of (dubbedSegments.length ? dubbedSegments : uniqueSegments)) {
      const caption = normalizeKhmerText(seg.text);
      if (!caption) continue;
      const start = Math.max(0, Number(seg.start) || 0);
      const end = Math.min(targetDuration, Math.max(start + 0.12, Number(seg.end) || start + 2));
      const safeCaption = assEscape(caption);
      const wrapped = wrapKhmerCaption(safeCaption, 26);
      // Keep dialogue captions synced to the actual generated Khmer speech window.
      assRows.push(`Dialogue: 0,${toAssTime(start)},${toAssTime(end)},KhmerDialogue,,0,0,0,,${wrapped}`);
    }
    await fs.promises.writeFile(assPath, assRows.join("\n") + "\n", "utf8");
    const escapedAssPath = escapeFilterPath(assPath);
    const escapedFontDir = escapeFilterPath(khmerFont.dir);
    const dialogueAssFilter = `,ass=filename='${escapedAssPath}':fontsdir='${escapedFontDir}'`;

    const muxArgs = ["-y", "-threads", "1", "-i", inputPath, "-i", mixedAudioPath];
    const graphParts = [];
    let currentVideo = "[0:v]";
    for (let i = 0; i < blurRects.length; i++) {
      const r = blurRects[i];
      const base = "blurBase" + i, patch = "blurPatchSrc" + i, blurred = "blurredPatch" + i, next = "blurredFrame" + i;
      graphParts.push(currentVideo + "split=2[" + base + "][" + patch + "]");
      // Keep blur radii valid for small crops and yuv420 chroma planes.
      const blurMinSide = Math.max(4, Math.min(r.w, r.h));
      const lumaRadius = Math.max(2, Math.min(40, Math.floor(blurMinSide / 3)));
      const chromaRadius = Math.max(1, Math.min(20, Math.floor(blurMinSide / 6)));
      graphParts.push("[" + patch + "]crop=w=" + r.w + ":h=" + r.h + ":x=" + r.x + ":y=" + r.y + ",boxblur=" + lumaRadius + ":2:" + chromaRadius + ":2[" + blurred + "]");
      const timed = (r.start > 0 || r.end < targetDuration) ? ":enable='between(t," + r.start + "," + r.end + ")'" : "";
      graphParts.push("[" + base + "][" + blurred + "]overlay=x=" + r.x + ":y=" + r.y + timed + "[" + next + "]");
      currentVideo = "[" + next + "]";
    }
    const finalFilters = videoFilters.join(",");
    graphParts.push(currentVideo + (finalFilters ? finalFilters : "") + dialogueAssFilter + "[vout]");
    // Use ONLY the generated Khmer voice track (input 1); the original Chinese audio on input 0 is never mapped.
    muxArgs.push("-filter_complex", graphParts.join(";"), "-map", "[vout]", "-map", "1:a:0", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "25", "-pix_fmt", "yuv420p", "-threads", "1", "-c:a", "copy", "-t", durStr, "-movflags", "+faststart", outputPath);
    await runFfmpeg(muxArgs, 15 * 60 * 1000);

    const outStat = await fs.promises.stat(outputPath);
    if (!outStat.size) throw new Error("វីដេអូ MP4 ដែលបានបង្កើតមានទំហំសូន្យ");
    return { outputPath, size: outStat.size, duration: targetDuration, segments: segments.length };
  } finally {
    await fs.promises.unlink(mixedAudioPath).catch(() => {});
    for (const bf of batchFiles) await fs.promises.unlink(bf).catch(() => {});
    for (const f of audioFiles) if (f) await fs.promises.unlink(f).catch(() => {});
  }
}

function createJob(map, inputPath, originalName, voice) {
  const id = randomUUID();
  const job = {
    id,
    status: "queued",
    progress: 0,
    message: "កំពុងរង់ចាំដំណើរការ",
    originalName,
    voice,
    input: inputPath,
    output: null,
    work: path.join(TMP, id),
    error: null,
    segments: [],
    videoTitle: "",
    sourceLanguage: "auto",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null
  };
  map.set(id, job);
  saveJobsToDisk();
  return job;
}

    
function updateJob(job, status, progress, message) {
  job.status = status;
  job.progress = Math.max(0, Math.min(100, Number(progress) || 0));
  job.message = message || "";
  job.updatedAt = Date.now();
  saveJobsToDisk();
}

async function retryChunkOperation(job, chunkIndex, label, operation, maxAttempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      if (attempt > 1) {
        updateJob(job, "processing", job.progress, `${label} · សាកល្បងម្ដងទៀត ${attempt}/${maxAttempts}...`);
        await sleep(Math.min(12000, 2500 * (attempt - 1)));
      }
      return await operation(attempt);
    } catch (err) {
      lastError = err;
      console.error(`[ChunkRetry] job=${job.id} chunk=${chunkIndex + 1} attempt=${attempt}: ${err.message}`);
      if (attempt < maxAttempts) {
        updateJob(job, "processing", job.progress, `${label} មានបញ្ហា · កំពុងសាកល្បងម្ដងទៀត ${attempt + 1}/${maxAttempts}`);
      }
    }
  }
  throw new Error(`${label} បរាជ័យក្រោយសាកល្បង ${maxAttempts} ដង៖ ${lastError?.message || "Unknown error"}`);
}

async function readChunkCheckpoint(job) {
  const checkpointPath = path.join(job.work, "chunk-checkpoint.json");
  try {
    const parsed = JSON.parse(await fs.promises.readFile(checkpointPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

async function writeChunkCheckpoint(job, checkpoint) {
  const checkpointPath = path.join(job.work, "chunk-checkpoint.json");
  const tempPath = checkpointPath + ".tmp";
  await fs.promises.writeFile(tempPath, JSON.stringify(checkpoint), "utf8");
  await fs.promises.rename(tempPath, checkpointPath);
  saveJobsToDisk();
}

async function processChunkPipeline(job, chunkPaths) {
  const dubbedOutputs = [];
  const allSegments = [];
  const checkpoint = await readChunkCheckpoint(job);
  let timeOffset = 0;
  job.totalChunks = chunkPaths.length;
  job.completedChunks = 0;

  for (let i = 0; i < chunkPaths.length; i++) {
    const chunkPath = chunkPaths[i];
    const total = chunkPaths.length;
    const chunkStartPct = Math.round((i / total) * 88) + 6;
    const chunkSpanPct = Math.max(1, Math.floor(88 / total));
    const label = total > 1 ? `វគ្គទី ${i + 1}/${total}` : "វីដេអូ";
    const partOut = path.join(job.work, `dubbed-${String(i).padStart(3, "0")}.mp4`);
    const saved = checkpoint[String(i)];

    if (saved && saved.done && fs.existsSync(partOut) && (await fs.promises.stat(partOut)).size > 1024) {
      for (const seg of (saved.segments || [])) allSegments.push(seg);
      timeOffset += Number(saved.duration) || 0;
      dubbedOutputs.push(partOut);
      job.completedChunks++;
      updateJob(job, "processing", Math.min(94, Math.round(6 + (job.completedChunks / total) * 88)), `បានរក្សាទុក ${job.completedChunks}/${total} វគ្គ · បន្តទៅ ${label}`);
      continue;
    }

    const chunkDuration = await getMediaDurationSeconds(chunkPath);
    const analysis = await retryChunkOperation(job, i, `វិភាគ ${label}`, () =>
      analyzeVideoWithFallback(chunkPath, `part-${i + 1}.mp4`, (subPct) => {
        const mapped = chunkStartPct + Math.round((subPct / 100) * (chunkSpanPct * 0.55));
        updateJob(job, "processing", Math.min(92, mapped), `AI កំពុងស្តាប់ បកប្រែ និងស្កេនអក្សរ ${label}...`);
      }, job.sourceLanguage || "auto")
    );

    if (!job.provider) job.provider = analysis.provider;
    if (!job.videoTitle && analysis.videoTitle) job.videoTitle = analysis.videoTitle;
    if (!job.sourceLanguage && analysis.sourceLanguage) job.sourceLanguage = analysis.sourceLanguage;

    const shiftedSegments = analysis.segments.map((seg) => ({
      start: Number((seg.start + timeOffset).toFixed(2)),
      end: Number((seg.end + timeOffset).toFixed(2)),
      speaker: seg.speaker,
      text: seg.text
    }));
    const partWork = path.join(job.work, `w-${i}`);

    await retryChunkOperation(job, i, `បង្កើតសំឡេងខ្មែរ ${label}`, async () => {
      await fs.promises.unlink(partOut).catch(() => {});
      return createDubbedVideo({
        inputPath: chunkPath,
        outputPath: partOut,
        segments: analysis.segments,
        videoTitle: i === 0 ? analysis.videoTitle : "",
        onScreenText: analysis.onScreenText || [],
        manualMask: job.manualMask,
        voice: job.voice,
        workDir: partWork,
        onProgress: (subPct) => {
          const mapped = chunkStartPct + Math.round((chunkSpanPct * 0.55) + ((subPct / 100) * (chunkSpanPct * 0.4)));
          updateJob(job, "processing", Math.min(93, mapped), `កំពុងបញ្ចូលសំឡេងខ្មែរ ${label}...`);
        }
      });
    });

    const outStat = await fs.promises.stat(partOut);
    if (outStat.size <= 1024) throw new Error(`${label}: ឯកសារ MP4 មិនពេញលេញ`);
    allSegments.push(...shiftedSegments);
    const durationToSave = chunkDuration > 0 ? chunkDuration : (analysis.segments[analysis.segments.length - 1]?.end || 0);
    checkpoint[String(i)] = {
      done: true,
      duration: durationToSave,
      segments: shiftedSegments,
      output: path.basename(partOut),
      bytes: outStat.size
    };
    await writeChunkCheckpoint(job, checkpoint);
    dubbedOutputs.push(partOut);
    timeOffset += durationToSave;
    job.completedChunks++;
    job.chunkProgress = { completed: job.completedChunks, total, current: i + 1 };
    updateJob(job, "processing", Math.min(94, Math.round(6 + (job.completedChunks / total) * 88)), `បានបញ្ចប់ ${job.completedChunks}/${total} វគ្គ · ${label}`);
  }

  job.segments = allSegments;
  job.chunkProgress = { completed: chunkPaths.length, total: chunkPaths.length, current: chunkPaths.length };
  if (dubbedOutputs.length === 1) return dubbedOutputs[0];

  updateJob(job, "processing", 95, `កំពុងភ្ជាប់ទាំង ${dubbedOutputs.length} វគ្គជាវីដេអូ MP4 តែមួយ...`);
  const listPath = path.join(job.work, "concat.txt");
  const listBody = dubbedOutputs.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n");
  await fs.promises.writeFile(listPath, listBody, "utf8");
  const finalOut = path.join(job.work, `khmer-full-${job.id}.mp4`);
  await runFfmpeg(["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", "-movflags", "+faststart", finalOut]);
  const finalStat = await fs.promises.stat(finalOut);
  if (finalStat.size <= 1024) throw new Error("ឯកសារ MP4 ចុងក្រោយមិនពេញលេញ");
  return finalOut;
}
async function addBackgroundMusicToVideo(inputPath, musicPath, outputPath, volume = 0.12) {
  if (!musicPath || !fs.existsSync(musicPath)) return inputPath;
  const requestedLevel = Number(volume);
  const level = Number.isFinite(requestedLevel)
    ? Math.max(0, Math.min(0.35, requestedLevel))
    : 0.12;
  const filters = `[0:a:0]volume=1.0[voice];[1:a:0]volume=${level.toFixed(3)}[music];[voice][music]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95,aresample=44100[a]`;
  await runFfmpeg([
    "-y", "-threads", "1", "-i", inputPath, "-stream_loop", "-1", "-i", musicPath,
    "-filter_complex", filters, "-map", "0:v:0", "-map", "[a]",
    "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest",
    "-movflags", "+faststart", outputPath
  ], 15 * 60 * 1000);
  const stat = await fs.promises.stat(outputPath);
  if (stat.size <= 1024) throw new Error("ការលាយសំឡេងផ្ទៃខាងក្រោយមិនបានបង្កើត MP4 ពេញលេញទេ");
  return outputPath;
}

async function processVideoJob(job) {
  if (activeMediaJobId) throw new Error("មានការងារវីដេអូមួយកំពុងដំណើរការរួចហើយ");
  activeMediaJobId = job.id;
  let chunkPaths = [];
  try {
    console.log(`[VideoJob] Started ${job.id} (${job.originalName})`);
    updateJob(job, "processing", 4, "កំពុងពិនិត្យ និងកាត់វីដេអូជាវគ្គ ១០ នាទីដោយស្វ័យប្រវត្តិ...");
    await fs.promises.mkdir(job.work, { recursive: true });

    chunkPaths = await splitVideoIntoChunks(job.input, path.join(job.work, "split-0"), AUTO_CHUNK_SECONDS);
    job.chunkFiles = chunkPaths;
    saveJobsToDisk();

    let finalOut = await processChunkPipeline(job, chunkPaths);
    if (job.backgroundMusic && fs.existsSync(job.backgroundMusic)) {
      updateJob(job, "processing", 97, "កំពុងលាយសំឡេងផ្ទៃខាងក្រោយក្រោមសំឡេង AI ខ្មែរ...");
      const mixedOut = path.join(job.work, `khmer-music-${job.id}.mp4`);
      finalOut = await addBackgroundMusicToVideo(finalOut, job.backgroundMusic, mixedOut, job.backgroundMusicVolume);
      await fs.promises.unlink(job.backgroundMusic).catch(() => {});
    }
    job.output = finalOut;
    job.finishedAt = Date.now();
    updateJob(job, "completed", 100, "បកប្រែវីដេអូរួចរាល់ 100%");
    console.log(`[VideoJob] Completed ${job.id}`);
    await fs.promises.unlink(job.input).catch(() => {});
    for (const c of chunkPaths) await fs.promises.unlink(c).catch(() => {});
  } catch (err) {
    console.error(`[VideoJob] Failed ${job.id}: ${err.message}`);
    if (job.backgroundMusic) await fs.promises.unlink(job.backgroundMusic).catch(() => {});
    job.error = err.message || "មានបញ្ហាក្នុងការបកប្រែវីដេអូ";
    job.finishedAt = Date.now();
    updateJob(job, "failed", job.progress, job.error);
  } finally {
    if (activeMediaJobId === job.id) activeMediaJobId = null;
  }
}

async function processSeriesJob(job, files) {
  if (activeMediaJobId) throw new Error("មានការងារវីដេអូមួយកំពុងដំណើរការរួចហើយ");
  activeMediaJobId = job.id;
  let allChunks = Array.isArray(job.chunkFiles) ? job.chunkFiles.filter((p) => fs.existsSync(p)) : [];
  try {
    await fs.promises.mkdir(job.work, { recursive: true });
    const sourceFiles = files || (job.seriesFiles || []).map((p) => ({ path: p }));
    if (!sourceFiles.length) throw new Error("រកមិនឃើញឯកសារដើមសម្រាប់បន្តការងាររឿងភាគទេ");
    if (!allChunks.length) {
      updateJob(job, "processing", 4, "កំពុងកាត់វីដេអូជាកង់ៗដោយស្វ័យប្រវត្តិ...");
      for (let i = 0; i < sourceFiles.length; i++) {
        const f = sourceFiles[i];
        if (!fs.existsSync(f.path)) throw new Error("បាត់ឯកសារដើម៖ " + (f.originalname || f.path));
        const parts = await splitVideoIntoChunks(f.path, path.join(job.work, `split-${i}`), job.chunkSeconds || AUTO_CHUNK_SECONDS);
        allChunks.push(...parts);
      }
      job.chunkFiles = allChunks;
      await writeChunkCheckpoint(job, await readChunkCheckpoint(job));
    }
    job.seriesFiles = sourceFiles.map((f) => f.path);
    saveJobsToDisk();
    let finalOut = await processChunkPipeline(job, allChunks);
    if (job.backgroundMusic && fs.existsSync(job.backgroundMusic)) {
      updateJob(job, "processing", 97, "កំពុងលាយសំឡេងផ្ទៃខាងក្រោយក្រោមសំឡេង AI ខ្មែរ...");
      const mixedOut = path.join(job.work, `khmer-music-${job.id}.mp4`);
      finalOut = await addBackgroundMusicToVideo(finalOut, job.backgroundMusic, mixedOut, job.backgroundMusicVolume);
      await fs.promises.unlink(job.backgroundMusic).catch(() => {});
    }
    job.output = finalOut;
    job.finishedAt = Date.now();
    updateJob(job, "completed", 100, `បកប្រែ និងភ្ជាប់ទាំង ${allChunks.length} វគ្គរួចរាល់ 100%`);
    for (const f of sourceFiles) await fs.promises.unlink(f.path).catch(() => {});
    for (const c of allChunks) await fs.promises.unlink(c).catch(() => {});
  } catch (err) {
    if (job.backgroundMusic) await fs.promises.unlink(job.backgroundMusic).catch(() => {});
    job.error = err.message || "មានបញ្ហាក្នុងការបកប្រែ និងភ្ជាប់រឿង";
    job.finishedAt = Date.now();
    updateJob(job, "failed", job.progress, job.error);
  } finally {
    if (activeMediaJobId === job.id) activeMediaJobId = null;
  }
}

app.get(["/api/health", "/health"], (req, res) => {
  res.json({
    ok: true,
    status: "ok",
    provider: "Render Cloud",
    geminiConfigured: GEMINI_API_KEYS.length > 0,
    maxVideoUploadMB: MAX_VIDEO_UPLOAD_MB,
    models: { video: GEMINI_VIDEO_MODEL, text: GEMINI_TEXT_MODEL }
  });
});

app.post(["/api/translate-video", "/api/video/translate", "/api/jobs/video", "/api/video/jobs"], upload.any(), (req, res) => {
  try {
    const received = Array.isArray(req.files) ? req.files : [];
    const file = received.find((f) => f.fieldname === "video") || received.find((f) => f.mimetype && f.mimetype.startsWith("video/"));
    const music = received.find((f) => f.fieldname === "backgroundMusic");
    const videoFiles = received.filter((f) => f !== music && (f.fieldname === "video" || (f.mimetype && f.mimetype.startsWith("video/"))));
    const totalVideoBytes = videoFiles.reduce((sum, item) => sum + Number(item.size || 0), 0);
    if (totalVideoBytes > MAX_VIDEO_UPLOAD_BYTES) {
      for (const item of received) fs.promises.unlink(item.path).catch(() => {});
      return res.status(413).json({ ok: false, success: false, error: "ទំហំវីដេអូសរុបលើស " + MAX_VIDEO_UPLOAD_MB + " MB។ សូមបង្រួមឯកសារ ឬបញ្ចូលវីដេអូតិចជាងនេះ។" });
    }
    if (!file) {
      return res.status(400).json({ ok: false, success: false, error: "សូមជ្រើសរើសឯកសារវីដេអូជាមុនសិន" });
    }
    if (activeMediaJobId) {
      fs.promises.unlink(file.path).catch(() => {});
      return res.status(409).json({ ok: false, success: false, error: "ប្រព័ន្ធកំពុងបកប្រែវីដេអូមួយផ្សេងទៀត សូមរង់ចាំបន្តិច" });
    }
    const voice = String(req.body?.voice || req.body?.gender || "auto").trim();
    const job = createJob(jobs, file.path, file.originalname, voice);
    job.sourceLanguage = String(req.body?.sourceLanguage || "auto").trim();
    try {
      const mask = req.body?.manualMask ? JSON.parse(req.body.manualMask) : null;
      if (mask && [mask.x, mask.y, mask.w, mask.h].every(v => Number.isFinite(Number(v)))) {
        job.manualMask = { x: Number(mask.x), y: Number(mask.y), w: Number(mask.w), h: Number(mask.h), enabled: mask.enabled !== false };
      }
    } catch (_) { console.warn("[VideoJob] Invalid manualMask payload; ignoring it"); }
    if (music) {
      if (!String(music.mimetype || "").startsWith("audio/")) { fs.promises.unlink(music.path).catch(() => {}); return res.status(400).json({ error: "ឯកសារផ្ទៃខាងក្រោយត្រូវជាឯកសារសំឡេង" }); }
      job.backgroundMusic = music.path;
      const requestedMusicVolume = Number(req.body?.backgroundMusicVolume);
      job.backgroundMusicVolume = Number.isFinite(requestedMusicVolume)
        ? Math.max(0, Math.min(0.35, requestedMusicVolume))
        : 0.12;
    }
    processVideoJob(job).catch(() => {});
    res.status(202).json({
      ok: true,
      success: true,
      status: job.status,
      id: job.id,
      jobId: job.id,
      job_id: job.id,
      taskId: job.id,
      task_id: job.id,
      uuid: job.id,
      data: { id: job.id, jobId: job.id, job_id: job.id, status: job.status },
      job
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: err.message });
  }
});

app.post(["/api/series/jobs", "/api/translate-series", "/api/batch-video", "/api/merge-episodes", "/api/jobs/series", "/api/video/series", "/api/video/batch"], upload.any(), (req, res) => {
  try {
    const received = Array.isArray(req.files) ? req.files : [];
    const files = received.filter((f) => f.fieldname === "videos" || (f.mimetype && f.mimetype.startsWith("video/")));
    const music = received.find((f) => f.fieldname === "backgroundMusic");
    if (!files.length) {
      return res.status(400).json({ ok: false, success: false, error: "សូមជ្រើសរើសឯកសារវីដេអូយ៉ាងតិច ១ ឯកសារ" });
    }
    const totalVideoBytes = files.reduce((sum, file) => sum + Number(file.size || 0), 0);
    if (totalVideoBytes > MAX_VIDEO_UPLOAD_BYTES) {
      for (const f of received) fs.promises.unlink(f.path).catch(() => {});
      return res.status(413).json({ ok: false, success: false, error: `ទំហំវីដេអូសរុបលើស ${MAX_VIDEO_UPLOAD_MB} MB។ សូមបង្រួម ឬបញ្ចូលវីដេអូតិចជាងនេះ។` });
    }
    if (activeMediaJobId) {
      for (const f of files) fs.promises.unlink(f.path).catch(() => {});
      return res.status(409).json({ ok: false, success: false, error: "ប្រព័ន្ធកំពុងដំណើរការការងារមួយផ្សេងទៀត សូមរង់ចាំបន្តិច" });
    }
    const voice = String(req.body?.voice || req.body?.gender || "auto").trim();
    const chunkSeconds = Math.max(30, Math.min(600, Number(req.body?.chunkSeconds) || 300));
    const label = files.length === 1 ? files[0].originalname : `${files.length} ភាគ`;
    const job = createJob(jobs, files[0].path, label, voice);
    job.sourceLanguage = String(req.body?.sourceLanguage || "auto").trim();
    job.seriesFiles = files.map((f) => f.path);
    job.chunkSeconds = chunkSeconds;
    if (music) {
      if (!String(music.mimetype || "").startsWith("audio/")) { fs.promises.unlink(music.path).catch(() => {}); return res.status(400).json({ error: "ឯកសារផ្ទៃខាងក្រោយត្រូវជាឯកសារសំឡេង" }); }
      job.backgroundMusic = music.path;
      const requestedMusicVolume = Number(req.body?.backgroundMusicVolume);
      job.backgroundMusicVolume = Number.isFinite(requestedMusicVolume)
        ? Math.max(0, Math.min(0.35, requestedMusicVolume))
        : 0.12;
    }
    try {
      const mask = req.body?.manualMask ? JSON.parse(req.body.manualMask) : null;
      if (mask && [mask.x, mask.y, mask.w, mask.h].every(v => Number.isFinite(Number(v)))) {
        job.manualMask = { x: Number(mask.x), y: Number(mask.y), w: Number(mask.w), h: Number(mask.h) };
      }
    } catch (_) {}
    saveJobsToDisk();
    processSeriesJob(job, files).catch(() => {});
    res.status(202).json({
      ok: true,
      success: true,
      status: job.status,
      id: job.id,
      jobId: job.id,
      job_id: job.id,
      taskId: job.id,
      task_id: job.id,
      uuid: job.id,
      data: { id: job.id, jobId: job.id, job_id: job.id, status: job.status },
      job
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: err.message });
  }
});

app.get(["/api/series/jobs/:id", "/api/series/status/:id"], (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ ok: false, status: "failed", error: "រកមិនឃើញការងាររឿងភាគទេ។ សូមចាប់ផ្តើមបកប្រែម្តងទៀត។" });
  }
  const totalEpisodes = Math.max(1, Number(job.totalChunks) || (Array.isArray(job.chunkFiles) ? job.chunkFiles.length : 0) || (Array.isArray(job.seriesFiles) ? job.seriesFiles.length : 1));
  const completed = Math.max(0, Math.min(totalEpisodes, Number(job.completedChunks) || 0));
  const currentEpisode = job.status === "completed" ? totalEpisodes : Math.min(totalEpisodes, completed + 1);
  const episodes = Array.from({ length: totalEpisodes }, (_, index) => ({
    name: `ភាគ ${index + 1}`,
    status: index < completed ? "completed" : (index === completed && job.status === "processing" ? "processing" : (job.status === "failed" && index === completed ? "failed" : "queued"))
  }));
  return res.json({
    ok: true,
    jobId: job.id,
    status: job.status,
    progress: Number(job.progress) || 0,
    currentEpisode,
    totalEpisodes,
    stage: job.message || job.stage || job.status,
    message: job.message || "",
    error: job.error || null,
    canResume: job.status === "failed" && Boolean(job.input && fs.existsSync(job.input)),
    episodes,
    downloadUrl: job.output ? `/api/series/jobs/${job.id}/download` : null
  });
});

app.get("/api/series/jobs/:id/download", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: "រកមិនឃើញការងាររឿងភាគទេ" });
  if (job.status !== "completed" || !job.output) {
    return res.status(409).json({ ok: false, error: job.error || "វីដេអូរឿងភាគមិនទាន់រួចរាល់ទេ" });
  }
  if (!fs.existsSync(job.output)) {
    return res.status(410).json({ ok: false, error: "រកមិនឃើញឯកសារ MP4 លទ្ធផលទេ។ សូមបកប្រែម្តងទៀត។" });
  }
  return res.download(job.output, `Khmer-Series-${job.id}.mp4`);
});

app.use(require('./studio-routes'));


app.post(["/api/jobs/:id/resume", "/api/series/jobs/:id/resume"], (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: "រកមិនឃើញការងារនេះទេ" });
  if (activeMediaJobId) return res.status(409).json({ ok: false, error: "មានការងារផ្សេងកំពុងដំណើរការ សូមរង់ចាំ" });
  if (!job.input || !fs.existsSync(job.input)) return res.status(410).json({ ok: false, error: "រកមិនឃើញវីដេអូដើមសម្រាប់បន្តទេ។ សូមផ្ទុកវីដេអូម្តងទៀត។" });
  if (job.status === "completed") return res.json({ ok: true, status: job.status, jobId: job.id });
  job.error = null;
  job.finishedAt = null;
  updateJob(job, "queued", job.progress || 0, "កំពុងបន្តពីវគ្គដែលបានរក្សាទុក...");
  if (Array.isArray(job.seriesFiles) && job.seriesFiles.length) {
    processSeriesJob(job, null).catch((err) => console.error("[ResumeSeriesJob]", err.message));
  } else {
    processVideoJob(job).catch((err) => console.error("[ResumeJob]", err.message));
  }
  return res.status(202).json({ ok: true, status: "queued", jobId: job.id, message: job.message });
});

app.get("/api/jobs/:id/chunks", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: "រកមិនឃើញការងារនេះទេ" });
  const checkpoint = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(job.work, "chunk-checkpoint.json"), "utf8")); }
    catch (_) { return {}; }
  })();
  const chunks = Array.from({ length: Number(job.totalChunks) || (job.chunkFiles || []).length }, (_, index) => {
    const item = checkpoint[String(index)];
    return {
      index: index + 1,
      status: item && item.done ? "completed" : (index + 1 === (job.chunkProgress?.current || 0) ? "processing" : "queued"),
      duration: item?.duration || null
    };
  });
  res.json({ ok: true, jobId: job.id, status: job.status, completed: job.completedChunks || 0, total: job.totalChunks || chunks.length, chunks });
});

app.get(["/api/jobs/:id", "/api/video/jobs/:id", "/api/status/:id", "/api/video/status/:id", "/api/tasks/:id"], (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.json({
      ok: false,
      success: false,
      id: req.params.id,
      status: "failed",
      done: true,
      progress: 0,
      error: "Server បានចាប់ផ្តើមឡើងវិញ សូមចុចបកប្រែម្តងទៀត",
      message: "Server បានចាប់ផ្តើមឡើងវិញ សូមចុចបកប្រែម្តងទៀត"
    });
  }
  const videoUrl = job.output ? `/api/jobs/${job.id}/video` : null;
  const srtUrl = job.segments.length ? `/api/jobs/${job.id}/srt` : null;
  res.json({
    ok: true,
    success: true,
    id: job.id,
    jobId: job.id,
    status: job.status,
    done: job.status === "completed" || job.status === "failed",
    progress: job.progress,
    message: job.message,
    completedChunks: job.completedChunks || 0,
    totalChunks: job.totalChunks || 0,
    chunkProgress: job.chunkProgress || null,
    canResume: job.status === "failed" && Boolean(job.input && fs.existsSync(job.input)),
    videoUrl,
    downloadUrl: videoUrl,
    outputUrl: videoUrl,
    url: videoUrl,
    srtUrl,
    videoTitle: job.videoTitle,
    segments: job.segments,
    subtitles: job.segments,
    error: job.error,
    data: {
      id: job.id,
      status: job.status,
      progress: job.progress,
      message: job.message,
      videoUrl,
      downloadUrl: videoUrl,
      srtUrl,
      videoTitle: job.videoTitle,
      segments: job.segments,
      error: job.error
    }
  });
});

app.get(["/api/jobs/:id/video", "/api/jobs/:id/download", "/api/video/jobs/:id/download", "/api/video/download/:id", "/api/download/:id"], (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !job.output || !fs.existsSync(job.output)) {
    return res.status(404).json({ ok: false, error: "រកមិនឃើញឯកសារវីដេអូ MP4 ទេ" });
  }
  res.sendFile(job.output);
});

app.get(["/api/jobs/:id/srt", "/api/video/srt/:id"], (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || !job.segments.length) {
    return res.status(404).json({ ok: false, error: "មិនមានអត្ថបទអក្សររត់ SRT ទេ" });
  }
  const srtLines = job.segments.map((seg, i) => {
    return `${i + 1}\n${formatSrtTime(seg.start)} --> ${formatSrtTime(seg.end)}\n${seg.text}\n`;
  });
  res.setHeader("Content-Type", "application/x-subrip; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="khmer-${job.id}.srt"`);
  res.send("\uFEFF" + srtLines.join("\n"));
});

app.post(["/api/translate-text", "/api/text/translate", "/api/translate"], async (req, res) => {
  try {
    const text = String(req.body?.text || req.body?.content || req.body?.prompt || "").trim();
    if (!text) return res.status(400).json({ ok: false, error: "សូមបញ្ចូលអត្ថបទដែលត្រូវបកប្រែ" });
    const style = String(req.body?.style || "natural").trim();
    const translation = await translateTextWithFallback(text, style);
    res.json({ ok: true, success: true, translation, translatedText: translation, result: translation });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: err.message });
  }
});

app.post(["/api/tts", "/api/speak"], async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    if (!text) return res.status(400).json({ ok: false, error: "គ្មានអត្ថបទសម្រាប់អាន" });
    const gender = String(req.body?.voice || req.body?.gender || "female").trim();
    const outMp3 = path.join(TMP, `tts-${randomUUID()}.mp3`);
    await createKhmerSpeech(text, outMp3, gender === "male" ? "male" : "female");
    res.sendFile(outMp3, () => {
      fs.promises.unlink(outMp3).catch(() => {});
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.use(require("./khmer-core-routes"));

function getRenderDiagnostics() {
  const run = (command, args) => {
    const result = spawnSync(command, args, { encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024 });
    return { ok: result.status === 0, output: String(result.stdout || "") + String(result.stderr || "") };
  };
  const filters = run("ffmpeg", ["-hide_banner", "-filters"]);
  const drawtext = run("ffmpeg", ["-hide_banner", "-h", "filter=drawtext"]);
  const font = run("fc-match", ["-f", "%{family}|%{file}", "Noto Sans Khmer"]);
  const filterText = filters.output;
  const drawtextText = drawtext.output;
  const fontParts = font.output.trim().split("|");
  const fontPath = fontParts[1] || "";
  const fontExists = Boolean(font.ok && fontPath && fs.existsSync(fontPath));
  return {
    ok: filters.ok && drawtext.ok && fontExists,
    ffmpegAvailable: filters.ok,
    subtitlesFilter: /\bsubtitles\b/.test(filterText),
    assFilter: /\bass\s/.test(filterText),
    drawtextFilter: /\bdrawtext\b/.test(filterText),
    drawtextTextShaping: /text_shaping/.test(drawtextText),
    libassBuildFlag: /--enable-libass/.test(run("ffmpeg", ["-hide_banner", "-buildconf"]).output),
    khmerFont: { matchedFamily: fontParts[0] || "", file: fontPath, exists: fontExists },
    note: "This reports installed capabilities only; it does not certify correct Khmer glyph shaping in an MP4."
  };
}

app.get("/api/render-diagnostics", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  return res.json(getRenderDiagnostics());
});

app.get("/api/*", (req, res) => {
  console.log(`[API GET] ${req.originalUrl}`);
  const uuidMatch = req.originalUrl.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (uuidMatch) {
    const targetId = uuidMatch[0].toLowerCase();
    let job = jobs.get(targetId);
    if (!job) {
      for (const [k, v] of jobs.entries()) {
        if (k.toLowerCase() === targetId) { job = v; break; }
      }
    }
    if (!job) {
      return res.json({
        ok: false, success: false, id: targetId, status: "failed", done: true, progress: 0,
        error: "Server បានចាប់ផ្តើមឡើងវិញ សូមចុចបកប្រែម្តងទៀត",
        message: "Server បានចាប់ផ្តើមឡើងវិញ សូមចុចបកប្រែម្តងទៀត"
      });
    }
    const lowerPath = req.path.toLowerCase();
    if (lowerPath.endsWith("/video") || lowerPath.endsWith("/download") || lowerPath.endsWith("/mp4")) {
      if (!job.output || !fs.existsSync(job.output)) {
        return res.status(404).json({ ok: false, error: "រកមិនឃើញឯកសារវីដេអូ MP4 ទេ" });
      }
      return res.sendFile(job.output);
    }
    if (lowerPath.endsWith("/srt") || lowerPath.endsWith("/subtitle") || lowerPath.endsWith("/subtitles")) {
      if (!job.segments.length) {
        return res.status(404).json({ ok: false, error: "មិនមានអត្ថបទអក្សររត់ SRT ទេ" });
      }
      const srtLines = job.segments.map((seg, i) => `${i + 1}\n${formatSrtTime(seg.start)} --> ${formatSrtTime(seg.end)}\n${seg.text}\n`);
      res.setHeader("Content-Type", "application/x-subrip; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="khmer-${job.id}.srt"`);
      return res.send("\uFEFF" + srtLines.join("\n"));
    }
    const videoUrl = job.output ? `/api/jobs/${job.id}/video` : null;
    const srtUrl = job.segments.length ? `/api/jobs/${job.id}/srt` : null;
    return res.json({
      ok: true, success: true, id: job.id, jobId: job.id, status: job.status,
      done: job.status === "completed" || job.status === "failed",
      progress: job.progress, message: job.message,
      videoUrl, downloadUrl: videoUrl, outputUrl: videoUrl, url: videoUrl, srtUrl,
      videoTitle: job.videoTitle, segments: job.segments, subtitles: job.segments, error: job.error,
      data: {
        id: job.id, status: job.status, progress: job.progress, message: job.message,
        videoUrl, downloadUrl: videoUrl, srtUrl, videoTitle: job.videoTitle, segments: job.segments, error: job.error
      }
    });
  }

  const lower = req.path.toLowerCase();
  if (lower.includes("health") || lower.includes("ffmpeg") || lower.includes("status") || lower.includes("config") || lower.includes("info")) {
    return res.json({
      ok: true, success: true, status: "ok",
      ffmpeg: true, ffmpegReady: true, ffmpegAvailable: true,
      geminiConfigured: GEMINI_API_KEYS.length > 0,
      models: { video: GEMINI_VIDEO_MODEL, text: GEMINI_TEXT_MODEL }
    });
  }
  if (lower.includes("job") || lower.includes("history") || lower.includes("list")) {
    return res.json({ ok: true, success: true, jobs: Array.from(jobs.values()).reverse() });
  }
  return res.status(404).json({ ok: false, error: `រកមិនឃើញតំណភ្ជាប់ API (${req.path})` });
});

app.use(require('./chunk-translator'));
app.use(require('./nice-dubber-routes'));

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const tooLarge = err.code === "LIMIT_FILE_SIZE";
    const message = tooLarge
      ? "ឯកសារធំពេក។ ទំហំអតិបរមាគឺ " + MAX_VIDEO_UPLOAD_MB + " MB ក្នុងមួយឯកសារ។"
      : (err.code === "LIMIT_FILE_COUNT"
        ? "ចំនួនឯកសារលើសកំណត់ (អតិបរមា ២០ វីដេអូ និងសំឡេងផ្ទៃខាងក្រោយ ១ ឯកសារ)។"
        : "ការផ្ទុកឯកសារមានបញ្ហា៖ " + err.message);
    return res.status(tooLarge ? 413 : 400).json({ ok: false, success: false, error: message });
  }
  return next(err);
});

        app.get("*", (req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ ok: false, error: "រកមិនឃើញតំណភ្ជាប់ API នេះទេ" });
  }
  const safePath = path.normalize(req.path).replace(/^(\.\.[\/\\])+/, "");
  const blocked = ["/server.js", "/package.json", "/package-lock.json", "/dockerfile", "/.env"];
  if (safePath !== "/" && !blocked.includes(safePath.toLowerCase())) {
    const rootAsset = path.join(__dirname, safePath);
    if (rootAsset.startsWith(__dirname + path.sep) && fs.existsSync(rootAsset) && fs.statSync(rootAsset).isFile()) {
      return res.sendFile(rootAsset);
    }
  }
  const publicIndex = path.join(publicDir, "index.html");
  if (fs.existsSync(publicIndex)) {
    return res.sendFile(publicIndex);
  }
  const webIndex = path.join(webDir, "index.html");
  if (fs.existsSync(webIndex)) {
    return res.sendFile(webIndex);
  }
  const rootIndex = path.join(__dirname, "index.html");

  if (fs.existsSync(rootIndex)) {
    return res.sendFile(rootIndex);
  }
  res.send("Khmer AI Translator Pro Server is running.");
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("================================");
  console.log("Khmer AI Translator Pro");
  console.log(`Server running on port ${PORT}`);
  console.log(`Gemini configured: ${GEMINI_API_KEYS.length > 0}`);
  console.log("================================");
  setTimeout(() => {
    for (const job of jobs.values()) {
      if ((job.status === "queued" || job.status === "processing") && job.input && fs.existsSync(job.input) && !activeMediaJobId) {
        job.error = null;
        updateJob(job, "queued", job.progress || 0, "រកឃើញការងារមិនទាន់ចប់ · កំពុងបន្តពីវគ្គដែលបានរក្សាទុក...");
        if (Array.isArray(job.seriesFiles) && job.seriesFiles.length) {
          processSeriesJob(job, null).catch((err) => console.error("[AutoResumeSeries]", err.message));
        } else {
          processVideoJob(job).catch((err) => console.error("[AutoResume]", err.message));
        }
      }
    }
  }, 1500);
});
