const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);
const router = express.Router();

const uploadDir = path.join(__dirname, 'uploads_dubber');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 500 * 1024 * 1024 }
});

const jobs = {};

// បញ្ជីម៉ូដែល Gemini ថ្មីៗ (ដក gemini-2.0-flash ចេញទាំងស្រុង)
const VALID_MODELS = [
  'gemini-3.8-flash',
  'gemini-2.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash'
];

function sanitizeModel(requestedModel) {
  if (!requestedModel || requestedModel.includes('2.0')) {
    return 'gemini-3.8-flash';
  }
  return requestedModel;
}

// ហៅ Gemini ដោយគាំទ្រ Multi-Key និង Auto-Fallback ម៉ូដែលថ្មី
async function callGeminiWithFallback(parts, apiKeys = [], requestedModel = '') {
  const validKeys = (Array.isArray(apiKeys) ? apiKeys : [apiKeys])
    .map(k => (k || '').trim())
    .filter(Boolean);

  if (validKeys.length === 0 && process.env.GEMINI_API_KEY) {
    validKeys.push(process.env.GEMINI_API_KEY.trim());
  }
  if (validKeys.length === 0) {
    throw new Error('មិនមាន GEMINI_API_KEY ទេ! សូមបញ្ចូល API Key ជាមុនសិន។');
  }

  const primary = sanitizeModel(requestedModel);
  const allModels = [...new Set([primary, ...VALID_MODELS])];
  let lastError = 'បរាជ័យក្នុងការភ្ជាប់ទៅ Gemini API';

  for (const key of validKeys) {
    for (const model of allModels) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0.2 }
          })
        });

        const data = await res.json();
        if (!res.ok) {
          lastError = data?.error?.message || `HTTP ${res.status}`;
          continue;
        }

        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (text.trim()) return text.trim();
      } catch (err) {
        lastError = err.message;
      }
    }
  }
  throw new Error(lastError);
}

