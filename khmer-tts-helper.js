const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);

function parseSrtTime(timeStr) {
  const parts = timeStr.trim().replace(',', '.').split(':');
  if (parts.length !== 3) return 0;
  return parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2]);
}

function formatSrtTime(totalSeconds) {
  const safeSec = Math.max(0, totalSeconds);
  const hrs = Math.floor(safeSec / 3600);
  const mins = Math.floor((safeSec % 3600) / 60);
  const secs = Math.floor(safeSec % 60);
  const ms = Math.round((safeSec - Math.floor(safeSec)) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

// ១. ជួសជុលម៉ោង SRT កុំឱ្យលោតខុសលើសប្រវែងវីដេអូពិតប្រាកដ
function fixSrtTimestamps(srtText, videoDurationSec) {
  const blocks = (srtText || '').trim().split(/\n\s*\n/);
  const fixedBlocks = [];
  let idx = 1;

  for (const block of blocks) {
    const lines = block.split('\n');
    if (lines.length >= 3 && lines[1].includes('-->')) {
      const [startStr, endStr] = lines[1].split('-->');
      let start = parseSrtTime(startStr);
      let end = parseSrtTime(endStr);

      // បើ AI សរសេរវិនាទីច្រឡំជានាទី (ឧ. 00:14:00 ក្នុងវីដេអូ 15 វិនាទី) បំប្លែងមកវិនាទីវិញ
      if (videoDurationSec > 0 && videoDurationSec < 120 && start > videoDurationSec) {
        start = start / 60;
        end = end / 60;
      }
      if (videoDurationSec > 0 && end > videoDurationSec) {
        end = videoDurationSec;
      }

      const text = lines.slice(2).join('\n').trim();
      if (text && end > start) {
        fixedBlocks.push(`${idx}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${text}`);
        idx++;
      }
    }
  }
  return fixedBlocks.join('\n\n');
}

// ២. បង្កើតសំឡេងខ្មែរ (ប្រុស Piseth / ស្រី Sreymom) + Google TTS Fallback
async function synthesizeKhmerVoice(text, gender, outMp3) {
  const cleanText = text.replace(/\[ប្រុស\]|\[ស្រី\]|\[M\]|\[F\]|[\[\]"'`$*#]/g, '').trim();
  if (!cleanText) return false;

  const voiceName = gender === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';

  try {
    const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
    const tts = new MsEdgeTTS();
    await tts.setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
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
    const gUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(cleanText.slice(0, 200))}&tl=km&client=tw-ob`;
    const resp = await fetch(gUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (resp.ok) {
      fs.writeFileSync(outMp3, Buffer.from(await resp.arrayBuffer()));
      if (fs.existsSync(outMp3) && fs.statSync(outMp3).size > 100) return true;
    }
  } catch (err2) {}
  return false;
}

// ៣. លាយសំឡេងខ្មែរចូលទៅក្នុងវីដេអូ MP4
async function mixKhmerAudioIntoVideo(inputVideoPath, srtText, voiceMode, tempDir, outputVideoPath) {
  if (voiceMode === 'none' || !srtText) return false;

  const blocks = srtText.trim().split(/\n\s*\n/);
  const audioClips = [];

  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i].split('\n');
    if (lines.length < 3 || !lines[1].includes('-->')) continue;

    const [startStr] = lines[1].split('-->');
    const startSec = parseSrtTime(startStr);
    const rawLine = lines.slice(2).join(' ').trim();

    let gender = 'female';
    if (voiceMode === 'male' || rawLine.includes('[M]') || rawLine.includes('[ប្រុស]')) {
      gender = 'male';
    } else if (voiceMode === 'dual' && !rawLine.includes('[F]') && !rawLine.includes('[ស្រី]')) {
      gender = i % 2 === 0 ? 'female' : 'male';
    }

    const clipPath = path.join(tempDir, `kh_voice_${i}.mp3`);
    const ok = await synthesizeKhmerVoice(rawLine, gender, clipPath);
    if (ok) {
      audioClips.push({ path: clipPath, delayMs: Math.round(startSec * 1000) });
    }
  }

  if (audioClips.length === 0) return false;

  let inputs = `-i "${inputVideoPath}"`;
  let filterParts = ['[0:a]volume=0.10[bg]'];
  let mixLabels = ['[bg]'];

  audioClips.forEach((clip, idx) => {
    inputs += ` -i "${clip.path}"`;
    const inIdx = idx + 1;
    filterParts.push(`[${inIdx}:a]adelay=${clip.delayMs}|${clip.delayMs},volume=2.0[v${idx}]`);
    mixLabels.push(`[v${idx}]`);
  });

  filterParts.push(`${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=2:normalize=0[aout]`);
  const cmd = `ffmpeg -y -threads 1 ${inputs} -filter_complex "${filterParts.join(';')}" -map 0:v -map "[aout]" -c:v copy -c:a aac -b:a 128k "${outputVideoPath}"`;

  await execPromise(cmd);
  return fs.existsSync(outputVideoPath);
}

module.exports = { fixSrtTimestamps, synthesizeKhmerVoice, mixKhmerAudioIntoVideo };
  
