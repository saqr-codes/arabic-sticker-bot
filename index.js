import fs from 'fs';
import readline from 'readline';
import pino from 'pino';
import { Boom } from '@hapi/boom';
import makeWASocketImport, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore
} from '@whiskeysockets/baileys';

import {
  addExif,
  createSticker,
  toVoiceNote,
  trimMedia,
  mergeMediaWithAudio,
  stickerToImage,
  toVideoNote
} from './lib/media.js';

// إخفاء رسائل Closing session المزعجة من شاشة Termux
const origInfo = console.info;
console.info = (...args) => {
  if (typeof args[0] === 'string' && args[0].includes('Closing session')) return;
  origInfo(...args);
};

const makeWASocket = makeWASocketImport.default || makeWASocketImport;
const logger = pino({ level: 'silent' });
const CONFIG_PATH = './config.json';
const startTime = Date.now();

// ذاكرة مؤقتة للرسايل عشان الجروبات وإعادة التشفير تشتغل صح
const msgCache = new Map();
function cacheMessage(key, message) {
  if (!key?.id || !message) return;
  msgCache.set(key.id, message);
  if (msgCache.size > 500) {
    const firstKey = msgCache.keys().next().value;
    msgCache.delete(firstKey);
  }
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    const def = {
      prefix: '.',
      packname: 'ملصقاتي الصوتية',
      author: 'بوت الواتساب',
      emoji: '🔥',
      maxDuration: 6,
      mode: 'public',
      autoSticker: false
    };
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(def, null, 2));
    return def;
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
}

let config = loadConfig();
function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

const pinnedAudios = new Map();

function unwrapMessage(m) {
  if (!m) return null;
  if (m.ephemeralMessage) return unwrapMessage(m.ephemeralMessage.message);
  if (m.viewOnceMessage) return unwrapMessage(m.viewOnceMessage.message);
  if (m.viewOnceMessageV2) return unwrapMessage(m.viewOnceMessageV2.message);
  if (m.viewOnceMessageV2Extension) return unwrapMessage(m.viewOnceMessageV2Extension.message);
  if (m.documentWithCaptionMessage) return unwrapMessage(m.documentWithCaptionMessage.message);
  if (m.deviceSentMessage) return unwrapMessage(m.deviceSentMessage.message);
  return m;
}

function normalizeAr(str) {
  return str
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
}

function getMessageText(m) {
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();
}

async function getTargetMedia(sock, msg) {
  const content = unwrapMessage(msg.message);
  const contextInfo = content?.extendedTextMessage?.contextInfo;
  const quotedRaw = unwrapMessage(contextInfo?.quotedMessage);

  let targetObj = null;
  let mediaContent = null;

  if (quotedRaw && (quotedRaw.imageMessage || quotedRaw.videoMessage || quotedRaw.audioMessage || quotedRaw.stickerMessage)) {
    mediaContent = quotedRaw;
    targetObj = {
      key: {
        remoteJid: msg.key.remoteJid,
        id: contextInfo.stanzaId,
        participant: contextInfo.participant
      },
      message: quotedRaw
    };
  } else if (content && (content.imageMessage || content.videoMessage || content.audioMessage || content.stickerMessage)) {
    mediaContent = content;
    targetObj = { key: msg.key, message: content };
  }

  if (!targetObj) return null;

  let type = null;
  if (mediaContent.imageMessage) type = 'image';
  else if (mediaContent.videoMessage) type = 'video';
  else if (mediaContent.audioMessage) type = 'audio';
  else if (mediaContent.stickerMessage) type = 'sticker';

  const buffer = await downloadMediaMessage(
    targetObj,
    'buffer',
    {},
    { logger, reuploadRequest: sock.updateMediaMessage }
  );

  return { type, buffer, mediaContent };
}

function askQuestion(query) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(query, (ans) => {
    rl.close();
    resolve(ans);
  }));
}

