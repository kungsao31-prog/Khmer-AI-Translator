const express = require('express');
const router = express.Router();
const multer = require('multer');
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);
const fs = require('fs');
const path = require('path');

const BASE_DIR = path.join(__dirname, 'uploads', 'nice_dubber');
fs.mkdirSync(BASE_DIR, { recursive: true });

const upload = multer({ dest: path.join(BASE_DIR, 'tmp') });
const tasks = {};

function formatSrtTime(totalSeconds) {
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = Math.floor(totalSeconds % 60);
  const ms = Math.round((totalSeconds - Math.floor(totalSeconds)) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function parseSrtTime(timeStr) {
  if (!timeStr) return NaN;
  const cleaned = timeStr.trim().replace(',', '.').replace(/[^\d:.]/g, '');
  const parts = cleaned.split(':').filter(Boolean);
  if (parts.length === 3) {
    return (parseFloat(parts[0]) || 0) * 3600 + (parseFloat(parts[1]) || 0) * 60 + (parseFloat(parts[2]) || 0);
  }
  if (parts.length === 2) {
    return (parseFloat(parts[0]) || 0) * 60 + (parseFloat(parts[1]) || 0);
  }
  return NaN;
}

function parseSrtCues(srtText) {
  const blocks = srtText.trim().split(/\n\s*\n/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const timeLineIdx = lines.findIndex(l => l.includes('-->'));
    if (timeLineIdx !== -1 && lines.length > timeLineIdx + 1) {
      const [startStr, endStr] = lines[timeLineIdx].split('-->');
      const start = parseSrtTime(startStr);
      const end = parseSrtTime(endStr);
      const text = lines.slice(timeLineIdx + 1).join(' ').trim();
      if (text && Number.isFinite(start) && Number.isFinite(end) && end > start) {
        cues.push({ start, end, text });
      }
    }
  }
  return cues;
}

function shiftSrtTimestamps(srtText, offsetSeconds, startIndex) {
  const blocks = srtText.trim().split(/\n\s*\n/);
  let currentIndex = startIndex;
  const shiftedBlocks = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const timeLineIdx = lines.findIndex(l => l.includes('-->'));
    if (timeLineIdx !== -1 && lines.length > timeLineIdx + 1) {
      const [startStr, endStr] = lines[timeLineIdx].split('-->');
      const sVal = parseSrtTime(startStr);
      const eVal = parseSrtTime(endStr);
      if (Number.isFinite(sVal) && Number.isFinite(eVal) && eVal > sVal) {
        const newStart = formatSrtTime(sVal + offsetSeconds);
        const newEnd = formatSrtTime(eVal + offsetSeconds);
        const text = lines.slice(timeLineIdx + 1).join('\n').trim();
        if (text) {
          shiftedBlocks.push(`${currentIndex}\n${newStart} --> ${newEnd}\n${text}`);
          currentIndex++;
        }
      }
    }
  }
  return { text: shiftedBlocks.join('\n\n'), nextIndex: currentIndex };
}


// ហៅ Gemini ដោយគាំទ្រ Multi-Key និងគ្រប់ម៉ូដែល (3.1 ដល់ 3.8 Flash)
async function callGeminiWithFallback(apiKeys, modelName, parts) {
  const validKeys = (Array.isArray(apiKeys) ? apiKeys : [apiKeys])
    .map(k => (k || '').trim())
    .filter(Boolean);

  if (validKeys.length === 0 && process.env.GEMINI_API_KEY) {
    validKeys.push(process.env.GEMINI_API_KEY.trim());
  }
  if (validKeys.length === 0) throw new Error('សូមបន្ថែម Gemini API Key ក្នុង Settings ជាមុនសិន!');

  const allModels = [
    modelName || 'gemini-3.1-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.6-flash',
    'gemini-3.7-flash',
    'gemini-3.8-flash',
    'gemini-2.5-flash'
  ];
  let lastError = 'បរាជ័យក្នុងការភ្ជាប់ Gemini API';

  for (const key of validKeys) {
    for (const model of [...new Set(allModels)]) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts }] })
        });
        const data = await res.json();
        if (res.ok && data.candidates?.[0]?.content?.parts?.[0]?.text) {
          return data.candidates[0].content.parts[0].text;
        }
        lastError = data.error?.message || `HTTP ${res.status}`;
      } catch (e) {
        lastError = e.message;
      }
    }
  }
  throw new Error(lastError);
}

