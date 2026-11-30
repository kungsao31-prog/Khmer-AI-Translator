const express = require('express');
const router = express.Router();
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);

let FFMPEG_BIN = 'ffmpeg';
try {
  const ffmpegStatic = require('ffmpeg-static');
  if (ffmpegStatic) FFMPEG_BIN = `"${ffmpegStatic}"`;
} catch (e) {}

const UPLOAD_DIR = path.join(__dirname, 'public', 'studio_files');
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}
router.use('/studio_files', express.static(UPLOAD_DIR));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.mp4';
    cb(null, `file_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`);
  }
});
const upload = multer({ storage });

// ១. Upload វីដេអូ និងពិនិត្យរយៈពេល
router.post('/api/studio/upload', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'សូមជ្រើសរើសវីដេអូជាមុនសិន' });
    const videoUrl = `/studio_files/${req.file.filename}`;
    const filePath = req.file.path;

    let duration = 0;
    try {
      const { stdout } = await execPromise(
        `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${filePath}"`
      );
      duration = parseFloat(stdout.trim()) || 0;
    } catch (err) {}

    res.json({ success: true, filename: req.file.filename, videoUrl, duration });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ២. មុខងារ Separate: បំបែកភ្លេង BGM ចេញពីសំឡេងនិយាយដើម
router.post('/api/studio/separate', async (req, res) => {
  try {
    const { filename } = req.body;
    const inputPath = path.join(UPLOAD_DIR, filename);
    if (!fs.existsSync(inputPath)) return res.status(404).json({ error: 'រកមិនឃើញវីដេអូទេ' });

    const bgmName = `bgm_${Date.now()}.mp3`;
    const bgmPath = path.join(UPLOAD_DIR, bgmName);

    const cmd = `${FFMPEG_BIN} -y -i "${inputPath}" -vn -af "pan=stereo|c0=c0-c1|c1=c1-c0,afftdn=nf=-25" -b:a 128k "${bgmPath}"`;
    await execPromise(cmd);

    res.json({ success: true, bgmUrl: `/studio_files/${bgmName}`, bgmFilename: bgmName });
  } catch (err) {
    res.status(500).json({ error: 'បំបែកភ្លេងមិនបានសម្រេច: ' + err.message });
  }
});

