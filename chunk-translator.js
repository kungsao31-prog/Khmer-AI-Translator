const express = require('express');
const router = express.Router();
const multer = require('multer');
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);
const fs = require('fs');
const path = require('path');

const upload = multer({ dest: 'uploads/' });
const jobs = {};

function formatSrtTime(totalSeconds) {
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = Math.floor(totalSeconds % 60);
  const ms = Math.round((totalSeconds - Math.floor(totalSeconds)) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function parseSrtTime(timeStr) {
  const parts = timeStr.trim().replace(',', '.').split(':');
  return parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2]);
}

function parseSrtCues(srtText) {
  const blocks = srtText.trim().split(/\n\s*\n/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    if (lines.length >= 3 && lines[1].includes('-->')) {
      const [startStr, endStr] = lines[1].split('-->');
      const start = parseSrtTime(startStr);
      const end = parseSrtTime(endStr);
      const text = lines.slice(2).join(' ').trim();
      if (text && end > start) {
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
    if (lines.length >= 3 && lines[1].includes('-->')) {
      const [startStr, endStr] = lines[1].split('-->');
      const newStart = formatSrtTime(parseSrtTime(startStr) + offsetSeconds);
      const newEnd = formatSrtTime(parseSrtTime(endStr) + offsetSeconds);
      const text = lines.slice(2).join('\n');
      shiftedBlocks.push(`${currentIndex}\n${newStart} --> ${newEnd}\n${text}`);
      currentIndex++;
    }
  }
  return { text: shiftedBlocks.join('\n\n'), nextIndex: currentIndex };
}

async function callGeminiDirect(apiKey, prompt, audioBase64) {
  const cleanKey = (apiKey || '').trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(cleanKey)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{
        parts: [
          { text: prompt },
          { inlineData: { mimeType: 'audio/mp3', data: audioBase64 } }
        ]
      }]
    })
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error?.message || `Gemini API Error (${res.status})`);
  }
  return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

async function synthesizeKhmerTTS(text, voiceName, outMp3) {
  const cleanText = text.replace(/[\[\]"'`$]/g, '').trim();
  if (!cleanText) return false;

  try {
    const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
    const tts = new MsEdgeTTS();
    await tts.setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(cleanText);
    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(outMp3);
      audioStream.pipe(ws);
      ws.on('finish', resolve);
      ws.on('error', reject);
    });
    if (fs.existsSync(outMp3) && fs.statSync(outMp3).size > 100) return true;
  } catch (e) {
    try {
      await execPromise(`edge-tts --voice "${voiceName}" --text "${cleanText}" --write-media "${outMp3}"`);
      if (fs.existsSync(outMp3) && fs.statSync(outMp3).size > 100) return true;
    } catch (err2) {}
  }
  return false;
}