// ម៉ាស៊ីនដកស្រង់សំឡេង Groq Cloud Whisper Large v3
async function transcribeWithGroqWhisper(audioPath, groqApiKey) {
  const key = (groqApiKey || process.env.GROQ_API_KEY || '').trim();
  if (!key) throw new Error('មិនមាន Groq API Key');

  const formData = new FormData();
  const fileBuffer = fs.readFileSync(audioPath);
  formData.append('file', new Blob([fileBuffer], { type: 'audio/mp3' }), path.basename(audioPath));
  formData.append('model', 'whisper-large-v3');
  formData.append('response_format', 'srt');

  const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${key}` },
    body: formData
  });
  if (!res.ok) throw new Error(`Groq Error: ${res.status}`);
  return await res.text();
}

// ម៉ាស៊ីនបកប្រែ Google Translate Standard (ឥតគិតថ្លៃ មិនបាច់ប្រើ API Key)
async function translateTextWithGoogleFree(text) {
  if (!text || !text.trim()) return '';
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=km&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Google Translate HTTP ${res.status}`);
  const data = await res.json();
  return (data[0] || []).map(item => item[0]).join('').trim();
}

// ប្រព័ន្ធចាប់អក្សរបរទេសស្វ័យប្រវត្តិ (វាស់ទីតាំង/ទំហំតួអក្សរបរទេស + បង្កើតចំណងជើងរឿងខ្មែរ)
async function detectForeignSubtitleAndTitle(inputVideo, workDir, apiKeys, modelName, customTitle) {
  const sampleImg = path.join(workDir, 'ocr_sample.jpg');
  try {
    await execPromise(`ffmpeg -y -ss 00:00:03 -i "${inputVideo}" -vframes 1 -q:v 4 "${sampleImg}"`);
    if (!fs.existsSync(sampleImg)) {
      return { hasSub: true, yPct: 70, hPct: 14, title: customTitle || 'រឿងខ្លីអប់រំជីវិត' };
    }
    const imgBase64 = fs.readFileSync(sampleImg).toString('base64');
   
    const prompt = `មើលរូបភាពវីដេអូនេះ រួចឆ្លើយតបជា JSON សុទ្ធ (កុំដាក់ \`\`\`json) តាមទម្រង់៖{"hasSub": true, "yPct": 70, "hPct": 14, "title": "ចំណងជើងរឿងខ្មែរខ្លីៗ"}
    {"hasSub": true, "yPct": 70, "hPct": 14, "title": "ចំណងជើងរឿងខ្មែរខ្លីៗ"}
    
- yPct: ទីតាំងផ្នែកខាងលើនៃអក្សរបរទេសគិតជាភាគរយពីលើចុះក្រោម (50 ដល់ 92)
- hPct: កម្ពស់តួអក្សរបរទេសគិតជាភាគរយ (ចន្លោះពី 6 ដល់ 22 ឱ្យចាប់ត្រឹមទំហំតួអក្សរបរទេស មិនបាំងមុខតួអង្គ)
- title: បង្កើតចំណងជើងរឿងខ្មែរខ្លីៗ ៤-៨ ពាក្យ សមតាមសាច់រឿងក្នុងរូប`;

    const raw = await callGeminiWithFallback(apiKeys, modelName, [
      { text: prompt },
      { inlineData: { mimeType: 'image/jpeg', data: imgBase64 } }
    ]);
    const cleaned = raw.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(cleaned);
    return {
      hasSub: parsed.hasSub !== false,
      yPct: Math.min(92, Math.max(50, Number(parsed.yPct) || 78)),
      hPct: Math.min(24, Math.max(6, Number(parsed.hPct) || 11)),
      title: (customTitle && customTitle.trim()) ? customTitle.trim() : (parsed.title || 'រឿងខ្លីពិសេស')
    };
  } catch (e) {
    return {
      hasSub: true,
      yPct: 78,
      hPct: 11,
      title: (customTitle && customTitle.trim()) ? customTitle.trim() : 'រឿងខ្លីពិសេស'
    };
  }
}

