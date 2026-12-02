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

const tasks = {};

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
async function synthesizeKhmerTTS(text, voiceType, outPath) {
  const cleanText = text.replace(/\[.*?\]/g, '').replace(/["'*#]/g, '').trim();
  if (!cleanText) return false;

  const voice = voiceType === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';
  try {
    await execFileAsync('edge-tts', [
      '--voice', voice,
      '--rate=+5%',
      '--text', cleanText,
      '--write-media', outPath
    ], { timeout: 30000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 100) return true;
  } catch (e) {
    // បន្តទៅ Google TTS fallback
  }

  try {
    const encoded = encodeURIComponent(cleanText.slice(0, 200));
    const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encoded}&tl=km&client=tw-ob`;
    const resp = await fetch(ttsUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (resp.ok) {
      const buf = Buffer.from(await resp.arrayBuffer());
      fs.writeFileSync(outPath, buf);
      return true;
    }
  } catch (e) {
    return false;
  }
  return false;
}

// API ចាប់ផ្តើមដំណើរការបកប្រែ និងបញ្ចូលសំឡេង
router.post('/api/nice-dub/start', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'សូមជ្រើសរើសឯកសារវីដេអូ!' });

    const dubId = 'dub_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const config = {
      title: (req.body.title || '').trim(),
      titleColor: req.body.titleColor || '#FFD700',
      voiceMode: req.body.voiceMode || 'dual',
      blurMode: req.body.blurMode || 'auto',
      apiKeys: req.body.apiKeys ? JSON.parse(req.body.apiKeys) : [],
      model: sanitizeModel(req.body.model)
    };

    tasks[dubId] = {
      status: 'processing',
      progress: 10,
      step: 'កំពុងរៀបចំឯកសារវីដេអូ...',
      srt: '',
      outputUrl: '',
      error: ''
    };

    res.json({ dubId });
    processDubTask(dubId, req.file.path, config);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ពិនិត្យភាគរយដំណើរការ
router.get('/api/nice-dub/status/:dubId', (req, res) => {
  const task = tasks[req.params.dubId];
  if (!task) return res.status(404).json({ error: 'រកមិនឃើញកិច្ចការនេះទេ' });
  res.json(task);
});

async function processDubTask(dubId, inputPath, config) {
  const workDir = path.join(uploadDir, dubId);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    tasks[dubId].progress = 20;
    tasks[dubId].step = 'កំពុងបំបែកសំឡេងចេញពីវីដេអូ...';

    const audioPath = path.join(workDir, 'source.mp3');
    await execFileAsync('ffmpeg', [
      '-y', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audioPath
    ]);

    tasks[dubId].progress = 35;
    tasks[dubId].step = 'កំពុងស្កេន និងបកប្រែជាភាសាខ្មែរ...';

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
    tasks[dubId].srt = cleanSrt;

    // បង្កើតចំណងជើងស្វ័យប្រវត្តិ បើអ្នកប្រើប្រាស់ទុកទទេ
    let storyTitle = config.title;
    if (!storyTitle) {
      try {
        storyTitle = await callGeminiWithFallback([
          { text: `បង្កើតចំណងជើងរឿងខ្លីជាភាសាខ្មែរដែលទាក់ទាញ (មិនលើសពី ៨ ពាក្យ) ផ្អែកលើអត្ថបទខាងក្រោម ដោយផ្តល់តែចំណងជើងប៉ុណ្ណោះ៖\n${cleanSrt.slice(0, 600)}` }
        ], config.apiKeys, config.model);
        storyTitle = storyTitle.replace(/["'*#]/g, '').trim();
      } catch (e) {
        storyTitle = 'រឿងនិទានអប់រំខ្លី';
      }
    }

    tasks[dubId].progress = 65;
    tasks[dubId].step = 'កំពុងបង្កើតសំឡេងនិយាយភាសាខ្មែរ...';

    const blocks = cleanSrt.split(/\n\s*\n/).filter(Boolean);
    const ttsClips = [];

    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i].split('\n');
      if (lines.length < 3) continue;
      const timeMatch = lines[1].match(/(\d{2}):(\d{2}):(\d{2}),(\d{3})/);
      if (!timeMatch) continue;

      const startSec = (+timeMatch[1]) * 3600 + (+timeMatch[2]) * 60 + (+timeMatch[3]) + (+timeMatch[4]) / 1000;
      const rawLine = lines.slice(2).join(' ');
      const isMale = config.voiceMode === 'male' || (config.voiceMode === 'dual' && rawLine.includes('[M]'));
      const clipPath = path.join(workDir, `tts_${i}.mp3`);

      const ok = await synthesizeKhmerTTS(rawLine, isMale ? 'male' : 'female', clipPath);
      if (ok) ttsClips.push({ path: clipPath, startMs: Math.round(startSec * 1000) });
    }

    tasks[dubId].progress = 85;
    tasks[dubId].step = 'កំពុងរួមបញ្ចូលវីដេអូ 9:16 បិទព្រិល និងសំឡេងខ្មែរ...';

    const cleanSubSrt = cleanSrt.replace(/\[F\]|\[M\]/g, '').trim();
    const srtFilePath = path.join(workDir, 'sub.srt');
    fs.writeFileSync(srtFilePath, cleanSubSrt, 'utf8');

    const outputFileName = `dubbed_${Date.now()}.mp4`;
    const outputFullPath = path.join(uploadDir, outputFileName);

    const ffArgs = ['-y', '-i', inputPath];
    ttsClips.forEach(c => ffArgs.push('-i', c.path));

    let filterComplex = `[0:v]scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black`;
    if (config.blurMode !== 'off') {
      filterComplex += `,split[base][blursrc];[blursrc]crop=iw:ih*0.16:0:ih*0.76,boxblur=15:5[blurred];[base][blurred]overlay=0:H*0.76`;
    }
    const escapedSrt = srtFilePath.replace(/\\/g, '/').replace(/:/g, '\\:');
    filterComplex += `,subtitles='${escapedSrt}':force_style='FontName=Noto Sans Khmer,FontSize=15,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,MarginV=75'[vout];`;

    if (ttsClips.length > 0) {
      filterComplex += `[0:a]volume=0.15[orig];`;
      const mixLabels = ['[orig]'];
      ttsClips.forEach((c, idx) => {
        const lbl = `[a${idx}]`;
        filterComplex += `[${idx + 1}:a]adelay=${c.startMs}|${c.startMs},volume=1.3${lbl};`;
        mixLabels.push(lbl);
      });
      filterComplex += `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=0[aout]`;
      ffArgs.push('-filter_complex', filterComplex, '-map', '[vout]', '-map', '[aout]');
    } else {
      filterComplex = filterComplex.slice(0, -1);
      ffArgs.push('-filter_complex', filterComplex, '-map', '[vout]', '-map', '0:a?');
    }

    ffArgs.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-c:a', 'aac', '-b:a', '128k', outputFullPath);
    await execFileAsync('ffmpeg', ffArgs, { timeout: 180000 });

    tasks[dubId].progress = 100;
    tasks[dubId].status = 'done';
    tasks[dubId].step = 'បកប្រែ និងបញ្ចូលសំឡេងរួចរាល់!';
    tasks[dubId].outputUrl = `/uploads_dubber/${outputFileName}`;
  } catch (err) {
    tasks[dubId].status = 'error';
    tasks[dubId].error = err.message;
  } finally {
    if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

module.exports = router;
    
