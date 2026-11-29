const express = require('express');
const router = express.Router();
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);

// ប្រើ ffmpeg-static បើមាន ដើម្បីធានាថាដើរលើ Render 100%
let FFMPEG_BIN = 'ffmpeg';
try {
  const ffmpegStatic = require('ffmpeg-static');
  if (ffmpegStatic) FFMPEG_BIN = `"${ffmpegStatic}"`;
} catch (e) {}

let MsEdgeTTS, OUTPUT_FORMAT;
try {
  const edgeModule = require('msedge-tts');
  MsEdgeTTS = edgeModule.MsEdgeTTS;
  OUTPUT_FORMAT = edgeModule.OUTPUT_FORMAT;
} catch (e) {
  console.log('msedge-tts not loaded, will use Google TTS fallback');
}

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
    } catch (err) {
      console.error('ffprobe error:', err.message);
    }

    res.json({
      success: true,
      filename: req.file.filename,
      videoUrl,
      duration
    });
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

    res.json({
      success: true,
      bgmUrl: `/studio_files/${bgmName}`,
      bgmFilename: bgmName
    });
  } catch (err) {
    res.status(500).json({ error: 'បំបែកភ្លេងមិនបានសម្រេច: ' + err.message });
  }
});

// ៣. មុខងារ Gemini: ស្តាប់សំឡេងវីដេអូ បង្កើត Transcript ដើម និងបកប្រែជាខ្មែរ
router.post('/api/studio/transcribe-translate', async (req, res) => {
  try {
    const { filename, sourceLang = 'zh' } = req.body;
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return res.status(400).json({ error: 'មិនទាន់មាន GEMINI_API_KEY នៅក្នុង Render ទេ' });
    if (!filename) return res.status(400).json({ error: 'សូម Upload វីដេអូជាមុនសិន' });

    const inputPath = path.join(UPLOAD_DIR, filename);
    if (!fs.existsSync(inputPath)) return res.status(404).json({ error: 'រកមិនឃើញឯកសារវីដេអូនៅលើ Server ទេ (សូម Upload ម្តងទៀត)' });

    // បំប្លែងជាសំឡេង mp3 ទំហំតូចដើម្បីផ្ញើទៅ Gemini លឿន
    const audioTmp = path.join(UPLOAD_DIR, `tmp_${Date.now()}.mp3`);
    try {
      await execPromise(`${FFMPEG_BIN} -y -i "${inputPath}" -vn -ac 1 -ar 16000 -b:a 48k "${audioTmp}"`);
    } catch (ffErr) {
      return res.status(500).json({ error: 'FFmpeg ទាញសំឡេងពីវីដេអូមិនបាន (វីដេអូអាចគ្មានសំឡេង): ' + ffErr.message });
    }

    const stats = fs.statSync(audioTmp);
    if (stats.size < 500) {
      fs.unlinkSync(audioTmp);
      return res.status(400).json({ error: 'ឯកសារសំឡេងទទេ (វីដេអូគ្មានសំឡេង)' });
    }

    const audioBase64 = fs.readFileSync(audioTmp).toString('base64');
    fs.unlinkSync(audioTmp);

    const langHint = sourceLang === 'auto'
      ? 'គ្រប់ភាសាទាំងអស់ (ចិន អង់គ្លេស ថៃ កូរ៉េ វៀតណាម)'
      : `${sourceLang} (និងភាសាផ្សេងទៀតដែលឮក្នុងវីដេអូ)`;

    const prompt = `ស្តាប់សំឡេងនិយាយ ឬសំឡេងនិទានរឿងទាំងអស់ក្នុងឯកសារនេះ (${langHint}) ដោយយកចិត្តទុកដាក់បំផុត រួចបំបែកជាឃ្លាៗតាមពេលវេលាជាក់ស្តែង។
សម្រាប់ឃ្លានីមួយៗ សូមផ្តល់៖
1. start: ពេលចាប់ផ្តើមគិតជាវិនាទី (ឧទាហរណ៍ 1.2)
2. end: ពេលបញ្ចប់គិតជាវិនាទី (ឧទាហរណ៍ 4.5)
3. original: អត្ថបទដើមដែលស្តាប់ឮ
4. khmer: ការបកប្រែជាភាសាខ្មែរបែបនិយាយរឿងធម្មជាតិ រលូន ពិរោះស្តាប់
5. gender: ភេទអ្នកនិយាយ ("female" សម្រាប់ស្រី ឬ "male" សម្រាប់ប្រុស)

ត្រូវតែដកស្រង់គ្រប់ឃ្លាដែលមានមនុស្សនិយាយ ឬនិទាន ទោះសំឡេងតិចក៏ដោយ។ ឆ្លើយតបជា JSON Array សុទ្ធសាធតាមទម្រង់នេះប៉ុណ្ណោះ៖
[{"start":0.5,"end":3.2,"original":"...","khmer":"...","gender":"female"}]`;

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: prompt },
              { inline_data: { mime_type: 'audio/mp3', data: audioBase64 } }
            ]
          }],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.2
          }
        })
      }
    );

    const data = await response.json();

    // ពិនិត្យ Error ពិតប្រាកដពី Gemini API កុំឱ្យលាក់ទុកចេញ 0 Cues
    if (!response.ok || data.error) {
      const errMsg = data?.error?.message || `HTTP ${response.status}`;
      console.error('Gemini API Error:', errMsg);
      return res.status(500).json({ error: 'Gemini API Error: ' + errMsg });
    }

    let rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) {
      const reason = data?.candidates?.[0]?.finishReason || 'NO_CANDIDATE';
      return res.status(500).json({ error: `Gemini មិនបានបញ្ជូនអត្ថបទមកទេ (${reason})` });
    }

    // សម្អាត ```json ប្រសិនបើ Gemini ដាក់មកលើស
    rawText = rawText.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    const parsed = JSON.parse(rawText);
    const cues = Array.isArray(parsed) ? parsed : (parsed.cues || []);

    res.json({ success: true, cues });
  } catch (err) {
    console.error('Transcribe error:', err);
    res.status(500).json({ error: 'Gemini បកប្រែមានបញ្ហា: ' + err.message });
  }
});