// ៣. មុខងារ Gemini: ស្តាប់សំឡេង + ស្កេនចាប់ទីតាំងអក្សរបរទេសគ្រប់កន្លែងលើវីដេអូ
router.post('/api/studio/transcribe-translate', async (req, res) => {
  try {
    const { filename, sourceLang = 'zh' } = req.body;
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return res.status(400).json({ error: 'មិនទាន់មាន GEMINI_API_KEY នៅក្នុង Render ទេ' });
    if (!filename) return res.status(400).json({ error: 'សូម Upload វីដេអូជាមុនសិន' });

    const inputPath = path.join(UPLOAD_DIR, filename);
    if (!fs.existsSync(inputPath)) return res.status(404).json({ error: 'រកមិនឃើញឯកសារវីដេអូទេ' });

    // ក. ទាញសំឡេង mp3
    const audioTmp = path.join(UPLOAD_DIR, `tmp_${Date.now()}.mp3`);
    try {
      await execPromise(`${FFMPEG_BIN} -y -i "${inputPath}" -vn -ac 1 -ar 16000 -b:a 48k "${audioTmp}"`);
    } catch (ffErr) {
      return res.status(500).json({ error: 'FFmpeg ទាញសំឡេងមិនបាន: ' + ffErr.message });
    }
    const audioBase64 = fs.readFileSync(audioTmp).toString('base64');
    fs.unlinkSync(audioTmp);

    // ខ. ថតរូបភាពគំរូចំនួន ៣ ប្លង់ពីវីដេអូ ដើម្បីឱ្យ Gemini ចាប់ទីតាំងតួអក្សរបរទេសទាំងអស់ដោយស្វ័យប្រវត្តិ
    const frameParts = [];
    for (const pct of ['00:00:01', '00:00:04', '00:00:08']) {
      const fTmp = path.join(UPLOAD_DIR, `frm_${Date.now()}_${Math.random().toString(36).slice(2, 5)}.jpg`);
      try {
        await execPromise(`${FFMPEG_BIN} -y -ss ${pct} -i "${inputPath}" -vframes 1 -q:v 4 "${fTmp}"`);
        if (fs.existsSync(fTmp)) {
          frameParts.push({ inline_data: { mime_type: 'image/jpeg', data: fs.readFileSync(fTmp).toString('base64') } });
          fs.unlinkSync(fTmp);
        }
      } catch (e) {}
    }

    const langHint = sourceLang === 'auto' ? 'គ្រប់ភាសាទាំងអស់ (ចិន អង់គ្លេស ថៃ កូរ៉េ វៀតណាម)' : sourceLang;
    const prompt = `ធ្វើកិច្ចការ ២ យ៉ាងក្នុងពេលតែមួយ៖
ទី១៖ ស្តាប់សំឡេងនិយាយទាំងអស់ (${langHint}) រួចបំបែកជាឃ្លាៗ (cues) ដោយមាន start, end, original, khmer (បកប្រែជាខ្មែរធម្មជាតិ), gender ("female" ឬ "male")។
ទី២៖ មើលរូបភាពវីដេអូដែលភ្ជាប់មកជាមួយ ហើយស្វែងរកទីតាំងតួអក្សរបរទេសទាំងអស់ (ចិន អង់គ្លេស លេខភាគ ឬអក្សររត់ខាងក្រោម/ចំហៀង/ខាងលើ) រួចបង្កើតជាប្រអប់បិទបាំង (textBoxes) គិតជាភាគរយ 0-100 នៃអេក្រង់ (x, y, w, h)។ ត្រូវពង្រីកប្រអប់ឱ្យធំជាងអក្សរបន្តិចដើម្បីបិទបាំងជិតល្អ ១០០%។

ឆ្លើយតបជា JSON Object សុទ្ធសាធតាមទម្រង់នេះប៉ុណ្ណោះ៖
{
  "cues": [{"start":0.5,"end":3.2,"original":"...","khmer":"...","gender":"female"}],
  "textBoxes": [{"x":5,"y":80,"w":90,"h":12,"label":"អក្សររត់ខាងក្រោម"}]
}`;

    const models = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.8-flash'];
    let data = null;
    let lastErrMsg = '';

    for (const modelName of models) {
      try {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{
                parts: [
                  { text: prompt },
                  { inline_data: { mime_type: 'audio/mp3', data: audioBase64 } },
                  ...frameParts
                ]
              }],
              generationConfig: { responseMimeType: 'application/json', temperature: 0.2 }
            })
          }
        );
        const resJson = await response.json();
        if (response.ok && !resJson.error) {
          data = resJson;
          break;
        }
        lastErrMsg = resJson?.error?.message || `HTTP ${response.status}`;
      } catch (e) {
        lastErrMsg = e.message;
      }
    }

    if (!data) {
      return res.status(500).json({ error: 'Gemini API រវល់គ្រប់ Model: ' + lastErrMsg });
    }
    

    const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    const cleaned = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace < 0 || lastBrace <= firstBrace) {
      throw new Error('Gemini មិនបានផ្ញើ JSON ត្រឹមត្រូវទេ: ' + cleaned.slice(0, 250));
    }
    const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    const cues = (Array.isArray(parsed) ? parsed : (Array.isArray(parsed.cues) ? parsed.cues : []))
      .map((c) => ({
        start: Math.max(0, Number(c.start) || 0),
        end: Math.max((Number(c.start) || 0) + 0.2, Number(c.end) || (Number(c.start) || 0) + 2),
        original: String(c.original || ''),
        khmer: String(c.khmer || ''),
        gender: String(c.gender || 'female').toLowerCase() === 'male' ? 'male' : 'female'
      }))
      .filter((c) => c.khmer.trim())
      .sort((a, b) => a.start - b.start);
    const textBoxes = (Array.isArray(parsed.textBoxes) ? parsed.textBoxes : [])
      .map((b) => ({
        x: Math.max(0, Math.min(100, Number(b.x) || 0)),
        y: Math.max(0, Math.min(100, Number(b.y) || 0)),
        w: Math.max(1, Math.min(100, Number(b.w) || 1)),
        h: Math.max(1, Math.min(100, Number(b.h) || 1)),
        label: String(b.label || 'អក្សរបរទេស')
      }))
      .filter((b) => b.x + b.w <= 101 && b.y + b.h <= 101);

    res.json({ success: true, cues, textBoxes });
  } catch (err) {
    console.error('Transcribe error:', err);
    res.status(500).json({ error: 'Gemini បកប្រែមានបញ្ហា: ' + err.message });
  }
});

