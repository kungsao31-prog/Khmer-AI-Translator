const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');
const execFileAsync = util.promisify(execFile);

function parseSrtTime(timeStr) {
  const parts = timeStr.trim().replace(',', '.').split(':');
  if (parts.length !== 3) return 0;
  return (
    parseFloat(parts[0]) * 3600 +
    parseFloat(parts[1]) * 60 +
    parseFloat(parts[2])
  );
}

function formatSrtTime(totalSeconds) {
  const safeSec = Math.max(0, totalSeconds);
  const hrs = Math.floor(safeSec / 3600);
  const mins = Math.floor((safeSec % 3600) / 60);
  const secs = Math.floor(safeSec % 60);
  const ms = Math.round((safeSec - Math.floor(safeSec)) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function cleanKhmerTextForTts(text) {
  return (text || '')
    .replace(/\[ប្រុស\]|\[ស្រី\]|\[M\]|\[F\]|[\[\]"'`$*#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeFfFilterPath(filePath) {
  return String(filePath)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

// ការពារ FFmpeg delogo កុំឱ្យបែកដោយសារតម្លៃទសភាគវែង ឬខុសលក្ខខណ្ឌ
function buildSafeDelogoFilter(box = null) {
  if (!box || typeof box !== 'object') return null;
  const clamp01 = (v, fallback) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(0.95, n));
  };
  const x = clamp01(box.x, 0.1).toFixed(3);
  const y = clamp01(box.y, 0.6).toFixed(3);
  const w = Math.max(0.05, clamp01(box.w, 0.8)).toFixed(3);
  const h = Math.max(0.05, clamp01(box.h, 0.15)).toFixed(3);
  return `delogo=x=iw*${x}:y=ih*${y}:w=iw*${w}:h=ih*${h}:show=0`;
}

// ============================================================================
// ០. គ្រប់គ្រង API Keys ច្រើន (បើក/បិទឃី + ប្តូរស្វ័យប្រវត្តិពេលអស់ quota)
// ============================================================================
function parseKeysFromEnv() {
  const raw =
    process.env.GEMINI_API_KEYS ||
    process.env.GOOGLE_API_KEYS ||
    process.env.GEMINI_API_KEY ||
    '';
  return raw
    .split(/[\n,;]+/)
    .map((k) => k.trim())
    .filter(Boolean);
}

class ApiKeyPool {
  constructor(keys = [], options = {}) {
    this.cooldownMs = options.cooldownMs ?? 5 * 60 * 1000;
    this.stateFile = options.stateFile || null;
    this.cursor = 0;
    this.entries = [];
    this.setKeys(keys);
    this.loadState();
  }

  setKeys(keys = []) {
    const existingMap = new Map(this.entries.map((e) => [e.key, e]));
    this.entries = keys
      .map((k) => (typeof k === 'string' ? { key: k, label: '' } : k))
      .filter((item) => item && item.key)
      .map((item, idx) => {
        const prev = existingMap.get(item.key);
        return {
          id: idx + 1,
          label: item.label || `Key #${idx + 1}`,
          key: item.key.trim(),
          enabled:
            item.enabled !== undefined
              ? Boolean(item.enabled)
              : prev
                ? prev.enabled
                : true,
          disabledUntil: prev ? prev.disabledUntil : 0,
          failCount: prev ? prev.failCount : 0,
          successCount: prev ? prev.successCount : 0,
          lastError: prev ? prev.lastError : null,
        };
      });
  }

  addKey(key, label = '', enabled = true) {
    const trimmed = (key || '').trim();
    if (!trimmed) return false;
    const found = this.entries.find((e) => e.key === trimmed);
    if (found) {
      found.enabled = Boolean(enabled);
      found.disabledUntil = 0;
      if (label) found.label = label;
    } else {
      this.entries.push({
        id: this.entries.length + 1,
        label: label || `Key #${this.entries.length + 1}`,
        key: trimmed,
        enabled: Boolean(enabled),
        disabledUntil: 0,
        failCount: 0,
        successCount: 0,
        lastError: null,
      });
    }
    this.saveState();
    return true;
  }

  setKeyEnabled(keyOrIndex, enabled) {
    const entry = this._findEntry(keyOrIndex);
    if (!entry) return false;
    entry.enabled = Boolean(enabled);
    if (enabled) entry.disabledUntil = 0;
    this.saveState();
    return true;
  }

  toggleKey(keyOrIndex) {
    const entry = this._findEntry(keyOrIndex);
    if (!entry) return null;
    entry.enabled = !entry.enabled;
    if (entry.enabled) entry.disabledUntil = 0;
    this.saveState();
    return entry.enabled;
  }

  _findEntry(keyOrIndex) {
    if (typeof keyOrIndex === 'number') {
      return (
        this.entries[keyOrIndex] ||
        this.entries.find((e) => e.id === keyOrIndex) ||
        null
      );
    }
    return (
      this.entries.find(
        (e) => e.key === keyOrIndex || e.label === keyOrIndex
      ) || null
    );
  }

  getStatus() {
    const now = Date.now();
    return this.entries.map((e, idx) => ({
      index: idx,
      id: e.id,
      label: e.label,
      maskedKey:
        e.key.length > 8 ? `${e.key.slice(0, 4)}...${e.key.slice(-4)}` : '****',
      enabled: e.enabled,
      coolingDown: e.disabledUntil > now,
      remainingSec: Math.max(0, Math.ceil((e.disabledUntil - now) / 1000)),
      failCount: e.failCount,
      successCount: e.successCount,
      lastError: e.lastError,
    }));
  }

  markSuccess(entry) {
    if (!entry) return;
    entry.successCount += 1;
    entry.failCount = 0;
    entry.disabledUntil = 0;
    entry.lastError = null;
    this.saveState();
  }

  markQuotaOrError(entry, err, customCooldownMs = null) {
    if (!entry) return;
    const now = Date.now();
    const msg = err && err.message ? err.message : String(err);
    const isQuota =
      /429|quota|resource_exhausted|rate.?limit|too many requests|billing/i.test(
        msg
      );
    const waitMs =
      customCooldownMs ??
      (isQuota ? this.cooldownMs : Math.min(this.cooldownMs, 60 * 1000));

    entry.failCount += 1;
    entry.disabledUntil = now + waitMs;
    entry.lastError = msg.slice(0, 200);
    this.saveState();
  }

  pickNext(triedIds = new Set()) {
    const now = Date.now();
    const total = this.entries.length;
    if (total === 0) return null;

    for (let offset = 0; offset < total; offset++) {
      const idx = (this.cursor + offset) % total;
      const entry = this.entries[idx];
      if (!entry.enabled) continue;
      if (triedIds.has(entry.id)) continue;
      if (entry.disabledUntil <= now) {
        this.cursor = (idx + 1) % total;
        return entry;
      }
    }

    for (let offset = 0; offset < total; offset++) {
      const idx = (this.cursor + offset) % total;
      const entry = this.entries[idx];
      if (!entry.enabled) continue;
      if (triedIds.has(entry.id)) continue;
      this.cursor = (idx + 1) % total;
      return entry;
    }

    return null;
  }

  saveState() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const payload = {
        cursor: this.cursor,
        entries: this.entries.map((e) => ({
          key: e.key,
          label: e.label,
          enabled: e.enabled,
          disabledUntil: e.disabledUntil,
          failCount: e.failCount,
          successCount: e.successCount,
          lastError: e.lastError,
        })),
      };
      fs.writeFileSync(this.stateFile, JSON.stringify(payload, null, 2), 'utf8');
    } catch {}
  }

  loadState() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (typeof saved.cursor === 'number') this.cursor = saved.cursor;
      if (Array.isArray(saved.entries)) {
        const map = new Map(saved.entries.map((x) => [x.key, x]));
        for (const e of this.entries) {
          const s = map.get(e.key);
          if (s) {
            if (typeof s.enabled === 'boolean') e.enabled = s.enabled;
            e.disabledUntil = s.disabledUntil || 0;
            e.failCount = s.failCount || 0;
            e.successCount = s.successCount || 0;
            e.lastError = s.lastError || null;
          }
        }
      }
    } catch {}
  }
}