async function synthesizeKhmerTTS(text, voiceName, ratePercent, outMp3) {
  const cleanText = text.replace(/[\[\]"'`$*#]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleanText) return false;
  const rateStr = ratePercent > 0 ? `+${ratePercent}%` : '+0%';

  // ១. សាកល្បងប្រើ MsEdgeTTS (សំឡេងប្រុស Piseth / ស្រី Sreymom)
  try {
    const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
    const tts = new MsEdgeTTS();
    await tts.setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(cleanText, { rate: rateStr });
    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(outMp3);
      audioStream.pipe(ws);
      ws.on('finish', resolve);
      ws.on('error', reject);
    });
    if (fs.existsSync(outMp3) && fs.statSync(outMp3).size > 200) return true;
  } catch (e) {}

  // ២. ប្រព័ន្ធបម្រុង Google TTS ភាសាខ្មែរ (ដើរ ១០០% ពេល MsEdgeTTS មានបញ្ហា)
  try {
    const chunks = cleanText.match(/.{1,180}(\s|$)/g) || [cleanText];
    const buffers = [];
    for (const part of chunks) {
      const q = part.trim();
      if (!q) continue;
      const gUrl = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=km&q=${encodeURIComponent(q)}`;
      const res = await fetch(gUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
      });
      if (res.ok) {
        const arrBuf = await res.arrayBuffer();
        buffers.push(Buffer.from(arrBuf));
      }
    }
    if (buffers.length > 0) {
      fs.writeFileSync(outMp3, Buffer.concat(buffers));
      if (fs.existsSync(outMp3) && fs.statSync(outMp3).size > 200) return true;
    }
  } catch (errGoogle) {}

  return false;
}

// បង្កើតឯកសារ ASS Subtitle (ចំណងជើងខាងលើជាប់រហូត + អក្សរខ្មែរជំនួសលើតំបន់ព្រិល)
function buildAssFile(assPath, cues, storyTitle, titleColorHex, showTopTitle, showKhmerSub, subBottomMarginPx, fontSize) {
  // បម្លែង #RRGGBB ទៅជាទម្រង់ ASS &H00BBGGRR
  let assTitleColor = '&H0000FFFF';
  if (titleColorHex && /^#[0-9A-Fa-f]{6}$/.test(titleColorHex)) {
    const r = titleColorHex.slice(1, 3);
    const g = titleColorHex.slice(3, 5);
    const b = titleColorHex.slice(5, 7);
    assTitleColor = `&H00${b}${g}${r}`.toUpperCase();
  }

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 720
PlayResY: 1280
WrapStyle: 1

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: TopTitle,Khmer OS Muol Light,36,${assTitleColor},&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,8,30,30,65,1
Style: KhmerSub,Khmer OS Siemreap,${fontSize},&H00FFFFFF,&H000000FF,&H00000000,&H90000000,-1,0,0,0,100,100,0,0,1,2.5,1,2,35,35,${subBottomMarginPx},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
    
  function toAssTime(sec) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    const cs = Math.floor((sec - Math.floor(sec)) * 100);
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  }

  let events = '';
  const maxEnd = cues.length > 0 ? Math.max(...cues.map(c => c.end)) + 10 : 7200;

  if (showTopTitle && storyTitle) {
    const cleanTitle = storyTitle.replace(/[\r\n]+/g, ' ').trim();
    const words = cleanTitle.split(' ');
    const mid = Math.ceil(words.length / 2);
    const safeTitle = words.length > 4
      ? `${words.slice(0, mid).join(' ')}\\N${words.slice(mid).join(' ')}`
      : cleanTitle;
    events += `Dialogue: 1,0:00:00.00,${toAssTime(maxEnd)},TopTitle,,0,0,0,,${safeTitle}\n`;
  }


  if (showKhmerSub) {
    for (const c of cues) {
      const cleanLine = c.text.replace(/\[M\]\s*|\[F\]\s*/g, '').replace(/[\r\n]+/g, '\\N');
      events += `Dialogue: 2,${toAssTime(c.start)},${toAssTime(c.end)},KhmerSub,,0,0,0,,${cleanLine}\n`;
    }
  }

  fs.writeFileSync(assPath, header + events, 'utf8');
}

// 1. មុខងារ Split៖ កាត់វីដេអូវែង ១-២ ម៉ោងជាភាគតូចៗ
router.post('/nd-api/split', upload.single('video'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'សូមជ្រើសរើសវីដេអូ!' });
  const splitMinutes = Math.max(1, parseInt(req.body.splitMinutes || '10', 10));
  const segmentSec = splitMinutes * 60;
  const originalName = req.file.originalname || 'video.mp4';
  const splitId = `split_${Date.now()}`;
  const outDir = path.join(BASE_DIR, 'splits', splitId);
  fs.mkdirSync(outDir, { recursive: true });

  tasks[splitId] = { progress: 15, status: 'កំពុងកាត់បំបែកវីដេអូជាភាគ...', done: false, parts: [], error: null };
  res.json({ success: true, splitId });

  try {
    const pattern = path.join(outDir, 'Part_%03d.mp4');
    await execPromise(`ffmpeg -y -i "${req.file.path}" -c copy -map 0 -f segment -segment_time ${segmentSec} -reset_timestamps 1 "${pattern}"`);
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);

    const files = fs.readdirSync(outDir).filter(f => f.endsWith('.mp4')).sort();
    const parts = files.map((f, idx) => {
      const st = fs.statSync(path.join(outDir, f));
      return {
        index: idx + 1,
        name: f,
        sizeMB: (st.size / (1024 * 1024)).toFixed(1),
        serverPath: path.join('splits', splitId, f),
        downloadUrl: `/nd-api/file/splits/${splitId}/${f}`
      };
    });

    tasks[splitId].progress = 100;
    tasks[splitId].status = `កាត់រួចរាល់ ${parts.length} ភាគ!`;
    tasks[splitId].parts = parts;
    tasks[splitId].originalName = originalName;
    tasks[splitId].done = true;
  } catch (err) {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    tasks[splitId].error = err.message;
    tasks[splitId].done = true;
  }
});

// 2. មុខងារ Dubbing 9:16 Studio (Auto OCR Blur + Khmer Sub + Auto Title + Male/Female Voice)
router.post('/nd-api/dub', upload.single('video'), (req, res) => {
  const existingPath = req.body.serverPath ? path.join(BASE_DIR, req.body.serverPath) : null;
  const inputVideo = req.file ? req.file.path : existingPath;
  const isFromSplit = Boolean(!req.file && existingPath);

  if (!inputVideo || !fs.existsSync(inputVideo)) {
    return res.status(400).json({ error: 'រកមិនឃើញឯកសារវីដេអូទេ!' });
  }

  let apiKeys = [];
  try { apiKeys = JSON.parse(req.body.apiKeys || '[]'); } catch (e) { apiKeys = [req.body.apiKeys]; }

  const config = {
    apiKeys,
    model: req.body.model || 'gemini-2.5-flash',
    targetLang: req.body.targetLang || 'Khmer',
    voiceMode: req.body.voiceMode || 'dual',
    femaleVoice: req.body.femaleVoice || 'km-KH-SreymomNeural',
    maleVoice: req.body.maleVoice || 'km-KH-PisethNeural',
    speedFactor: parseFloat(req.body.speedFactor || '1.25'),
    quality: req.body.quality || 'source',
    autoBlur: req.body.autoBlur !== 'false',
    blurHeightMode: req.body.blurHeightMode || 'auto',
    burnSub: req.body.burnSub !== 'false',
    autoTitle: req.body.autoTitle !== 'false',
    customTitle: req.body.customTitle || '',
    titleColor: req.body.titleColor || '#facc15',
        transcribeEngine: req.body.transcribeEngine || 'gemini',
    translateEngine: req.body.translateEngine || 'gemini',
    groqApiKey: (req.body.groqApiKey || '').trim(),
    autoFallback: req.body.autoFallback !== 'false',
    
  };

  const dubId = `dub_${Date.now()}`;
  tasks[dubId] = { progress: 12, status: 'កំពុងវិភាគអក្សរបរទេស និងចំណងជើង...', done: false, srt: '', videoUrl: '', detectedTitle: '', error: null };
  res.json({ success: true, dubId });

  runDubbingPipeline(dubId, inputVideo, isFromSplit, config);
});

async function runDubbingPipeline(dubId, inputVideo, isFromSplit, config) {
  const workDir = path.join(BASE_DIR, 'work', dubId);
  fs.mkdirSync(workDir, { recursive: true });
  const CHUNK_SECONDS = 180;

        tasks[dubId].status = `កំពុងបកប្រែកង់ទី ${i + 1} / ${chunks.length}...`;
      tasks[dubId].progress = Math.round(25 + ((i / Math.max(1, chunks.length)) * 35));

      const chunkPath = path.join(workDir, chunks[i]);
      const targetLanguageText = config.targetLang === 'Khmer' ? 'ខ្មែរធម្មជាតិ' : config.targetLang;
      const autoFallback = config.autoFallback !== false;
      let cleanRaw = '';

      // ១. សាកល្បងប្រើ Groq Whisper ប្រសិនបើអ្នកប្រើជ្រើសរើស Groq ជាម៉ាស៊ីនដកស្រង់សំឡេង
      if (config.transcribeEngine === 'groq') {
        try {
          const groqSrt = await transcribeWithGroqWhisper(chunkPath, config.groqApiKey);
          if (config.translateEngine === 'google') {
            const cuesTemp = parseSrtCues(groqSrt);
            const translatedLines = [];
            for (let cIdx = 0; cIdx < cuesTemp.length; cIdx++) {
              const kmText = await translateTextWithGoogleFree(cuesTemp[cIdx].text);
              translatedLines.push(`${cIdx + 1}\n${cuesTemp[cIdx].startRaw} --> ${cuesTemp[cIdx].endRaw}\n${kmText}`);
            }
            cleanRaw = translatedLines.join('\n\n');
          } else {
            const trPrompt = `បកប្រែអត្ថបទ SRT ខាងក្រោមនេះទៅជាភាសា${targetLanguageText} ដោយរក្សាម៉ោង និងលេខរៀងដដែល (កុំដាក់ \`\`\`srt)៖\n\n${groqSrt}`;
            cleanRaw = (await callGeminiWithFallback(config.apiKeys, config.model, [{ text: trPrompt }])).replace(/```srt|```/g, '').trim();
          }
        } catch (groqErr) {
          if (!autoFallback) throw groqErr;
        }
      }

      // ២. ប្រើ Gemini AI (ឬ Auto-Fallback ពេល Groq មានបញ្ហា)
      if (!cleanRaw) {
        try {
          const audioBase64 = fs.readFileSync(chunkPath).toString('base64');
          const prompt = config.voiceMode === 'dual'
            ? `ស្តាប់សំឡេងនេះ រួចបកប្រែជាភាសា${targetLanguageText} ក្នុងទម្រង់ SRT។ បើអ្នកនិយាយជាប្រុស ដាក់ [M] នៅខាងមុខអក្សរ បើស្រីដាក់ [F]។ សរសេរតែលេខរៀង ម៉ោង (00:00:00,000 --> 00:00:03,000) និងអក្សរបកប្រែប៉ុណ្ណោះ កុំដាក់ \`\`\`srt។`
            : `ស្តាប់សំឡេងនេះ រួចបកប្រែជាភាសា${targetLanguageText} ក្នុងទម្រង់ SRT។ សរសេរតែលេខរៀង ម៉ោង (00:00:00,000 --> 00:00:03,000) និងអក្សរបកប្រែប៉ុណ្ណោះ កុំដាក់ \`\`\`srt។`;

          const rawText = await callGeminiWithFallback(config.apiKeys, config.model, [
            { text: prompt },
            { inlineData: { mimeType: 'audio/mp3', data: audioBase64 } }
          ]);
          cleanRaw = rawText.replace(/```srt|```/g, '').trim();
        } catch (geminiErr) {
          // ៣. Auto-Fallback ចុងក្រោយ៖ ប្រើ Groq Whisper + Google Translate Free ពេល Gemini អស់ Quota គ្រប់ Key
          if (autoFallback && (config.groqApiKey || process.env.GROQ_API_KEY)) {
            const fallbackSrt = await transcribeWithGroqWhisper(chunkPath, config.groqApiKey);
            const cuesFallback = parseSrtCues(fallbackSrt);
            const fallbackLines = [];
            for (let cIdx = 0; cIdx < cuesFallback.length; cIdx++) {
              const kmText = await translateTextWithGoogleFree(cuesFallback[cIdx].text);
              fallbackLines.push(`${cIdx + 1}\n${cuesFallback[cIdx].startRaw} --> ${cuesFallback[cIdx].endRaw}\n${kmText}`);
            }
            cleanRaw = fallbackLines.join('\n\n');
          } else {
            throw geminiErr;
          }
        }
      }

      const shifted = shiftSrtTimestamps(cleanRaw, i * CHUNK_SECONDS, cueIndex);

      if (shifted.text) {
        finalSrt += (finalSrt ? '\n\n' : '') + shifted.text;
        cueIndex = shifted.nextIndex;
      }
      if (i < chunks.length - 1) await new Promise(r => setTimeout(r, 2500));
        
      const rawText = await callGeminiWithFallback(config.apiKeys, config.model, [
        { text: prompt },
        { inlineData: { mimeType: 'audio/mp3', data: audioBase64 } }
      ]);
      const cleanRaw = rawText.replace(/```srt|```/g, '').trim();
      const shifted = shiftSrtTimestamps(cleanRaw, i * CHUNK_SECONDS, cueIndex);

      if (shifted.text) {
        finalSrt += (finalSrt ? '\n\n' : '') + shifted.text;
        cueIndex = shifted.nextIndex;
      }
      if (i < chunks.length - 1) await new Promise(r => setTimeout(r, 2500));
    }

    const cleanSrt = finalSrt.replace(/\[M\]\s*|\[F\]\s*/g, '');
    tasks[dubId].srt = cleanSrt;

    if (config.voiceMode === 'srt_only') {
      if (!isFromSplit && fs.existsSync(inputVideo)) fs.unlinkSync(inputVideo);
      fs.rmSync(workDir, { recursive: true, force: true });
      tasks[dubId].progress = 100;
      tasks[dubId].status = 'បកប្រែអក្សរ .SRT រួចរាល់ ១០០%!';
      tasks[dubId].done = true;
      return;
    }

    // ជំហាន B: បង្កើតសំឡេងខ្មែរប្រុស-ស្រី
    const cues = parseSrtCues(finalSrt);
    const audioClips = [];
    const ratePct = Math.round((config.speedFactor - 1.0) * 60);

    for (let i = 0; i < cues.length; i++) {
      tasks[dubId].status = `កំពុងបញ្ចូលសំឡេងឃ្លាទី ${i + 1} / ${cues.length}...`;
      tasks[dubId].progress = Math.round(60 + ((i / Math.max(1, cues.length)) * 22));

      let voice = config.femaleVoice;
      let text = cues[i].text;
      if (config.voiceMode === 'male') {
        voice = config.maleVoice;
      } else if (config.voiceMode === 'dual') {
        if (text.includes('[M]')) voice = config.maleVoice;
        else if (text.includes('[F]')) voice = config.femaleVoice;
        else voice = i % 2 === 0 ? config.femaleVoice : config.maleVoice;
      }
      text = text.replace(/\[M\]|\[F\]/g, '').trim();

      const clipPath = path.join(workDir, `tts_${i}.mp3`);
      if (await synthesizeKhmerTTS(text, voice, ratePct, clipPath)) {
        audioClips.push({ path: clipPath, delayMs: Math.round(cues[i].start * 1000) });
      }
    }

    // ជំហាន C: ផ្គុំវីដេអូ 9:16 + បិទព្រិលលើអក្សរបរទេស + អក្សរខ្មែរជំនួស + ចំណងជើងខាងលើ
    tasks[dubId].status = 'កំពុងបិទព្រិលអក្សរបរទេស និងផ្គុំវីដេអូ 9:16...';
    tasks[dubId].progress = 85;

    const outDir = path.join(BASE_DIR, 'exports');
    fs.mkdirSync(outDir, { recursive: true });
    const outFileName = `Khmer916_${dubId}.mp4`;
    const outFilePath = path.join(outDir, outFileName);

    const outW = config.quality === '720p' ? 540 : 720;
    const outH = config.quality === '720p' ? 960 : 1280;

    let hPct = ocrInfo.hPct;
    if (config.blurHeightMode === 'small') hPct = 8;
    else if (config.blurHeightMode === 'medium') hPct = 13;
    else if (config.blurHeightMode === 'large') hPct = 18;

    const blurY = Math.round((ocrInfo.yPct / 100) * outH);
    const blurH = Math.min(outH - blurY - 10, Math.max(45, Math.round((hPct / 100) * outH)));
    const subMarginBottom = Math.max(75, Math.round(((1280 - ((blurY + blurH) * (1280 / outH))) + 8)));

    const assFile = path.join(workDir, 'overlay.ass');
    buildAssFile(assFile, cues, ocrInfo.title, config.titleColor, config.autoTitle, config.burnSub, subMarginBottom, config.subFontSize);
    const escAss = assFile.replace(/\\/g, '/').replace(/:/g, '\\:');

    let vFilterChain = `[0:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase,crop=${outW}:${outH},setsar=1[base];`;
    if (config.autoBlur) {
      const boxW = outW - 30;
      vFilterChain += `[base]split=2[bgv][fgv];[fgv]crop=${boxW}:${blurH}:15:${blurY},boxblur=16:2[blurred];[bgv][blurred]overlay=15:${blurY}[withblur];`;
    } else {
      vFilterChain += `[base]copy[withblur];`;
    }
    vFilterChain += `[withblur]ass='${escAss}'[vout]`;

    let inputs = `-i "${inputVideo}"`;
    let aFilters = ['[0:a]volume=0.12[bg]'];
    let aLabels = ['[bg]'];

    audioClips.forEach((c, idx) => {
      inputs += ` -i "${c.path}"`;
      aFilters.push(`[${idx + 1}:a]adelay=${c.delayMs}|${c.delayMs},volume=1.8[v${idx}]`);
      aLabels.push(`[v${idx}]`);
    });

    if (audioClips.length > 0) {
      aFilters.push(`${aLabels.join('')}amix=inputs=${aLabels.length}:duration=first:dropout_transition=2:normalize=0[aout]`);
    } else {
      aFilters = ['[0:a]acopy[aout]'];
    }

    const fullFilter = `${vFilterChain};${aFilters.join(';')}`;
    await execPromise(`ffmpeg -y -threads 1 ${inputs} -filter_complex "${fullFilter}" -map "[vout]" -map "[aout]" -c:v libx264 -preset ultrafast -crf 25 -c:a aac -b:a 128k "${outFilePath}"`);

    if (!isFromSplit && fs.existsSync(inputVideo)) fs.unlinkSync(inputVideo);
    fs.rmSync(workDir, { recursive: true, force: true });

    tasks[dubId].videoUrl = `/nd-api/file/exports/${outFileName}`;
    tasks[dubId].progress = 100;
    tasks[dubId].status = 'រួចរាល់ ១០០%!';
    tasks[dubId].done = true;

  } catch (err) {
    if (!isFromSplit && fs.existsSync(inputVideo)) fs.unlinkSync(inputVideo);
    fs.rmSync(workDir, { recursive: true, force: true });
    tasks[dubId].error = err.message;
    tasks[dubId].done = true;
  }
}

router.get('/nd-api/status/:id', (req, res) => {
  const t = tasks[req.params.id];
  if (!t) return res.status(404).json({ error: 'រកមិនឃើញការងារនេះទេ!' });
  res.json(t);
});

router.get('/nd-api/file/*', (req, res) => {
  const relPath = req.params[0];
  const fullPath = path.normalize(path.join(BASE_DIR, relPath));
  if (!fullPath.startsWith(BASE_DIR) || !fs.existsSync(fullPath)) {
    return res.status(404).send('រកមិនឃើញឯកសារទេ!');
  }
  res.download(fullPath, path.basename(fullPath));
});

router.get('/nd-api/storage', (req, res) => {
  let totalBytes = 0;
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else totalBytes += fs.statSync(p).size;
    }
  }
  walk(BASE_DIR);
  res.json({ mb: (totalBytes / (1024 * 1024)).toFixed(1) });
});

router.post('/nd-api/clean-storage', (req, res) => {
    if (fs.existsSync(BASE_DIR)) {
    fs.rmSync(BASE_DIR, { recursive: true, force: true });
    fs.mkdirSync(path.join(BASE_DIR, 'tmp'), { recursive: true });
  }
  res.json({ success: true });
});

module.exports = router;
