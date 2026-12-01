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
  const isBearer = cleanKey.startsWith('AQ.') || cleanKey.startsWith('ya29.');
  const url = isBearer
    ? 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent'
    : `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(cleanKey)}`;

  const headers = { 'Content-Type': 'application/json' };
  if (isBearer) headers['Authorization'] = `Bearer ${cleanKey}`;

  const res = await fetch(url, {
    method: 'POST',
    headers,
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

async function processLongVideoInBackground(taskId, inputVideo, apiKey) {
  const jobDir = path.join('uploads', taskId);
  fs.mkdirSync(jobDir, { recursive: true });
  const chunkPattern = path.join(jobDir, 'chunk_%03d.mp3');
  const CHUNK_SECONDS = 180;

  try {
    jobs[taskId].status = 'កំពុងបំបែកសំឡេងជាកង់តូចៗ...';
    jobs[taskId].progress = 20;

    await execPromise(`ffmpeg -threads 1 -i "${inputVideo}" -vn -ac 1 -ar 16000 -b:a 24k -f segment -segment_time ${CHUNK_SECONDS} "${chunkPattern}"`);

    if (fs.existsSync(inputVideo)) fs.unlinkSync(inputVideo);

    const chunkFiles = fs.readdirSync(jobDir).filter(f => f.endsWith('.mp3')).sort();
    let finalSrt = '';
    let cueIndex = 1;

    for (let i = 0; i < chunkFiles.length; i++) {
      jobs[taskId].status = `កំពុងបកប្រែកង់ទី ${i + 1} / ${chunkFiles.length}...`;
      jobs[taskId].progress = Math.round(25 + ((i / chunkFiles.length) * 70));

      const chunkPath = path.join(jobDir, chunkFiles[i]);
      const audioBase64 = fs.readFileSync(chunkPath).toString('base64');

      const prompt = `ស្តាប់សំឡេងនេះ រួចបកប្រែជាភាសាខ្មែរធម្មជាតិ ក្នុងទម្រង់ SRT។ សរសេរតែលេខរៀង ម៉ោង (00:00:00,000 --> 00:00:03,000) និងអក្សរខ្មែរប៉ុណ្ណោះ កុំដាក់ពាក្យពន្យល់ ឬ \`\`\`srt។`;

      const rawText = await callGeminiDirect(apiKey, prompt, audioBase64);
      const rawSrt = rawText.replace(/```srt|```/g, '').trim();
      const shifted = shiftSrtTimestamps(rawSrt, i * CHUNK_SECONDS, cueIndex);

      if (shifted.text) {
        finalSrt += (finalSrt ? '\n\n' : '') + shifted.text;
        cueIndex = shifted.nextIndex;
      }

      fs.unlinkSync(chunkPath);
      if (i < chunkFiles.length - 1) await new Promise(r => setTimeout(r, 3500));
    }

    fs.rmSync(jobDir, { recursive: true, force: true });
    jobs[taskId].status = 'រួចរាល់ ១០០%!';
    jobs[taskId].progress = 100;
    jobs[taskId].done = true;
    jobs[taskId].srt = finalSrt;

    setTimeout(() => { delete jobs[taskId]; }, 600000);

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

  const taskId = `task_${Date.now()}`;
  jobs[taskId] = { progress: 15, status: 'កំពុងចាប់ផ្តើម...', done: false, srt: '', error: null };
  processLongVideoInBackground(taskId, req.file.path, apiKey);
  res.json({ success: true, taskId });
});

router.get('/chunk-api/check/:taskId', (req, res) => {
  const job = jobs[req.params.taskId];
  if (!job) return res.status(404).json({ error: 'រកមិនឃើញការងារនេះទេ!' });
  res.json(job);
});

module.exports = router;
  