// បង្កើតសំឡេងខ្មែរតាម MsEdgeTTS និងមាន Google TTS ជាជំនួយការពារ
async function synthesizeKhmerTTS(text, voiceType, outPath, speed = '1.0') {
  const cleanText = String(text || '').replace(/\\[.*?\\]/g, '').replace(/["'*#]/g, '').trim();
  if (!cleanText) return false;

  const voice = voiceType === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';
  const ratePct = Math.max(-30, Math.min(30, Math.round((parseFloat(speed || '1.0') - 1.0) * 100)));
  const rateStr = (ratePct >= 0 ? '+' : '') + ratePct + '%';

  // Use the installed Node package; do not depend on the Python edge-tts CLI.
  try {
    await fs.promises.unlink(outPath).catch(() => {});
    const { EdgeTTS } = require('node-edge-tts');
    const tts = new EdgeTTS({
      voice,
      lang: 'km-KH',
      outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
      rate: rateStr,
      timeout: 60000
    });
    await tts.ttsPromise(cleanText, outPath);
    const stat = await fs.promises.stat(outPath);
    if (stat.size > 100) return true;
    throw new Error('Edge TTS បានបង្កើតឯកសារសំឡេងទទេ');
  } catch (edgeError) {
    await fs.promises.unlink(outPath).catch(() => {});
  }

  // Google fallback: split long Khmer lines and verify that every response is audio.
  try {
    const chunks = [];
    let remaining = cleanText.replace(/\\s+/g, ' ').trim();
    while (remaining.length > 170) {
      let cut = remaining.lastIndexOf(' ', 170);
      if (cut < 80) cut = 170;
      chunks.push(remaining.slice(0, cut).trim());
      remaining = remaining.slice(cut).trim();
    }
    if (remaining) chunks.push(remaining);

    const audioParts = [];
    for (const chunk of chunks) {
      const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunk)}&tl=km&client=tw-ob`;
      const resp = await fetch(ttsUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://translate.google.com/' }
      });
      if (!resp.ok) throw new Error(`Google TTS HTTP ${resp.status}`);
      const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
      const audio = Buffer.from(await resp.arrayBuffer());
      if (audio.length <= 100 || (contentType && !contentType.includes('audio') && !contentType.includes('octet-stream'))) {
        throw new Error('Google TTS មិនបានផ្ញើទិន្នន័យសំឡេងត្រឹមត្រូវទេ');
      }
      audioParts.push(audio);
    }
    const combined = Buffer.concat(audioParts);
    if (combined.length <= 100) throw new Error('ឯកសារសំឡេងខ្មែរទទេ');
    await fs.promises.writeFile(outPath, combined);
    return true;
  } catch (googleError) {
    await fs.promises.unlink(outPath).catch(() => {});
    throw new Error(`បង្កើតសំឡេងខ្មែរមិនបាន (Edge TTS និង Google TTS): ${googleError.message}`);
  }
}

// ពិនិត្យប្រវែងវីដេអូ និងថាតើមាន audio stream ដើមឬអត់
async function probeMedia(inputPath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration:stream=codec_type',
      '-of', 'json', inputPath
    ], { timeout: 20000, maxBuffer: 2 * 1024 * 1024 });
    const info = JSON.parse(stdout || '{}');
    const duration = Number(info?.format?.duration) || 30;
    const hasAudio = Array.isArray(info?.streams) && info.streams.some(s => s.codec_type === 'audio');
    return { duration, hasAudio };
  } catch (error) {
    throw new Error(`អានព័ត៌មានវីដេអូ/សំឡេងមិនបាន៖ ${error.message}`);
  }
}

// 1. API បកប្រែ និងបញ្ចូលសំឡេង (/nd-api/dub)
router.post('/nd-api/dub', upload.single('video'), async (req, res) => {
  try {
    let sourcePath = '';
    if (req.file) {
      sourcePath = req.file.path;
    } else if (req.body.serverPath) {
      const candidate = path.join(__dirname, req.body.serverPath.replace(/^\/+/, ''));
      if (fs.existsSync(candidate)) sourcePath = candidate;
    }

    if (!sourcePath) {
      return res.json({ success: false, error: 'សូមជ្រើសរើសឯកសារវីដេអូជាមុនសិន!' });
    }

    const dubId = 'dub_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    let parsedKeys = [];
    try {
      parsedKeys = req.body.apiKeys ? JSON.parse(req.body.apiKeys) : [];
    } catch (e) {}

    const config = {
      customTitle: (req.body.customTitle || '').trim(),
      titleColor: req.body.titleColor || '#facc15',
      autoTitle: req.body.autoTitle !== 'false',
      autoBlur: req.body.autoBlur !== 'false',
      blurHeightMode: req.body.blurHeightMode || 'auto',
      burnSub: req.body.burnSub !== 'false',
      subFontSize: parseInt(req.body.subFontSize || '30', 10),
      voiceMode: req.body.voiceMode || 'dual',
      speedFactor: req.body.speedFactor || '1.0',
      apiKeys: parsedKeys,
      model: sanitizeModel(req.body.model),
      isTempUpload: Boolean(req.file)
    };

    jobs[dubId] = {
      status: 'processing',
      progress: 15,
      step: 'កំពុងរៀបចំឯកសារវីដេអូ...',
      srt: '',
      videoUrl: '',
      detectedTitle: config.customTitle,
      error: '',
      done: false
    };

    res.json({ success: true, dubId });
    runDubJob(dubId, sourcePath, config);
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// 2. API កាត់វីដេអូជាភាគ (/nd-api/split)
router.post('/nd-api/split', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.json({ success: false, error: 'សូមជ្រើសរើសវីដេអូដើម្បីកាត់!' });

    const splitId = 'split_' + Date.now();
    const minutes = parseInt(req.body.splitMinutes || '5', 10);
    const segmentSec = Math.max(60, minutes * 60);

    jobs[splitId] = {
      status: 'processing',
      progress: 20,
      step: 'កំពុងកាត់បំបែកវីដេអូជាភាគ...',
      parts: [],
      error: '',
      done: false
    };

    res.json({ success: true, splitId });

    (async () => {
      const partDir = path.join(uploadDir, splitId);
      fs.mkdirSync(partDir, { recursive: true });
      try {
        const outPattern = path.join(partDir, 'part_%03d.mp4');
        await execFileAsync('ffmpeg', [
          '-y', '-i', req.file.path, '-c', 'copy', '-map', '0',
          '-segment_time', String(segmentSec), '-f', 'segment', '-reset_timestamps', '1',
          outPattern
        ], { timeout: 300000 });

        const files = fs.readdirSync(partDir).filter(f => f.endsWith('.mp4')).sort();
        const parts = files.map((f, idx) => ({
          name: `ភាគទី ${idx + 1} (${f})`,
          serverPath: `/uploads_dubber/${splitId}/${f}`
        }));

        jobs[splitId].progress = 100;
        jobs[splitId].status = 'done';
        jobs[splitId].done = true;
        jobs[splitId].step = `កាត់បាន ${parts.length} ភាគរួចរាល់!`;
        jobs[splitId].parts = parts;
      } catch (e) {
        jobs[splitId].status = 'error';
        jobs[splitId].done = true;
        jobs[splitId].error = e.message;
      } finally {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      }
    })();
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// 3. API ពិនិត្យភាគរយដំណើរការ (/nd-api/status/:id ឬ /nd-api/job/:id)
router.get(['/nd-api/status/:id', '/nd-api/job/:id'], (req, res) => {
  const job = jobs[req.params.id];
  if (!job) return res.json({ status: 'error', error: 'រកមិនឃើញកិច្ចការនេះទេ', done: true });
  res.json({ ...job, done: job.done === true || job.status === 'done' || job.status === 'error' });
});

// 4. API ពិនិត្យទំហំផ្ទុក និងសម្អាត Server
router.get('/nd-api/storage', (req, res) => {
  try {
    let totalBytes = 0;
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const item of fs.readdirSync(dir)) {
        const full = path.join(dir, item);
        const st = fs.statSync(full);
        if (st.isDirectory()) walk(full);
        else totalBytes += st.size;
      }
    };
    walk(uploadDir);
    const mb = (totalBytes / (1024 * 1024)).toFixed(1);
    res.json({ sizeText: `${mb} MB`, totalBytes });
  } catch (e) {
    res.json({ sizeText: '0 MB' });
  }
});

router.post('/nd-api/clean-storage', (req, res) => {
  try {
    if (fs.existsSync(uploadDir)) {
      fs.rmSync(uploadDir, { recursive: true, force: true });
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    res.json({ success: true });
  } catch (e) {
    res.json({ success: false, error: e.message });
  }
});

async function runDubJob(dubId, inputPath, config) {
  const workDir = path.join(uploadDir, dubId);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    jobs[dubId].progress = 25;
    jobs[dubId].step = 'កំពុងបំបែកសំឡេងចេញពីវីដេអូ...';

    const audioPath = path.join(workDir, 'source.mp3');
    await execFileAsync('ffmpeg', [
      '-y', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audioPath
    ]);

    jobs[dubId].progress = 40;
    jobs[dubId].step = 'កំពុងស្កេន និងបកប្រែជាភាសាខ្មែរ...';

    const audioBase64 = fs.readFileSync(audioPath).toString('base64');
    const prompt = `ស្តាប់សំឡេងក្នុងឯកសារនេះ រួចបកប្រែការសន្ទនាទាំងអស់ទៅជាភាសាខ្មែរធម្មជាតិ ក្នុងទម្រង់ SRT ត្រឹមត្រូវ។
សម្គាល់ភេទអ្នកនិយាយនៅខាងមុខអត្ថបទនីមួយៗដោយប្រើ [F] សម្រាប់ស្រី ឬ [M] សម្រាប់ប្រុស។
ឧទាហរណ៍៖
1
00:00:01,000 --> 00:00:03,500
[F] សួស្តី! តើបងទៅណាហ្នឹង?

2
00:00:04,000 --> 00:00:06,500
[M] បងកំពុងទៅផ្សារទិញម្ហូប។

ផ្តល់តែទម្រង់ SRT ប៉ុណ្ណោះ កុំសរសេរពាក្យពន្យល់ផ្សេងទៀត។`;

    const rawText = await callGeminiWithFallback([
      { text: prompt },
      { inlineData: { mimeType: 'audio/mp3', data: audioBase64 } }
    ], config.apiKeys, config.model);

    const cleanSrt = rawText.replace(/```srt|```/g, '').trim();
    jobs[dubId].srt = cleanSrt;

    let storyTitle = config.customTitle;
    if (!storyTitle && config.autoTitle) {
      try {
        storyTitle = await callGeminiWithFallback([
          { text: `បង្កើតចំណងជើងរឿងខ្លីជាភាសាខ្មែរដែលទាក់ទាញ (មិនលើសពី ៨ ពាក្យ) ផ្អែកលើអត្ថបទខាងក្រោម ដោយផ្តល់តែចំណងជើងប៉ុណ្ណោះ៖\n${cleanSrt.slice(0, 600)}` }
        ], config.apiKeys, config.model);
        storyTitle = storyTitle.replace(/["'*#]/g, '').trim();
      } catch (e) {
        storyTitle = 'រឿងនិទានអប់រំខ្លី';
      }
    }
    jobs[dubId].detectedTitle = storyTitle;

    jobs[dubId].progress = 65;
    jobs[dubId].step = 'កំពុងបង្កើតសំឡេងនិយាយភាសាខ្មែរ...';

    const blocks = cleanSrt.split(/\n\s*\n/).filter(Boolean);
    const ttsClips = [];

    if (config.voiceMode !== 'srt_only') {
      for (let i = 0; i < blocks.length; i++) {
        const lines = blocks[i].split('\n');
        if (lines.length < 3) continue;
        const timeMatch = lines[1].match(/(\d{2}):(\d{2}):(\d{2}),(\d{3})/);
        if (!timeMatch) continue;

        const startSec = (+timeMatch[1]) * 3600 + (+timeMatch[2]) * 60 + (+timeMatch[3]) + (+timeMatch[4]) / 1000;
        const rawLine = lines.slice(2).join(' ');
        const isMale = config.voiceMode === 'male' || (config.voiceMode === 'dual' && rawLine.includes('[M]'));
        const clipPath = path.join(workDir, `tts_${i}.mp3`);

        const ok = await synthesizeKhmerTTS(rawLine, isMale ? 'male' : 'female', clipPath, config.speedFactor);
        if (ok) ttsClips.push({ path: clipPath, startMs: Math.round(startSec * 1000) });
      }
    }

    jobs[dubId].progress = 85;
    jobs[dubId].step = 'កំពុងរួមបញ្ចូលវីដេអូ 9:16 និងសំឡេងខ្មែរ...';

    if (config.voiceMode !== 'srt_only' && ttsClips.length === 0) {
      throw new Error('មិនអាចបង្កើតសំឡេងខ្មែរបានទេ។ សូមពិនិត្យសេវា TTS ហើយសាកល្បងម្ដងទៀត។');
    }

    const cleanSubSrt = cleanSrt.replace(/\\[F\\]|\\[M\\]/g, '').trim();
    const srtFilePath = path.join(workDir, 'sub.srt');
    fs.writeFileSync(srtFilePath, cleanSubSrt, 'utf8');

    const mediaInfo = await probeMedia(inputPath);
    const outputFileName = `dubbed_${Date.now()}.mp4`;
    const outputFullPath = path.join(uploadDir, outputFileName);

    const ffArgs = ['-y', '-i', inputPath];
    ttsClips.forEach(c => ffArgs.push('-i', c.path));

    // A silent source track is added when the uploaded video has no audio stream.
    let originalAudioIndex = 0;
    if (ttsClips.length > 0 && !mediaInfo.hasAudio) {
      originalAudioIndex = ttsClips.length + 1;
      ffArgs.push(
        '-f', 'lavfi', '-t', String(Math.max(1, mediaInfo.duration)),
        '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100'
      );
    }

    const filterParts = [];
    let videoLabel = '0:v:0';
    const blurRatio = config.blurHeightMode === 'small' ? 0.11 : config.blurHeightMode === 'large' ? 0.22 : 0.16;
    filterParts.push('[0:v:0]scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black,setsar=1[scaled]');
    videoLabel = '[scaled]';

    if (config.autoBlur) {
      filterParts.push(`[scaled]split[base][blurSource]`);
      filterParts.push(`[blurSource]crop=iw:trunc(ih*${blurRatio}/2)*2:0:trunc(ih*0.76/2)*2,boxblur=15:5[blurred]`);
      filterParts.push('[base][blurred]overlay=0:H*0.76[videoBlurred]');
      videoLabel = '[videoBlurred]';
    }

    if (config.burnSub) {
      const escapedSrt = srtFilePath.replace(/\\\\/g, '/').replace(/:/g, '\\\\:').replace(/'/g, "\\\\'");
      const fSize = Math.max(12, Math.round(config.subFontSize * 0.52));
      filterParts.push(`${videoLabel}subtitles='${escapedSrt}':force_style='FontName=Noto Sans Khmer,FontSize=${fSize},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,MarginV=75'[vout]`);
    } else {
      filterParts.push(`${videoLabel}null[vout]`);
    }

    if (ttsClips.length > 0) {
      const baseLabel = '[originalAudio]';
      filterParts.push(`[${originalAudioIndex}:a]volume=0.15${baseLabel}`);
      const mixLabels = [baseLabel];
      ttsClips.forEach((c, idx) => {
        const label = `[khmerVoice${idx}]`;
        filterParts.push(`[${idx + 1}:a]adelay=${c.startMs}|${c.startMs},volume=1.3${label}`);
        mixLabels.push(label);
      });
      filterParts.push(`${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=2:normalize=0,apad=whole_dur=${Math.max(1, mediaInfo.duration)}[aout]`);
      ffArgs.push('-filter_complex', filterParts.join(';'), '-map', '[vout]', '-map', '[aout]');
    } else {
      ffArgs.push('-filter_complex', filterParts.join(';'), '-map', '[vout]', '-map', '0:a?');
    }

    const timeoutMs = Math.min(45 * 60 * 1000, Math.max(15 * 60 * 1000, mediaInfo.duration * 8000));
    ffArgs.push(
      '-map_metadata', '0',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
      '-t', String(Math.max(1, mediaInfo.duration)),
      '-movflags', '+faststart',
      '-max_muxing_queue_size', '2048',
      outputFullPath
    );
    await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', ffArgs, {
      timeout: timeoutMs,
      maxBuffer: 30 * 1024 * 1024
    });

    const outputStat = await fs.promises.stat(outputFullPath);
    if (outputStat.size < 1024) throw new Error('FFmpeg បានបង្កើត MP4 ទទេ ឬមិនពេញលេញ');

    jobs[dubId].progress = 100;
    jobs[dubId].status = 'done';
    jobs[dubId].done = true;
    jobs[dubId].step = 'បកប្រែ និងបញ្ចូលសំឡេងខ្មែររួចរាល់!';
    jobs[dubId].videoUrl = `/uploads_dubber/${outputFileName}`;
  } catch (err) {
    jobs[dubId].status = 'error';
    jobs[dubId].done = true;
    const detail = [err.message, err.stderr].filter(Boolean).join('\\n');
    jobs[dubId].error = detail.slice(-6000) || 'ដំណើរការវីដេអូបរាជ័យ';
  } finally {
    if (config.isTempUpload && fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

module.exports = router;
  
