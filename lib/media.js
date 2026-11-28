import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import webp from 'node-webpmux';

const execFileAsync = promisify(execFile);

function tempPath(ext) {
  return path.join(os.tmpdir(), `wabot_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`);
}

function safeUnlink(...files) {
  for (const f of files) {
    try {
      if (f && fs.existsSync(f)) fs.unlinkSync(f);
    } catch {}
  }
}

// حقن الحقوق (اسم الحزمة، الصانع، الإيموجي) جوه ملصق WebP
export async function addExif(webpBuffer, { packname, author, emojis = ['🔥'] }) {
  const img = new webp.Image();
  await img.load(webpBuffer);

  const emojiList = Array.isArray(emojis) ? emojis : [emojis || '🔥'];
  const json = {
    'sticker-pack-id': `com.arabicbot.${crypto.randomBytes(6).toString('hex')}`,
    'sticker-pack-name': packname || 'ملصقاتي',
    'sticker-pack-publisher': author || 'بوت الواتساب',
    'emojis': emojiList
  };

  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ]);

  const jsonBuff = Buffer.from(JSON.stringify(json), 'utf-8');
  const exif = Buffer.concat([exifAttr, jsonBuff]);
  exif.writeUIntLE(jsonBuff.length, 14, 4);

  img.exif = exif;
  return await img.save(null);
}

// تحويل صورة أو فيديو لملصق WebP مع خيار (قص أو كامل) وفلتر إضافي
export async function createSticker(buffer, {
  isVideo = false,
  full = false,
  duration = 6,
  extraFilter = '',
  packname = 'ملصقاتي',
  author = 'بوت الواتساب',
  emoji = '🔥'
} = {}) {
  const inFile = tempPath(isVideo ? 'mp4' : 'jpg');
  const outFile = tempPath('webp');

  try {
    fs.writeFileSync(inFile, buffer);

    const baseScale = full
      ? 'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000'
      : 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512';

    const filters = [];
    if (isVideo) filters.push('fps=12');
    if (extraFilter) filters.push(extraFilter);
    filters.push(baseScale);

    const args = ['-y', '-i', inFile];
    if (isVideo) args.push('-t', String(duration));
    args.push(
      '-vf', filters.join(','),
      '-vcodec', 'libwebp',
      '-lossless', '0',
      '-compression_level', '6',
      '-q:v', isVideo ? '50' : '75',
      '-loop', '0',
      '-preset', 'default',
      '-an',
      '-vsync', '0',
      outFile
    );

    await execFileAsync('ffmpeg', args);
    const rawWebp = fs.readFileSync(outFile);
    return await addExif(rawWebp, { packname, author, emojis: [emoji] });
  } finally {
    safeUnlink(inFile, outFile);
  }
}

// استخراج أو تحويل الصوت لصيغة OGG Opus جاهزة للواتساب
export async function toVoiceNote(buffer, { maxDuration = 60, audioFilter = '', ext = 'mp4' } = {}) {
  const inFile = tempPath(ext);
  const outFile = tempPath('ogg');

  try {
    fs.writeFileSync(inFile, buffer);
    const args = ['-y', '-i', inFile, '-t', String(maxDuration), '-vn'];
    if (audioFilter) args.push('-af', audioFilter);
    args.push(
      '-c:a', 'libopus',
      '-b:a', '64k',
      '-vbr', 'on',
      '-compression_level', '10',
      '-ar', '48000',
      '-ac', '1',
      outFile
    );

    await execFileAsync('ffmpeg', args);
    return fs.readFileSync(outFile);
  } finally {
    safeUnlink(inFile, outFile);
  }
}

// قص صوت أو فيديو بالثواني
export async function trimMedia(buffer, { start = 0, end = 6, isAudio = false } = {}) {
  const duration = Math.max(1, end - start);
  const inFile = tempPath(isAudio ? 'ogg' : 'mp4');
  const outFile = tempPath(isAudio ? 'ogg' : 'mp4');

  try {
    fs.writeFileSync(inFile, buffer);
    const args = ['-y', '-ss', String(start), '-i', inFile, '-t', String(duration)];
    if (isAudio) {
      args.push('-vn', '-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '1', outFile);
    } else {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-movflags', '+faststart', outFile);
    }
    await execFileAsync('ffmpeg', args);
    return fs.readFileSync(outFile);
  } finally {
    safeUnlink(inFile, outFile);
  }
}

// دمج صورة أو فيديو مع صوت مثبت وإخراج فيديو MP4
export async function mergeMediaWithAudio(mediaBuffer, audioBuffer, { isVideo = false, duration = 6 } = {}) {
  const inMedia = tempPath(isVideo ? 'mp4' : 'jpg');
  const inAudio = tempPath('ogg');
  const outFile = tempPath('mp4');

  try {
    fs.writeFileSync(inMedia, mediaBuffer);
    fs.writeFileSync(inAudio, audioBuffer);

    const args = isVideo
      ? [
          '-y', '-i', inMedia, '-i', inAudio,
          '-map', '0:v:0', '-map', '1:a:0',
          '-t', String(duration), '-shortest',
          '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '96k',
          outFile
        ]
      : [
          '-y', '-loop', '1', '-i', inMedia, '-i', inAudio,
          '-t', String(duration), '-shortest',
          '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:black',
          '-c:v', 'libx264', '-tune', 'stillimage', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '96k',
          outFile
        ];

    await execFileAsync('ffmpeg', args);
    return fs.readFileSync(outFile);
  } finally {
    safeUnlink(inMedia, inAudio, outFile);
  }
}

// تحويل ملصق ثابت لصورة PNG
export async function stickerToImage(webpBuffer) {
  const inFile = tempPath('webp');
  const outFile = tempPath('png');
  try {
    fs.writeFileSync(inFile, webpBuffer);
    await execFileAsync('ffmpeg', ['-y', '-i', inFile, outFile]);
    return fs.readFileSync(outFile);
  } finally {
    safeUnlink(inFile, outFile);
  }
}

// تحويل فيديو لمربع جاهز للرسالة الدائرية (PTV)
export async function toVideoNote(videoBuffer, duration = 30) {
  const inFile = tempPath('mp4');
  const outFile = tempPath('mp4');
  try {
    fs.writeFileSync(inFile, videoBuffer);
    await execFileAsync('ffmpeg', [
      '-y', '-i', inFile, '-t', String(duration),
      '-vf', 'scale=480:480:force_original_aspect_ratio=increase,crop=480:480',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
      outFile
    ]);
    return fs.readFileSync(outFile);
  } finally {
    safeUnlink(inFile, outFile);
  }
}