function createApiKeyPool(keys = parseKeysFromEnv(), options = {}) {
  return new ApiKeyPool(keys, options);
}

const DEFAULT_KEY_POOL = createApiKeyPool();

async function callGeminiWithKeyPool(promptText, options = {}) {
  const pool = options.keyPool || DEFAULT_KEY_POOL;
  const model = options.model || 'gemini-2.5-flash';
  const cooldownMs = options.cooldownMs ?? 5 * 60 * 1000;
  const triedIds = new Set();

  while (true) {
    const entry = pool.pickNext(triedIds);
    if (!entry) {
      throw new Error(
        'គ្មាន API Key ដែលបើក និងអាចប្រើបានទេ (អស់ឃី ឬកំពុង cooldown ទាំងអស់)'
      );
    }
    triedIds.add(entry.id);

    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(entry.key)}`;

      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: promptText }] }],
        }),
      });

      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        const apiMsg =
          data?.error?.message || `HTTP ${resp.status} ${resp.statusText}`;
        const err = new Error(apiMsg);
        err.status = resp.status;
        throw err;
      }

      const text =
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || '')
          .join('')
          .trim() || '';

      if (!text) throw new Error('Gemini returned empty response');

      pool.markSuccess(entry);
      return { text, usedKey: entry.label };
    } catch (err) {
      console.warn(
        `[${entry.label}] បរាជ័យ (${err.message}) -> ប្តូរទៅឃីបន្ទាប់...`
      );
      pool.markQuotaOrError(entry, err, cooldownMs);
    }
  }
}

async function translateSrtWithKeyPool(srtText, options = {}) {
  const prompt = [
    'Translate this SRT subtitle from Chinese to natural Khmer.',
    'Keep the exact SRT indices and timestamps unchanged.',
    'Return ONLY the translated SRT.',
    '',
    srtText,
  ].join('\n');

  return callGeminiWithKeyPool(prompt, options);
}

// ============================================================================
// ១. ជួសជុលម៉ោង SRT កុំឱ្យលោតខុសលើសប្រវែងវីដេអូពិតប្រាកដ
// ============================================================================
function fixSrtTimestamps(srtText, videoDurationSec) {
  const blocks = (srtText || '').trim().split(/\r?\n\s*\r?\n/);
  const fixedBlocks = [];
  let idx = 1;

  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    if (lines.length >= 3 && lines[1].includes('-->')) {
      const [startStr, endStr] = lines[1].split('-->');
      let start = parseSrtTime(startStr);
      let end = parseSrtTime(endStr);

      if (
        videoDurationSec > 0 &&
        videoDurationSec < 120 &&
        start > videoDurationSec
      ) {
        start = start / 60;
        end = end / 60;
      }
      if (videoDurationSec > 0 && end > videoDurationSec) {
        end = videoDurationSec;
      }

      const text = lines.slice(2).join('\n').trim();
      if (text && end > start) {
        fixedBlocks.push(
          `${idx}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${text}`
        );
        idx++;
      }
    }
  }
  return fixedBlocks.join('\n\n');
}

// ============================================================================
// ២. បង្កើតសំឡេងខ្មែរ (ប្រុស Piseth / ស្រី Sreymom) + Google TTS Fallback
// ============================================================================
async function synthesizeKhmerVoice(text, gender, outMp3) {
  const cleanText = cleanKhmerTextForTts(text);
  if (!cleanText) return false;

  fs.mkdirSync(path.dirname(outMp3), { recursive: true });
  const voiceName =
    gender === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';

  try {
    const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
    const tts = new MsEdgeTTS();
    await tts.setMetadata(
      voiceName,
      OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3
    );
    const streamResult = tts.toStream(cleanText);
    const readable = streamResult.audioStream || streamResult;

    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(outMp3);
      readable.pipe(ws);
      ws.on('finish', resolve);
      ws.on('error', reject);
      readable.on('error', reject);
    });
    if (fs.existsSync(outMp3) && fs.statSync(outMp3).size > 100) return true;
  } catch (e) {
    console.error('MsEdgeTTS error, switching to Google TTS:', e.message);
  }

  try {
    const chunks = cleanText.match(/.{1,180}(?:\s|$)/g) || [
      cleanText.slice(0, 180),
    ];
    const buffers = [];

    for (const chunk of chunks.slice(0, 5)) {
      const q = encodeURIComponent(chunk.trim());
      if (!q) continue;
      const gUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${q}&tl=km&client=tw-ob`;
      const resp = await fetch(gUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      if (resp.ok) {
        buffers.push(Buffer.from(await resp.arrayBuffer()));
      }
    }

    if (buffers.length > 0) {
      fs.writeFileSync(outMp3, Buffer.concat(buffers));
      if (fs.existsSync(outMp3) && fs.statSync(outMp3).size > 100) return true;
    }
  } catch (err2) {
    console.error('Google TTS fallback failed:', err2.message);
  }
  return false;
}