// ៤. បង្កើតសំឡេង AI ខ្មែរ (Sreymom ឬ Piseth) សម្រាប់ឃ្លានីមួយៗ
async function synthesizeKhmerTTS(text, gender, outPath) {
  const voice = gender === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';
  if (MsEdgeTTS) {
    try {
      const tts = new MsEdgeTTS();
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(text);
      await new Promise((resolve, reject) => {
        const writeStream = fs.createWriteStream(outPath);
        audioStream.pipe(writeStream);
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
      });
      return;
    } catch (e) {
      console.log('EdgeTTS fallback to Google TTS:', e.message);
    }
  }
  const url = `[https://translate.google.com/translate_tts?ie=UTF-8&q=$](https://translate.google.com/translate_tts?ie=UTF-8&q=$){encodeURIComponent(text)}&tl=km&client=tw-ob`;
  const resp = await fetch(url);
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(outPath, buf);
}

router.post('/api/studio/tts-cue', async (req, res) => {
  try {
    const { text, gender = 'female' } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: 'គ្មានអត្ថបទសម្រាប់បង្កើតសំឡេង' });

    const audioName = `tts_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp3`;
    const outPath = path.join(UPLOAD_DIR, audioName);
    await synthesizeKhmerTTS(text.trim(), gender, outPath);

    res.json({
      success: true,
      audioUrl: `/studio_files/${audioName}`,
      audioFilename: audioName
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ៥. ផ្ទុកសំឡេងមនុស្សពិតដែលថតផ្ទាល់ពីមីក្រូហ្វូនទូរស័ព្ទ
router.post('/api/studio/upload-human-voice', upload.single('voice'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'មិនទទួលបានសំឡេងថតទេ' });
  res.json({
    success: true,
    audioUrl: `/studio_files/${req.file.filename}`,
    audioFilename: req.file.filename
  });
});

// ៦. Render & Export វីដេអូចុងក្រោយ (ដាក់ Blur + ចំណងជើងលើ + អក្សររត់ខ្មែរ + លាយសំឡេង)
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
      blur = { enabled: false, x: 10, y: 72, w: 80, h: 12 },
      topTitle = { enabled: false, text: '' },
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
Style: Default,Noto Sans Khmer,${subStyle.fontSize * 2.2},&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,2,2,30,30,110,1
Style: TopTitle,Noto Sans Khmer,44,&H0000FFFF,&H000000FF,&H00000000,&H99000000,-1,0,0,0,100,100,0,0,3,2,0,8,25,25,65,1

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

    let vfChain = `[0:v]scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,eq=brightness=${color.brightness}:contrast=${color.contrast}:saturation=${color.saturation}[v0];`;

    let lastV = 'v0';
    if (blur.enabled) {
      const bx = Math.round(((Number(blur.x) || 10) / 100) * 720);
      const by = Math.round(((Number(blur.y) || 72) / 100) * 1280);
      const bw = Math.max(20, Math.round(((Number(blur.w) || 80) / 100) * 720));
      const bh = Math.max(20, Math.round(((Number(blur.h) || 12) / 100) * 1280));
      vfChain += `[${lastV}]split[vm][vb];[vb]crop=${bw}:${bh}:${bx}:${by},boxblur=18:5[blurred];[vm][blurred]overlay=${bx}:${by}[vblur];`;
      lastV = 'vblur';
    }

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

    res.json({
      success: true,
      exportUrl: `/studio_files/${outName}`
    });
  } catch (err) {
    console.error('Render error:', err);
    res.status(500).json({ error: 'Render បរាជ័យ: ' + err.message });
  }
});

module.exports = router;
  