async function processLongVideoInBackground(taskId, inputVideo, apiKey, voiceMode, burnSub) {
  const jobDir = path.join('uploads', taskId);
  fs.mkdirSync(jobDir, { recursive: true });
  const chunkPattern = path.join(jobDir, 'chunk_%03d.mp3');
  const CHUNK_SECONDS = 180;

  try {
    jobs[taskId].status = 'កំពុងបំបែកសំឡេងជាកង់តូចៗ...';
    jobs[taskId].progress = 20;

    await execPromise(`ffmpeg -threads 1 -i "${inputVideo}" -vn -ac 1 -ar 16000 -b:a 24k -f segment -segment_time ${CHUNK_SECONDS} "${chunkPattern}"`);

    const chunkFiles = fs.readdirSync(jobDir).filter(f => f.endsWith('.mp3')).sort();
    let finalSrt = '';
    let cueIndex = 1;

    for (let i = 0; i < chunkFiles.length; i++) {
      jobs[taskId].status = `កំពុងបកប្រែកង់ទី ${i + 1} / ${chunkFiles.length}...`;
      jobs[taskId].progress = Math.round(25 + ((i / chunkFiles.length) * 35));

      const chunkPath = path.join(jobDir, chunkFiles[i]);
      const audioBase64 = fs.readFileSync(chunkPath).toString('base64');

      const prompt = voiceMode === 'dual'
        ? `ស្តាប់សំឡេងនេះ រួចបកប្រែជាភាសាខ្មែរធម្មជាតិ ក្នុងទម្រង់ SRT។ បើអ្នកនិយាយជាប្រុស ដាក់ [M] នៅខាងមុខអក្សរ បើស្រីដាក់ [F]។ សរសេរតែលេខរៀង ម៉ោង (00:00:00,000 --> 00:00:03,000) និងអក្សរខ្មែរប៉ុណ្ណោះ កុំដាក់ពាក្យពន្យល់ ឬ \`\`\`srt។`
        : `ស្តាប់សំឡេងនេះ រួចបកប្រែជាភាសាខ្មែរធម្មជាតិ ក្នុងទម្រង់ SRT។ សរសេរតែលេខរៀង ម៉ោង (00:00:00,000 --> 00:00:03,000) និងអក្សរខ្មែរប៉ុណ្ណោះ កុំដាក់ពាក្យពន្យល់ ឬ \`\`\`srt។`;

      const rawText = await callGeminiDirect(apiKey, prompt, audioBase64);
      const rawSrt = rawText.replace(/```srt|```/g, '').trim();
      const shifted = shiftSrtTimestamps(rawSrt, i * CHUNK_SECONDS, cueIndex);

      if (shifted.text) {
        finalSrt += (finalSrt ? '\n\n' : '') + shifted.text;
        cueIndex = shifted.nextIndex;
      }

      fs.unlinkSync(chunkPath);
      if (i < chunkFiles.length - 1) await new Promise(r => setTimeout(r, 3000));
    }

    jobs[taskId].srt = finalSrt;

    // ប្រសិនបើជ្រើសរើសយកតែអក្សរ SRT
    if (voiceMode === 'none') {
      if (fs.existsSync(inputVideo)) fs.unlinkSync(inputVideo);
      fs.rmSync(jobDir, { recursive: true, force: true });
      jobs[taskId].status = 'រួចរាល់ ១០០%!';
      jobs[taskId].progress = 100;
      jobs[taskId].done = true;
      return;
    }

    // បង្កើតសំឡេងខ្មែរប្រុស-ស្រី
    const cues = parseSrtCues(finalSrt);
    const audioClips = [];

    for (let i = 0; i < cues.length; i++) {
      jobs[taskId].status = `កំពុងបញ្ចូលសំឡេងខ្មែរឃ្លាទី ${i + 1} / ${cues.length}...`;
      jobs[taskId].progress = Math.round(60 + ((i / Math.max(1, cues.length)) * 25));

      let voice = 'km-KH-SreymomNeural';
      let spokenText = cues[i].text;

      if (voiceMode === 'male') {
        voice = 'km-KH-PisethNeural';
      } else if (voiceMode === 'dual') {
        if (spokenText.includes('[M]')) {
          voice = 'km-KH-PisethNeural';
        } else if (spokenText.includes('[F]')) {
          voice = 'km-KH-SreymomNeural';
        } else {
          voice = i % 2 === 0 ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural';
        }
      }
      spokenText = spokenText.replace(/\[M\]|\[F\]/g, '').trim();

      const clipPath = path.join(jobDir, `tts_${i}.mp3`);
      const ok = await synthesizeKhmerTTS(spokenText, voice, clipPath);
      if (ok) {
        audioClips.push({ path: clipPath, delayMs: Math.round(cues[i].start * 1000) });
      }
    }

    jobs[taskId].status = 'កំពុងបញ្ចូលសំឡេង និងអក្សរទៅក្នុងវីដេអូ...';
    jobs[taskId].progress = 88;

    const cleanSrtForDisplay = finalSrt.replace(/\[M\]\s*|\[F\]\s*/g, '');
    jobs[taskId].srt = cleanSrtForDisplay;

    const srtFilePath = path.join(jobDir, 'sub.srt');
    fs.writeFileSync(srtFilePath, cleanSrtForDisplay, 'utf8');

    const outputVideoName = `khmer_dub_${taskId}.mp4`;
    const outputVideoPath = path.join('uploads', outputVideoName);

    let vfFilter = '';
    if (burnSub) {
      const escapedSrt = srtFilePath.replace(/\\/g, '/').replace(/:/g, '\\:');
      vfFilter = `-vf "subtitles='${escapedSrt}':force_style='FontName=Khmer OS Siemreap,FontSize=18,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2,Alignment=2,MarginV=35'"`;
    }

    if (audioClips.length > 0) {
      let inputs = `-i "${inputVideo}"`;
      let filterParts = ['[0:a]volume=0.12[bg]'];
      let mixLabels = ['[bg]'];

      audioClips.forEach((clip, idx) => {
        inputs += ` -i "${clip.path}"`;
        const inIdx = idx + 1;
        filterParts.push(`[${inIdx}:a]adelay=${clip.delayMs}|${clip.delayMs},volume=1.8[v${idx}]`);
        mixLabels.push(`[v${idx}]`);
      });

      filterParts.push(`${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=2:normalize=0[aout]`);
      const filterComplex = filterParts.join(';');

      const cmd = burnSub
        ? `ffmpeg -y -threads 1 ${inputs} -filter_complex "${filterComplex}" ${vfFilter} -map 0:v -map "[aout]" -c:v libx264 -preset ultrafast -crf 26 -c:a aac -b:a 128k "${outputVideoPath}"`
        : `ffmpeg -y -threads 1 ${inputs} -filter_complex "${filterComplex}" -map 0:v -map "[aout]" -c:v copy -c:a aac -b:a 128k "${outputVideoPath}"`;

      await execPromise(cmd);
    } else {
      const cmd = burnSub
        ? `ffmpeg -y -threads 1 -i "${inputVideo}" ${vfFilter} -c:v libx264 -preset ultrafast -crf 26 -c:a copy "${outputVideoPath}"`
        : `ffmpeg -y -threads 1 -i "${inputVideo}" -c copy "${outputVideoPath}"`;
      await execPromise(cmd);
    }

    if (fs.existsSync(inputVideo)) fs.unlinkSync(inputVideo);
    fs.rmSync(jobDir, { recursive: true, force: true });

    jobs[taskId].videoUrl = `/chunk-api/video/${outputVideoName}`;
    jobs[taskId].status = 'រួចរាល់ ១០០%!';
    jobs[taskId].progress = 100;
    jobs[taskId].done = true;

    setTimeout(() => {
      delete jobs[taskId];
      if (fs.existsSync(outputVideoPath)) fs.unlinkSync(outputVideoPath);
    }, 900000);

  } catch (err) {
    if (fs.existsSync(jobDir)) fs.rmSync(jobDir, { recursive: true, force: true });
    if (fs.existsSync(inputVideo)) fs.unlinkSync(inputVideo);
    jobs[taskId].error = 'មានបញ្ហា៖ ' + err.message;
    jobs[taskId].done = true;
  }
}

router.post('/chunk-api/start', upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'សូមជ្រើសរើសវីដេអូ!' });
  const apiKey = req.body.apiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(400).json({ error: 'ខ្វះ Gemini API Key!' });

  const voiceMode = req.body.voiceMode || 'female';
  const burnSub = req.body.burnSub === 'true';

  const taskId = `task_${Date.now()}`;
  jobs[taskId] = { progress: 15, status: 'កំពុងចាប់ផ្តើម...', done: false, srt: '', videoUrl: '', error: null };
  processLongVideoInBackground(taskId, req.file.path, apiKey, voiceMode, burnSub);
  res.json({ success: true, taskId });
});

router.get('/chunk-api/check/:taskId', (req, res) => {
  const job = jobs[req.params.taskId];
  if (!job) return res.status(404).json({ error: 'រកមិនឃើញការងារនេះទេ!' });
  res.json(job);
});

router.get('/chunk-api/video/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  const filePath = path.join('uploads', safeName);
  if (!fs.existsSync(filePath)) return res.status(404).send('រកមិនឃើញវីដេអូទេ!');
  res.download(filePath, safeName);
});

module.exports = router;
             
