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

// Health Check ការពារកុំឱ្យ Render Deploy Timed Out
router.get(['/api/health', '/nd-api/health'], (req, res) => {
  res.status(200).json({ ok: true, status: 'healthy', timestamp: Date.now() });
});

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

// បង្កើតសំឡេងខ្មែរតាម Edge-TTS (ប្រុស Piseth / ស្រី Sreymom) + Google TTS ជាជំនួយការពារ
async function synthesizeKhmerTTS(text, voiceType, outPath, speed = '1.0') {
  const cleanText = text.replace(/\[.*?\]/g, '').replace(/["'*#]/g, '').trim();
  if (!cleanText) return false;

  const voice = voiceType === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';
  const ratePct = Math.round((parseFloat(speed || 1.0) - 1.0) * 100);
  const rateStr = (ratePct >= 0 ? '+' : '') + ratePct + '%';

  // វិធីទី ១៖ Edge-TTS CLI
  try {
    await execFileAsync('edge-tts', [
      '--voice', voice,
      '--rate=' + rateStr,
      '--text', cleanText,
      '--write-media', outPath
    ], { timeout: 25000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return true;
  } catch (e) {}

  // វិធីទី ២៖ Python3 module edge_tts
  try {
    await execFileAsync('python3', [
      '-m', 'edge_tts',
      '--voice', voice,
      '--rate=' + rateStr,
      '--text', cleanText,
      '--write-media', outPath
    ], { timeout: 25000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return true;
  } catch (e) {}

  // វិធីទី ៣៖ Google TTS ជាជំនួយការពារ
  try {
    const encoded = encodeURIComponent(cleanText.slice(0, 160));
    const ttsUrl = `https://translate.googleapis.com/translate_tts?ie=UTF-8&q=${encoded}&tl=km&client=gtx`;
    const resp = await fetch(ttsUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    });
    if (resp.ok) {
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > 200) {
        fs.writeFileSync(outPath, buf);
        return true;
      }
    }
  } catch (e) {}

  return false;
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
      error: ''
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
      error: ''
    };

    res.json({ success: true, splitId });

    (async () => {
      const partDir = path.join(uploadDir, splitId);
      fs.mkdirSync(partDir, { recursive: true });
      try {
        const outPattern = path.join(partDir, 'part_%03d.mp4');
        await execFileAsync('ffmpeg', [
          '-y', '-threads', '1', '-i', req.file.path, '-c', 'copy', '-map', '0',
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
        jobs[splitId].step = `កាត់បាន ${parts.length} ភាគរួចរាល់!`;
        jobs[splitId].parts = parts;
      } catch (e) {
        jobs[splitId].status = 'error';
        jobs[splitId].error = e.message;
      } finally {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      }
    })();
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// 3. API ពិនិត្យភាគរយដំណើរការ
router.get(['/nd-api/status/:id', '/nd-api/job/:id'], (req, res) => {
  const job = jobs[req.params.id];
  if (!job) return res.json({ status: 'error', error: 'រកមិនឃើញកិច្ចការនេះទេ' });
  res.json(job);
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

// ផ្គុំសំឡេងនិយាយជាដុំតូចៗ ដោយបន្ថយសំឡេងចិនដើមនៅសល់ 5% និងដំឡើងសំឡេងខ្មែរ 250%
async function mergeAudioClipsLowRam(workDir, ttsClips, origAudioPath) {
  const BATCH_SIZE = 8;
  let currentMerged = origAudioPath;

  for (let i = 0; i < ttsClips.length; i += BATCH_SIZE) {
    const batch = ttsClips.slice(i, i + BATCH_SIZE);
    const nextMerged = path.join(workDir, `merged_step_${i}.mp3`);
    const args = ['-y', '-threads', '1', '-i', currentMerged];
    batch.forEach(c => args.push('-i', c.path));

    let filter = i === 0 ? `[0:a]aresample=24000,volume=0.05[base];` : `[0:a]aresample=24000,volume=1.0[base];`;
    const labels = ['[base]'];

    batch.forEach((c, idx) => {
      const lbl = `[a${idx}]`;
      filter += `[${idx + 1}:a]aresample=24000,adelay=${c.startMs}|${c.startMs},volume=2.5${lbl};`;
      labels.push(lbl);
    });

    filter += `${labels.join('')}amix=inputs=${labels.length}:duration=first:dropout_transition=0:normalize=0[aout]`;
    args.push('-filter_complex', filter, '-map', '[aout]', '-ac', '1', '-ar', '24000', '-b:a', '64k', nextMerged);

    await execFileAsync('ffmpeg', args, { timeout: 120000 });

    if (currentMerged !== origAudioPath && fs.existsSync(currentMerged)) {
      fs.unlinkSync(currentMerged);
    }
    batch.forEach(c => {
      if (fs.existsSync(c.path)) fs.unlinkSync(c.path);
    });

    currentMerged = nextMerged;
  }

  return currentMerged;
}

async function runDubJob(dubId, inputPath, config) {
  const workDir = path.join(uploadDir, dubId);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    jobs[dubId].progress = 25;
    jobs[dubId].step = 'កំពុងបំបែកសំឡេងចេញពីវីដេអូ...';

    const audioPath = path.join(workDir, 'source.mp3');
    await execFileAsync('ffmpeg', [
      '-y', '-threads', '1', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audioPath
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

    if (config.voiceMode !== 'srt_only' && ttsClips.length === 0) {
      throw new Error('មិនអាចបង្កើតសំឡេងខ្មែរបានទេ (TTS ជាប់គាំង)។ សូមពិនិត្យ edge-tts លើ Server។');
    }

    jobs[dubId].progress = 80;
    jobs[dubId].step = `កំពុងផ្គុំសំឡេងខ្មែរ (${ttsClips.length} ឃ្លា)...`;

    let finalAudioPath = '';
    if (ttsClips.length > 0) {
      finalAudioPath = await mergeAudioClipsLowRam(workDir, ttsClips, audioPath);
    }

    jobs[dubId].progress = 85;
    jobs[dubId].step = 'កំពុងរួមបញ្ចូលវីដេអូ 9:16 បិទព្រិល និងសំឡេងខ្មែរ...';

    const cleanSubSrt = cleanSrt.replace(/\[F\]|\[M\]/g, '').trim();
    const srtFilePath = path.join(workDir, 'sub.srt');
    fs.writeFileSync(srtFilePath, cleanSubSrt, 'utf8');

    const outputFileName = `dubbed_${Date.now()}.mp4`;
    const outputFullPath = path.join(uploadDir, outputFileName);

    const ffArgs = [
      '-y',
      '-threads', '1',
      '-filter_threads', '1',
      '-filter_complex_threads', '1',
      '-i', inputPath
    ];

    if (finalAudioPath) {
      ffArgs.push('-i', finalAudioPath);
    }

    let filterComplex = `[0:v]scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black`;
    if (config.autoBlur) {
      const hRatio = config.blurHeightMode === 'small' ? 0.11 : config.blurHeightMode === 'large' ? 0.22 : 0.16;
      filterComplex += `,split[base][blursrc];[blursrc]crop=iw:ih*${hRatio}:0:ih*0.76,boxblur=12:4[blurred];[base][blurred]overlay=0:H*0.76`;
    }
    if (config.burnSub) {
      const escapedSrt = srtFilePath.replace(/\\/g, '/').replace(/:/g, '\\:');
      const fSize = Math.max(12, Math.round(config.subFontSize * 0.52));
      filterComplex += `,subtitles='${escapedSrt}':force_style='FontName=Noto Sans Khmer,FontSize=${fSize},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,MarginV=75'`;
    }
    filterComplex += `[vout]`;

    if (finalAudioPath) {
      ffArgs.push('-filter_complex', filterComplex, '-map', '[vout]', '-map', '1:a');
    } else {
      ffArgs.push('-filter_complex', filterComplex, '-map', '[vout]', '-map', '0:a?');
    }

    ffArgs.push(
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '26',
      '-bufsize', '1M',
      '-maxrate', '1500k',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-shortest',
      '-movflags', '+faststart',
      outputFullPath
    );

    await execFileAsync('ffmpeg', ffArgs, { timeout: 240000 });

    jobs[dubId].progress = 100;
    jobs[dubId].status = 'done';
    jobs[dubId].step = `បកប្រែ និងបញ្ចូលសំឡេងរួចរាល់ (${ttsClips.length} ឃ្លា)!`;
    jobs[dubId].videoUrl = `/uploads_dubber/${outputFileName}`;
  } catch (err) {
    jobs[dubId].status = 'error';
    jobs[dubId].error = err.message;
  } finally {
    if (config.isTempUpload && fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

module.exports = router;
      