function getMenuText() {
  const p = config.prefix;
  return `╭─── 🎧 *قائمة أوامر بوت الملصقات* ───╮

🔊 *【 قسم الملصقات الصوتية والدمج 】*
• *${p}صوت* — رد على فيديو لتحويله لملصق بصوت (أو رد على صورة/فيديو بعد تثبيت صوت لدمجهم)
• *${p}تثبيت* — رد على ريكورد أو صوت لحفظه ودمجه بأمر (${p}صوت)
• *${p}صوتي* — معرفة هل يوجد صوت مثبت حالياً
• *${p}الغاء_تثبيت* — مسح الصوت المثبت حالياً
• *${p}دمج* — رد على صورة أو فيديو لدمجه مع الصوت المثبت كفيديو MP4
• *${p}دائري* — رد على فيديو لتحويله لرسالة فيديو دائرية

🎨 *【 قسم الملصقات والحقوق والإيموجي 】*
• *${p}ملصق* — تحويل صورة أو فيديو لملصق (مربع مقصوص)
• *${p}ملصق_كامل* — تحويل صورة أو فيديو لملصق كامل بدون قص
• *${p}ايموجي* <إيموجي> — تغيير الإيموجي الافتراضي، أو بالرد على ملصق لتغيير إيموجي الملصق فوراً
• *${p}حقوق* <الاسم> | <الصانع> — تغيير اسم الحزمة والصانع لكل ملصقاتك
• *${p}سرقة* <الاسم> | <الصانع> | <إيموجي> — رد على أي ملصق لتغيير حقوقه وإيموجي بتاعه
• *${p}حقوقي* — عرض إعداداتك الحالية (الحزمة، الصانع، الإيموجي، المدة)
• *${p}لصورة* — رد على ملصق ثابت لتحويله لصورة PNG

🎙️ *【 قسم فلاتر وتعديل الصوت 】*
_(بالرد على ريكورد أو صوت أو فيديو)_
• *${p}تخين* — تضخيم الصوت (Bass عميق)
• *${p}سنجاب* — صوت سنجاب رفيع وسريع
• *${p}بطيء* — تبطيء الصوت
• *${p}سريع* — تسريع الصوت
• *${p}روبوت* — تحويل الصوت لصوت روبوت
• *${p}صدى* — إضافة صدى صوت
• *${p}معكوس* — عكس الصوت للخلف
• *${p}لصوت* — استخراج الصوت من أي فيديو كريكورد
• *${p}قص* <بداية> <نهاية> — قص صوت أو فيديو بالثواني (مثال: ${p}قص 0 6)

✨ *【 قسم فلاتر الملصقات 】*
_(بالرد على صورة أو فيديو)_
• *${p}مرآة* — قلب الصورة/الفيديو يمين وشمال وعملها ملصق
• *${p}رمادي* — ملصق أبيض وأسود
• *${p}دوران* — تدوير الصورة/الفيديو 90 درجة وعملها ملصق
• *${p}بكسلة* — تأثير بكسلة على الصورة وعملها ملصق

⚙️ *【 قسم التحكم والإعدادات 】*
• *${p}اوامر* — عرض هذه القائمة
• *${p}شغال* — فحص حالة البوت وسرعته
• *${p}مدة* <ثواني> — تغيير أقصى مدة للملصق المتحرك (من 2 إلى 10)
• *${p}عام* / *${p}خاص* — جعل البوت للجميع أو لرقمك فقط
• *${p}تلقائي* — تشغيل/إيقاف تحويل الصور لملصقات تلقائياً في الخاص

╰────────────────────────────╯
📌 *إعداداتك الآن:* ${config.packname} | ${config.author} | ${config.emoji}`;
}

const AUDIO_FILTERS = {
  'تخين': 'asetrate=44100*0.75,aresample=44100,bass=g=10',
  'سنجاب': 'asetrate=44100*1.45,aresample=44100',
  'بطيء': 'atempo=0.75',
  'بطئ': 'atempo=0.75',
  'سريع': 'atempo=1.5',
  'روبوت': "afftfilt=real='hypot(re,im)*sin(0)':imag='hypot(re,im)*cos(0)':win_size=512:overlap=0.75",
  'صدي': 'aecho=0.8:0.88:60:0.4',
  'معكوس': 'areverse'
};

const VISUAL_FILTERS = {
  'مراه': 'hflip',
  'مرايه': 'hflip',
  'رمادي': 'format=gray',
  'دوران': 'transpose=1',
  'بكسله': 'scale=iw/12:ih/12,scale=iw*12:ih*12:flags=neighbor'
};