async function getAudioDurationSec(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      filePath,
    ]);
    const val = parseFloat(stdout.trim());
    return Number.isFinite(val) ? val : 0;
  } catch {
    return 0;
  }
}

// ============================================================================
// ៣. លាយសំឡេងខ្មែរចូល MP4 + រក្សា .SRT + ជម្រើស burn អក្សរខ្មែរជាប់វីដេអូ
// ============================================================================
async function mixKhmerAudioIntoVideo(
  inputVideoPath,
  srtText,
  voiceMode,
  tempDir,
  outputVideoPath,
  options = {}
) {
  if (voiceMode === 'none' || !srtText) return false;

  const {
    burnSubtitles = true,
    outputSrtPath = null,
    bgVolume = 0.12,
    voiceVolume = 1.6,
    fontName = 'Noto Sans Khmer',
    fontSize = 18,
    delogoBox = null,
  } = options;

  fs.mkdirSync(tempDir, { recursive: true });
  fs.mkdirSync(path.dirname(outputVideoPath), { recursive: true });

  const normalizedSrt = fixSrtTimestamps(srtText, 0) || srtText.trim();
  const resolvedSrtPath =
    outputSrtPath || path.join(tempDir, 'khmer_subtitles.srt');
  fs.mkdirSync(path.dirname(resolvedSrtPath), { recursive: true });
  fs.writeFileSync(resolvedSrtPath, normalizedSrt, 'utf8');

  const blocks = normalizedSrt.split(/\r?\n\s*\r?\n/);
  const audioClips = [];

  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i].split(/\r?\n/);
    if (lines.length < 3 || !lines[1].includes('-->')) continue;

    const [startStr] = lines[1].split('-->');
    const startSec = parseSrtTime(startStr);
    const rawLine = lines.slice(2).join(' ').trim();

    let gender = 'female';
    if (
      voiceMode === 'male' ||
      rawLine.includes('[M]') ||
      rawLine.includes('[ប្រុស]')
    ) {
      gender = 'male';
    } else if (
      voiceMode === 'dual' &&
      !rawLine.includes('[F]') &&
      !rawLine.includes('[ស្រី]')
    ) {
      gender = i % 2 === 0 ? 'female' : 'male';
    }

    const clipPath = path.join(tempDir, `kh_voice_${i}.mp3`);
    const ok = await synthesizeKhmerVoice(rawLine, gender, clipPath);
    if (ok) {
      const durSec = await getAudioDurationSec(clipPath);
      audioClips.push({
        path: clipPath,
        startSec,
        durSec,
      });
    }
  }

  if (audioClips.length === 0) return false;

  const voiceTrackPath = path.join(tempDir, 'kh_voice_track.wav');
  const voiceArgs = ['-y', '-threads', '1'];
  const voiceFilters = [];
  const voiceMixLabels = [];
  let prevEndSec = 0;

  audioClips.forEach((clip, idx) => {
    voiceArgs.push('-i', clip.path);
    const safeStartSec = Math.max(clip.startSec, prevEndSec);
    const delayMs = Math.round(safeStartSec * 1000);
    if (clip.durSec > 0) {
      prevEndSec = safeStartSec + clip.durSec + 0.08;
    }
    voiceFilters.push(
      `[${idx}:a]aresample=24000,adelay=${delayMs}|${delayMs},volume=${voiceVolume}[v${idx}]`
    );
    voiceMixLabels.push(`[v${idx}]`);
  });

  voiceFilters.push(
    `${voiceMixLabels.join('')}amix=inputs=${voiceMixLabels.length}:duration=longest:dropout_transition=2:normalize=0[vout]`
  );
  voiceArgs.push(
    '-filter_complex',
    voiceFilters.join(';'),
    '-map',
    '[vout]',
    '-ac',
    '2',
    '-ar',
    '44100',
    voiceTrackPath
  );

  await execFileAsync('ffmpeg', voiceArgs);

  const escapedSrt = escapeFfFilterPath(resolvedSrtPath);
  const videoFilters = [];
  const delogoFilter = buildSafeDelogoFilter(delogoBox);
  if (delogoFilter) videoFilters.push(delogoFilter);
  if (burnSubtitles) {
    videoFilters.push(
      `subtitles='${escapedSrt}':force_style='FontName=${fontName},FontSize=${fontSize},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2'`
    );
  }

  const finalArgs = [
    '-y',
    '-threads',
    '1',
    '-i',
    inputVideoPath,
    '-i',
    voiceTrackPath,
    '-filter_complex',
    `[0:a]volume=${bgVolume}[bg];[1:a]volume=1.0[kh];[bg][kh]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[aout]`,
    '-map',
    '0:v',
    '-map',
    '[aout]',
  ];

  if (videoFilters.length > 0) {
    finalArgs.push(
      '-vf',
      videoFilters.join(','),
      '-c:v',
      'libx264',
      '-crf',
      '20',
      '-preset',
      'veryfast'
    );
  } else {
    finalArgs.push('-c:v', 'copy');
  }

  finalArgs.push('-c:a', 'aac', '-b:a', '128k', outputVideoPath);

  await execFileAsync('ffmpeg', finalArgs);
  return fs.existsSync(outputVideoPath);
}

module.exports = {
  ApiKeyPool,
  DEFAULT_KEY_POOL,
  createApiKeyPool,
  callGeminiWithKeyPool,
  translateSrtWithKeyPool,
  fixSrtTimestamps,
  synthesizeKhmerVoice,
  buildSafeDelogoFilter,
  mixKhmerAudioIntoVideo,
};