// ៤. បង្កើតសំឡេង AI ខ្មែរធម្មជាតិ (Sreymom ឬ Piseth) 100%
async function synthesizeKhmerTTS(text, gender, outPath) {
  const voice = gender === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';
  const { EdgeTTS } = require('node-edge-tts');
  const tts = new EdgeTTS({
    voice, lang: 'km-KH',
    outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
    rate: '+5%', timeout: 20000
  });
  await tts.ttsPromise(String(text || '').trim(), outPath);
  const stat = fs.statSync(outPath);
  if (!stat.size) throw new Error('បង្កើតសំឡេងធម្មជាតិមិនបានសម្រេច');
}

router.post('/api/studio/tts-cue', async (req, res) => {
  try {
    const { text, gender = 'female' } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: 'គ្មានអត្ថបទសម្រាប់បង្កើតសំឡេង' });

    const audioName = `tts_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp3`;
    const outPath = path.join(UPLOAD_DIR, audioName);
    await synthesizeKhmerTTS(text.trim(), gender, outPath);

    res.json({ success: true, audioUrl: `/studio_files/${audioName}`, audioFilename: audioName });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ៥. ផ្ទុកសំឡេងមនុស្សពិតដែលថតផ្ទាល់ពីមីក្រូហ្វូនទូរស័ព្ទ
router.post('/api/studio/upload-human-voice', upload.single('voice'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'មិនទទួលបានសំឡេងថតទេ' });
  res.json({ success: true, audioUrl: `/studio_files/${req.file.filename}`, audioFilename: req.file.filename });
});

