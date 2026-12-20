"use strict";

/**
 * Khmer Core API - isolated module.
 * New endpoints:
 *   POST /api/khmer/translate
 *   POST /api/khmer/tts
 *   GET  /api/khmer/health
 *
 * Required Render variable: GEMINI_API_KEY
 * Optional Render variable: GEMINI_TEXT_MODEL (default: gemini-2.5-flash)
 *
 * Mount once in server.js before the final API fallback:
 *   app.use(require("./khmer-core-routes"));
 */

const express = require("express");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");

const router = express.Router();
const DEFAULT_MODEL = "gemini-2.5-flash";
const MAX_TRANSLATION_CHARS = 12000;
const MAX_TTS_CHARS = 2500;
const TTS_TIMEOUT_MS = 90000;
const TMP_DIR = path.join(os.tmpdir(), "khmer-core-tts");

fs.mkdirSync(TMP_DIR, { recursive: true });

function cleanText(value) {
  return String(value == null ? "" : value).replace(/\u0000/g, "").trim();
}

function getGeminiKey() {
  return String(process.env.GEMINI_API_KEY || "").trim();
}

function getTextModel() {
  return String(process.env.GEMINI_TEXT_MODEL || "").trim() || DEFAULT_MODEL;
}

function extractGeminiText(payload) {
  const parts = payload && payload.candidates && payload.candidates[0] &&
    payload.candidates[0].content && payload.candidates[0].content.parts;
  if (!Array.isArray(parts)) return "";
  return parts.map((part) => String(part.text || "")).join("").trim();
}

async function translateWithGemini(input, style) {
  const apiKey = getGeminiKey();
  if (!apiKey) {
    const error = new Error("មិនទាន់កំណត់ GEMINI_API_KEY នៅក្នុង Render Environment ទេ។");
    error.status = 503;
    throw error;
  }

  const model = getTextModel();
  const prompt = [
    "You are a professional translator fluent in Khmer.",
    "Translate the supplied text into natural, accurate, complete Khmer.",
    "Preserve meaning, names, numbers, punctuation, and intent.",
    "Do not summarize, omit sentences, add explanations, or include the source text.",
    "Use correct Khmer spelling, vowels, diacritics, and stacked consonants.",
    "Style: " + style + ".",
    "Return only the Khmer translation.",
    "",
    "TEXT TO TRANSLATE:",
    input
  ].join("\n");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/" +
        encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(apiKey),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 8192 }
        }),
        signal: controller.signal
      }
    );

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = payload && payload.error && payload.error.message
        ? payload.error.message : "Gemini HTTP " + response.status;
      const error = new Error("Gemini បកប្រែមិនបាន៖ " + detail);
      error.status = response.status >= 500 ? 502 : response.status;
      throw error;
    }

    const translation = extractGeminiText(payload);
    if (!translation) {
      const error = new Error("Gemini មិនបានបញ្ជូនអត្ថបទបកប្រែត្រឡប់មកទេ។");
      error.status = 502;
      throw error;
    }
    return translation
      .replace(/^\s*```(?:khmer|text)?\s*/i, "")
      .replace(/\s*```\s*$/, "")
      .trim();
  } catch (error) {
    if (error.name === "AbortError") {
      const timeoutError = new Error("ការបកប្រែអស់ពេលរង់ចាំ។ សូមសាកល្បងម្ដងទៀត។");
      timeoutError.status = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function createKhmerMp3(text, gender, outputPath) {
  const voice = gender === "male" ? "km-KH-PisethNeural" : "km-KH-SreymomNeural";
  const { EdgeTTS } = require("node-edge-tts");
  const tts = new EdgeTTS({
    voice,
    lang: "km-KH",
    outputFormat: "audio-24khz-48kbitrate-mono-mp3",
    rate: "+0%",
    pitch: "+0Hz",
    volume: "+0%",
    timeout: TTS_TIMEOUT_MS
  });

  let timeout;
  try {
    await Promise.race([
      tts.ttsPromise(text, outputPath),
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("សេវាសំឡេងខ្មែរឆ្លើយតបយឺតពេក (timeout)។")),
          TTS_TIMEOUT_MS
        );
      })
    ]);
  } finally {
    clearTimeout(timeout);
  }

  const stat = await fs.promises.stat(outputPath).catch(() => null);
  if (!stat || stat.size < 100) {
    throw new Error("សេវាសំឡេងមិនបានបង្កើតឯកសារ MP3 ត្រឹមត្រូវទេ។");
  }
}

router.get("/api/khmer/health", (req, res) => {
  res.json({
    ok: true,
    service: "khmer-core",
    translationConfigured: Boolean(getGeminiKey()),
    ttsConfigured: true,
    textModel: getTextModel()
  });
});

router.post("/api/khmer/translate", async (req, res) => {
  try {
    const input = cleanText(req.body && (req.body.text || req.body.content));
    const style = cleanText(req.body && req.body.style) || "natural conversational Khmer";
    if (!input) {
      return res.status(400).json({ ok: false, error: "សូមបញ្ចូលអត្ថបទដែលត្រូវបកប្រែ។" });
    }
    if (input.length > MAX_TRANSLATION_CHARS) {
      return res.status(413).json({
        ok: false,
        error: "អត្ថបទវែងពេក។ សូមបែងចែកអត្ថបទឱ្យតិចជាង " + MAX_TRANSLATION_CHARS + " តួអក្សរ។"
      });
    }

    const translation = await translateWithGemini(input, style);
    return res.json({
      ok: true,
      success: true,
      translation,
      translatedText: translation,
      result: translation
    });
  } catch (error) {
    console.error("[Khmer Core Translate]", error.message);
    return res.status(error.status || 500).json({
      ok: false,
      success: false,
      error: error.message || "បកប្រែមានបញ្ហា។"
    });
  }
});

router.post("/api/khmer/tts", async (req, res) => {
  let outputPath = null;
  try {
    const text = cleanText(req.body && req.body.text);
    const requestedGender = cleanText(req.body && (req.body.gender || req.body.voice)).toLowerCase();
    const gender = requestedGender === "male" ? "male" : "female";

    if (!text) {
      return res.status(400).json({ ok: false, error: "សូមបញ្ចូលអត្ថបទខ្មែរដែលត្រូវបង្កើតសំឡេង។" });
    }
    if (text.length > MAX_TTS_CHARS) {
      return res.status(413).json({
        ok: false,
        error: "អត្ថបទវែងពេកសម្រាប់បង្កើតសំឡេងម្តង។ សូមបែងចែកឱ្យតិចជាង " + MAX_TTS_CHARS + " តួអក្សរ។"
      });
    }

    outputPath = path.join(TMP_DIR, "khmer-" + randomUUID() + ".mp3");
    await createKhmerMp3(text, gender, outputPath);

    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Content-Disposition", 'attachment; filename="khmer-voice.mp3"');
    res.setHeader("Cache-Control", "no-store");
    return res.sendFile(outputPath, (error) => {
      fs.promises.unlink(outputPath).catch(() => {});
      if (error) console.error("[Khmer Core TTS send]", error.message);
    });
  } catch (error) {
    if (outputPath) fs.promises.unlink(outputPath).catch(() => {});
    console.error("[Khmer Core TTS]", error.message);
    return res.status(502).json({
      ok: false,
      success: false,
      error: "បង្កើតសំឡេងខ្មែរមិនបាន៖ " + (error.message || "សូមសាកល្បងម្ដងទៀត។")
    });
  }
});

module.exports = router;