async function handleMessage(sock, msg) {
  if (!msg?.message || msg.key.remoteJid === 'status@broadcast') return;

  cacheMessage(msg.key, msg.message);

  const jid = msg.key.remoteJid;
  const isGroup = jid.endsWith('@g.us');
  const sender = msg.key.fromMe ? 'owner' : (msg.key.participant || jid);
  const content = unwrapMessage(msg.message);
  const text = getMessageText(content);

  if (text) {
    const who = msg.key.fromMe ? 'ME' : sender.split('@')[0];
    console.log(`[${isGroup ? 'GROUP' : 'DM'}] ${who} -> ${text}`);
  }

  if (config.mode === 'private' && !msg.key.fromMe) {
    if (text.startsWith(config.prefix)) console.log('   ↳ Ignored (Bot is in PRIVATE mode)');
    return;
  }

  if (config.autoSticker && !isGroup && !msg.key.fromMe && content?.imageMessage && !text.startsWith(config.prefix)) {
    try {
      const buf = await downloadMediaMessage({ key: msg.key, message: content }, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
      const sticker = await createSticker(buf, {
        isVideo: false,
        packname: config.packname,
        author: config.author,
        emoji: config.emoji
      });
      await sock.sendMessage(jid, { sticker }, { quoted: msg });
    } catch {}
    return;
  }

  if (!text.startsWith(config.prefix)) return;

  const withoutPrefix = text.slice(config.prefix.length).trim();
  const parts = withoutPrefix.split(/\s+/);
  const rawCmd = parts[0];
  const cmd = normalizeAr(rawCmd);
  const argText = withoutPrefix.slice(rawCmd.length).trim();

  const reply = (txt) => sock.sendMessage(jid, { text: txt }, { quoted: msg });
  const react = (emj) => sock.sendMessage(jid, { react: { text: emj, key: msg.key } }).catch(() => {});

  try {
    if (['اوامر', 'القائمه', 'مساعده', 'قائمه', 'menu'].includes(cmd)) {
      return await reply(getMenuText());
    }

    if (['شغال', 'بينج', 'فحص', 'ping'].includes(cmd)) {
      const uptimeSec = Math.floor((Date.now() - startTime) / 1000);
      const mins = Math.floor(uptimeSec / 60);
      const hrs = Math.floor(mins / 60);
      return await reply(
        `✅ *البوت شغال زي الفل!*\n⏱️ مدة التشغيل: ${hrs} ساعة و ${mins % 60} دقيقة\n🔒 الوضع: ${config.mode === 'public' ? 'عام للجميع' : 'خاص بك فقط'}\n🎬 أقصى مدة للملصق: ${config.maxDuration} ثواني`
      );
    }

    if (['حقوقي', 'اعداداتي'].includes(cmd)) {
      return await reply(
        `⚙️ *إعدادات الملصقات الحالية:*\n• 📦 اسم الحزمة: *${config.packname}*\n• ✍️ اسم الصانع: *${config.author}*\n• 😀 الإيموجي الافتراضي: ${config.emoji}\n• ⏱️ أقصى مدة: ${config.maxDuration} ثواني\n• 🔄 التحويل التلقائي: ${config.autoSticker ? 'مفعّل' : 'مغلق'}\n• 🌐 الوضع: ${config.mode === 'public' ? 'عام' : 'خاص'}`
      );
    }

    if (['حقوق', 'تغيير_الحقوق'].includes(cmd)) {
      if (!argText.includes('|')) {
        return await reply(`❌ اكتب الأمر بالشكل ده:\n*${config.prefix}حقوق اسم الحزمة | اسم الصانع*\n\nمثال:\n${config.prefix}حقوق ملصقات كريم | كريم`);
      }
      const [pack, auth] = argText.split('|').map((s) => s.trim());
      if (pack) config.packname = pack;
      if (auth) config.author = auth;
      saveConfig();
      return await reply(`✅ تم تحديث الحقوق بنجاح!\n📦 الحزمة: *${config.packname}*\n✍️ الصانع: *${config.author}*`);
    }

    if (['ايموجي', 'تغيير_ايموجي', 'تغيير_الايموجي'].includes(cmd)) {
      if (!argText) {
        return await reply(`❌ اكتب الإيموجي جنب الأمر!\n• لتغييره كإيموجي افتراضي: *${config.prefix}ايموجي 😂*\n• لتغيير إيموجي ملصق معين: رد على الملصق بـ *${config.prefix}ايموجي 😂*`);
      }
      const newEmoji = argText.split(/\s+/)[0];
      const media = await getTargetMedia(sock, msg);

      if (media && media.type === 'sticker') {
        await react('⏳');
        const updated = await addExif(media.buffer, {
          packname: config.packname,
          author: config.author,
          emojis: [newEmoji]
        });
        await sock.sendMessage(jid, { sticker: updated }, { quoted: msg });
        return await react('✅');
      }

      config.emoji = newEmoji;
      saveConfig();
      return await reply(`✅ تم تغيير الإيموجي الافتراضي لكل ملصقاتك الجديدة إلى: ${config.emoji}`);
    }

    if (['سرقه', 'تعديل', 'wm'].includes(cmd)) {
      const media = await getTargetMedia(sock, msg);
      if (!media || media.type !== 'sticker') {
        return await reply(`❌ رد على ملصق بالأمر:\n*${config.prefix}سرقة اسم الحزمة | الصانع | 😂*`);
      }
      await react('⏳');
      const [pName, pAuth, pEmoji] = argText.split('|').map((s) => s?.trim());
      const updated = await addExif(media.buffer, {
        packname: pName || config.packname,
        author: pAuth || config.author,
        emojis: [pEmoji || config.emoji]
      });
      await sock.sendMessage(jid, { sticker: updated }, { quoted: msg });
      return await react('✅');
    }

    if (['عام', 'خاص', 'تلقائي', 'مده'].includes(cmd)) {
      if (!msg.key.fromMe) return await reply('🔒 الأمر ده متاح لصاحب البوت فقط.');

      if (cmd === 'عام') {
        config.mode = 'public';
        saveConfig();
        return await reply('🌐 تم تحويل البوت للوضع *العام* (أي شخص يقدر يستخدمه).');
      }
      if (cmd === 'خاص') {
        config.mode = 'private';
        saveConfig();
        return await reply('🔒 تم تحويل البوت للوضع *الخاص* (رقمك أنت فقط).');
      }
      if (cmd === 'تلقائي') {
        config.autoSticker = !config.autoSticker;
        saveConfig();
        return await reply(`🔄 التحويل التلقائي للصور في الخاص الآن: *${config.autoSticker ? 'مفعّل ✅' : 'مغلق ❌'}*`);
      }
      if (cmd === 'مده') {
        const sec = parseInt(argText, 10);
        if (isNaN(sec) || sec < 2 || sec > 10) {
          return await reply('❌ اختار رقم بين 2 و 10 ثواني. مثال: `.مدة 6`');
        }
        config.maxDuration = sec;
        saveConfig();
        return await reply(`⏱️ تم ضبط أقصى مدة للملصق المتحرك والصوتي على *${sec} ثواني*.`);
      }
    }

    if (['تثبيت', 'ثبت'].includes(cmd)) {
      const media = await getTargetMedia(sock, msg);
      if (!media || (media.type !== 'audio' && media.type !== 'video')) {
        return await reply('❌ رد على ريكورد أو مقطع صوتي (أو فيديو) بأمر `.تثبيت` عشان أحفظهولك.');
      }
      await react('⏳');
      const oggBuf = await toVoiceNote(media.buffer, {
        maxDuration: config.maxDuration,
        ext: media.type === 'video' ? 'mp4' : 'ogg'
      });
      pinnedAudios.set(sender, { buffer: oggBuf, savedAt: Date.now() });
      await react('📌');
      return await reply(`📌 تم تثبيت الصوت بنجاح (الحد الأقصى ${config.maxDuration} ثواني)!\nدلوقتي رد على أي صورة أو فيديو بـ *${config.prefix}صوت* أو *${config.prefix}دمج*.`);
    }

    if (['الغاء_تثبيت', 'مسح_صوت'].includes(cmd)) {
      if (pinnedAudios.delete(sender)) return await reply('🗑️ تم مسح الصوت المثبت.');
      return await reply('ℹ️ مفيش صوت مثبت حالياً.');
    }

    if (cmd === 'صوتي') {
      if (!pinnedAudios.has(sender)) return await reply('ℹ️ مفيش صوت مثبت حالياً. استخدم `.تثبيت` بالرد على ريكورد.');
      await sock.sendMessage(jid, {
        audio: pinnedAudios.get(sender).buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true
      }, { quoted: msg });
      return;
    }

    if (['صوت', 'ملصق_صوتي', 'saudio'].includes(cmd)) {
      const media = await getTargetMedia(sock, msg);
      if (!media || (media.type !== 'video' && media.type !== 'image')) {
        return await reply(`❌ رد على فيديو بـ *${config.prefix}صوت* لتحويله لملصق بصوته، أو ثبّت صوت بـ *${config.prefix}تثبيت* ورد على صورة/فيديو بـ *${config.prefix}صوت*.`);
      }

      const pinned = pinnedAudios.get(sender);
      if (media.type === 'image' && !pinned) {
        return await reply(`❌ عشان تعمل ملصق صوتي من صورة، لازم تثبّت صوت الأول بالرد على ريكورد بأمر *${config.prefix}تثبيت*.`);
      }

      await react('🎧');
      const stickerBuf = await createSticker(media.buffer, {
        isVideo: media.type === 'video',
        duration: config.maxDuration,
        packname: config.packname,
        author: config.author,
        emoji: config.emoji
      });

      const audioBuf = pinned
        ? pinned.buffer
        : await toVoiceNote(media.buffer, { maxDuration: config.maxDuration, ext: 'mp4' });

      const sentSticker = await sock.sendMessage(jid, { sticker: stickerBuf }, { quoted: msg });
      await sock.sendMessage(jid, {
        audio: audioBuf,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true
      }, { quoted: sentSticker });

      return await react('✅');
    }

    if (cmd === 'دمج') {
      const pinned = pinnedAudios.get(sender);
      if (!pinned) return await reply(`❌ ثبت صوت الأول بأمر *${config.prefix}تثبيت* بالرد على ريكورد.`);
      const media = await getTargetMedia(sock, msg);
      if (!media || (media.type !== 'image' && media.type !== 'video')) {
        return await reply(`❌ رد على صورة أو فيديو بأمر *${config.prefix}دمج*.`);
      }
      await react('🎬');
      const merged = await mergeMediaWithAudio(media.buffer, pinned.buffer, {
        isVideo: media.type === 'video',
        duration: config.maxDuration
      });
      await sock.sendMessage(jid, { video: merged, caption: '✅ تم الدمج بالصوت المثبت!' }, { quoted: msg });
      return await react('✅');
    }

    if (['ملصق', 'ستيكر', 'ملصق_كامل', 's'].includes(cmd)) {
      const media = await getTargetMedia(sock, msg);
      if (!media || (media.type !== 'image' && media.type !== 'video')) {
        return await reply(`❌ ابعت صورة أو فيديو أو رد عليهم بـ *${config.prefix}${rawCmd}*`);
      }
      await react('⏳');
      const sticker = await createSticker(media.buffer, {
        isVideo: media.type === 'video',
        full: cmd === 'ملصق_كامل',
        duration: config.maxDuration,
        packname: config.packname,
        author: config.author,
        emoji: config.emoji
      });
      await sock.sendMessage(jid, { sticker }, { quoted: msg });
      return await react('✅');
    }

    if (['لصوره', 'صوره'].includes(cmd)) {
      const media = await getTargetMedia(sock, msg);
      if (!media || media.type !== 'sticker') {
        return await reply('❌ رد على ملصق ثابت بأمر `.لصورة` لتحويله لصورة.');
      }
      await react('⏳');
      const png = await stickerToImage(media.buffer);
      await sock.sendMessage(jid, { image: png, caption: '✅ تم التحويل لصورة' }, { quoted: msg });
      return await react('✅');
    }

    if (['دائري', 'دايره', 'ptv'].includes(cmd)) {
      const media = await getTargetMedia(sock, msg);
      if (!media || media.type !== 'video') {
        return await reply('❌ رد على فيديو بأمر `.دائري` لتحويله لرسالة فيديو دائرية.');
      }
      await react('⏳');
      const vidNote = await toVideoNote(media.buffer, 30);
      await sock.sendMessage(jid, { video: vidNote, ptv: true }, { quoted: msg });
      return await react('✅');
    }

    if (['لصوت', 'mp3'].includes(cmd)) {
      const media = await getTargetMedia(sock, msg);
      if (!media || media.type !== 'video') {
        return await reply('❌ رد على فيديو بأمر `.لصوت` لاستخراج الصوت منه.');
      }
      await react('⏳');
      const audio = await toVoiceNote(media.buffer, { maxDuration: 120, ext: 'mp4' });
      await sock.sendMessage(jid, { audio, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: msg });
      return await react('✅');
    }

    if (cmd === 'قص') {
      const media = await getTargetMedia(sock, msg);
      if (!media || (media.type !== 'audio' && media.type !== 'video')) {
        return await reply(`❌ رد على صوت أو فيديو بـ: *${config.prefix}قص 0 6* (البداية والنهاية بالثواني).`);
      }
      const [startStr, endStr] = argText.split(/\s+/);
      const start = parseFloat(startStr);
      const end = parseFloat(endStr);
      if (isNaN(start) || isNaN(end) || end <= start) {
        return await reply(`❌ اكتب الثواني صح. مثال: *${config.prefix}قص 2 8*`);
      }
      await react('✂️');
      const isAudio = media.type === 'audio';
      const trimmed = await trimMedia(media.buffer, { start, end, isAudio });
      if (isAudio) {
        await sock.sendMessage(jid, { audio: trimmed, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: msg });
      } else {
        await sock.sendMessage(jid, { video: trimmed, caption: `✂️ تم القص من ${start}ث إلى ${end}ث` }, { quoted: msg });
      }
      return await react('✅');
    }

    if (AUDIO_FILTERS[cmd]) {
      const media = await getTargetMedia(sock, msg);
      if (!media || (media.type !== 'audio' && media.type !== 'video')) {
        return await reply(`❌ رد على ريكورد أو صوت أو فيديو بأمر *${config.prefix}${rawCmd}*`);
      }
      await react('🎚️');
      const filtered = await toVoiceNote(media.buffer, {
        maxDuration: 60,
        audioFilter: AUDIO_FILTERS[cmd],
        ext: media.type === 'video' ? 'mp4' : 'ogg'
      });
      await sock.sendMessage(jid, { audio: filtered, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: msg });
      return await react('✅');
    }

    if (VISUAL_FILTERS[cmd]) {
      const media = await getTargetMedia(sock, msg);
      if (!media || (media.type !== 'image' && media.type !== 'video')) {
        return await reply(`❌ رد على صورة أو فيديو بأمر *${config.prefix}${rawCmd}*`);
      }
      await react('✨');
      const sticker = await createSticker(media.buffer, {
        isVideo: media.type === 'video',
        duration: config.maxDuration,
        extraFilter: VISUAL_FILTERS[cmd],
        packname: config.packname,
        author: config.author,
        emoji: config.emoji
      });
      await sock.sendMessage(jid, { sticker }, { quoted: msg });
      return await react('✅');
    }

  } catch (err) {
    console.error('❌ Command error:', err);
    await react('❌');
    await reply('⚠️ حصل خطأ أثناء معالجة الملف. اتأكد إن الفيديو مش طويل أوي أو مش تالف وجرب تاني.');
  }
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState('./session');
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    syncFullHistory: false,
    markOnlineOnConnect: false,
    getMessage: async (key) => msgCache.get(key.id) || { conversation: '' }
  });

  // حفظ الرسايل المرسلة في الكاش لدعم إعادة التشفير في الجروبات
  const originalSend = sock.sendMessage.bind(sock);
  sock.sendMessage = async (jid, content, options) => {
    const sent = await originalSend(jid, content, options);
    if (sent?.key?.id && sent?.message) cacheMessage(sent.key, sent.message);
    return sent;
  };

  if (!sock.authState.creds.registered) {
    console.log('\n========================================');
    console.log('Pairing WhatsApp Bot via Phone Code');
    console.log('========================================');
    const rawNum = await askQuestion('Enter phone number with country code (e.g. 201012345678): ');
    const phoneNumber = rawNum.replace(/[^0-9]/g, '');

    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(phoneNumber);
        const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
        console.log(`\n✅ Pairing Code: ${formatted}\n`);
      } catch (err) {
        console.error('❌ Pairing error:', err.message);
      }
    }, 3000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      console.log(`✅ Bot connected! Mode: ${config.mode.toUpperCase()} | Prefix: ${config.prefix}`);
    } else if (connection === 'close') {
      const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log(`⚠️ Disconnected (code: ${code}). ${shouldReconnect ? 'Reconnecting...' : 'Logged out.'}`);
      if (shouldReconnect) startBot();
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      await handleMessage(sock, msg);
    }
  });
}

startBot();