// ៦. Render & Export វីដេអូចុងក្រោយ (ព្រិលចំណងជើងលើ + ព្រិលបិទអក្សរបរទេសគ្រប់កន្លែង + អក្សរខ្មែរ + សំឡេង)
function formatAssTime(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.floor((sec % 1) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

router.post('/api/studio/render', async (req, res) => {
  try {
    const {
      videoFilename,
      bgmFilename,
      cues = [],
      textBoxes = [],
      blur = { enabled: true, x: 5, y: 78, w: 90, h: 14 },
      topTitle = { enabled: false, text: '', blurBg: true },
      color = { brightness: 0, contrast: 1, saturation: 1 },
      subStyle = { showSub: true, fontSize: 18 },
      bgmVolume = 0.25
    } = req.body;

    const videoPath = path.join(UPLOAD_DIR, videoFilename);
    if (!fs.existsSync(videoPath)) return res.status(404).json({ error: 'រកមិនឃើញវីដេអូដើមទេ' });

    const assName = `sub_${Date.now()}.ass`;
    const assPath = path.join(UPLOAD_DIR, assName);

    let assContent = `[Script Info]
ScriptType: v4.00+
PlayResX: 720
PlayResY: 1280

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Noto Sans Khmer,${subStyle.fontSize * 2.2},&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,2,2,30,30,115,1
Style: TopTitle,Noto Sans Khmer,44,&H0000FFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,3,2,8,25,25,55,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

    if (topTitle.enabled && topTitle.text) {
      assContent += `Dialogue: 1,0:00:00.00,9:59:59.00,TopTitle,,0,0,0,,${topTitle.text.replace(/\n/g, '\\N')}\n`;
    }

    if (subStyle.showSub) {
      cues.forEach((c) => {
        if (c.khmer && c.khmer.trim()) {
          assContent += `Dialogue: 0,${formatAssTime(c.start)},${formatAssTime(c.end)},Default,,0,0,0,,${c.khmer.trim().replace(/\n/g, '\\N')}\n`;
        }
      });
    }
    fs.writeFileSync(assPath, assContent, 'utf8');

    // ពង្រីកវីដេអូឱ្យពេញ 720x1280 9:16 គ្មានគែមខ្មៅដាច់ខាងៗ
    let vfChain = `[0:v]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,eq=brightness=${color.brightness}:contrast=${color.contrast}:saturation=${color.saturation}[v0];`;

    let lastV = 'v0';
    const allBlurRegions = [];

    // ១. ប្រសិនបើបើកចំណងជើងរឿងខាងលើ ដាក់ផ្ទាំងព្រិលខាងលើវីដេអូជាមុនសិន
    if (topTitle.enabled && topTitle.text) {
      allBlurRegions.push({ x: 3, y: 3, w: 94, h: 10 });
    }

    // ២. បន្ថែមរាល់ទីតាំងតួអក្សរបរទេសដែល AI ចាប់បានទាំងអស់
    if (blur.enabled) {
      if (Array.isArray(textBoxes) && textBoxes.length > 0) {
        allBlurRegions.push(...textBoxes);
      } else {
        allBlurRegions.push(blur);
      }
    }

    // អនុវត្ត Blur លើគ្រប់ទីតាំងទាំងអស់
    allBlurRegions.forEach((reg, idx) => {
      const bx = Math.max(0, Math.min(700, Math.round(((Number(reg.x) || 0) / 100) * 720)));
      const by = Math.max(0, Math.min(1260, Math.round(((Number(reg.y) || 0) / 100) * 1280)));
      const bw = Math.max(20, Math.min(720 - bx, Math.round(((Number(reg.w) || 80) / 100) * 720)));
      const bh = Math.max(20, Math.min(1280 - by, Math.round(((Number(reg.h) || 12) / 100) * 1280)));
      const nextV = `vb_${idx}`;
      vfChain += `[${lastV}]split[vm_${idx}][vc_${idx}];[vc_${idx}]crop=${bw}:${bh}:${bx}:${by},boxblur=20:6[bl_${idx}];[vm_${idx}][bl_${idx}]overlay=${bx}:${by}[${nextV}];`;
      lastV = nextV;
    });

    const escapedAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
    vfChain += `[${lastV}]subtitles='${escapedAss}'[vout]`;

    let inputs = `-i "${videoPath}"`;
    let inputIdx = 1;
    let afChain = '';
    let mixLabels = [];

    if (bgmFilename && fs.existsSync(path.join(UPLOAD_DIR, bgmFilename))) {
      inputs += ` -i "${path.join(UPLOAD_DIR, bgmFilename)}"`;
      afChain += `[${inputIdx}:a]volume=${bgmVolume}[bgm];`;
      mixLabels.push('[bgm]');
      inputIdx++;
    } else {
      afChain += `[0:a]volume=0.12[orig];`;
      mixLabels.push('[orig]');
    }

    for (const cue of cues) {
      if (cue.audioFilename) {
        const cPath = path.join(UPLOAD_DIR, cue.audioFilename);
        if (fs.existsSync(cPath)) {
          const delayMs = Math.max(0, Math.round((cue.start || 0) * 1000));
          inputs += ` -i "${cPath}"`;
          afChain += `[${inputIdx}:a]adelay=${delayMs}|${delayMs},volume=1.3[c${inputIdx}];`;
          mixLabels.push(`[c${inputIdx}]`);
          inputIdx++;
        }
      }
    }

    afChain += `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=0,alimiter=limit=0.95[aout]`;

    const outName = `export_${Date.now()}.mp4`;
    const outPath = path.join(UPLOAD_DIR, outName);

    const ffmpegCmd = `${FFMPEG_BIN} -y ${inputs} -filter_complex "${vfChain};${afChain}" -map "[vout]" -map "[aout]" -c:v libx264 -preset ultrafast -crf 24 -c:a aac -b:a 128k "${outPath}"`;
    await execPromise(ffmpegCmd);

    fs.unlinkSync(assPath);

    res.json({ success: true, exportUrl: `/studio_files/${outName}` });
  } catch (err) {
    console.error('Render error:', err);
    res.status(500).json({ error: 'Render បរាជ័យ: ' + err.message });
  }
});

module.exports = router;
      
