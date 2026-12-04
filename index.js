require('dotenv').config();
const fs = require('fs');
const path = require('path');
const dns = require('dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);
dns.setDefaultResultOrder('ipv4first');
const https = require('https');
const botTlsAgent = new https.Agent({ family: 4, keepAlive: true });
const TelegramBot = require('node-telegram-bot-api');
const { Pool, types } = require('pg');
const express = require('express');
// BIGINT (int8) qiymatlarni satr emas, son sifatida qaytaramiz.
// Aks holda "12" >= "5" kabi solishtirishlar noto'g'ri ishlaydi.
types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
const analytics = require('./analytics');

// --- SOZLAMALAR ---
const token = process.env.BOT_TOKEN;
const adminId = parseInt(process.env.ADMIN_ID);
const dbChannelId = process.env.DB_CHANNEL_ID;

// --- YENGIL REJIM: obuna tekshiruvi va xato logini cheklash ---
const CHECK_BATCH = 15;
const CHECK_INTERVAL_MS = 10 * 1000;
const CHAT_CACHE_MS = 5 * 60 * 1000;
const LOG_THROTTLE_MS = 60 * 1000;
const blockedChats = new Set();
const lastChecked = new Map();
const logOnce = new Map();
let refreshingDelivered = false;
let sponsorChannelsCache = [];
let sponsorCacheAt = 0;

function isForbidden(e) {
    const m = String((e && (e.message || e.description)) || '').toLowerCase();
    return m.includes('bot was blocked by the user') || m.includes('user is deactivated') ||
        m.includes('user not found') || m.includes('chat not found') || m.includes('bot was kicked');
}
function extractUrl(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    const found = raw.match(/https?:\/\/[^\s<>"']+/gi) || [];
    // Avval to'g'ri domenli havolani topamiz (matn ichida bo'lsa ham)
    for (const c of found.slice().reverse()) {
        const clean = c.replace(/[.,;:!?)\]]+$/, '');
        try {
            const u = new URL(clean);
            if (u.hostname.includes('.')) return clean;
        } catch (e) { /* keyingi nomzod */ }
    }
    // To'g'ri domen bo'lmasa ham, yuborilgan havolani saqlaymiz вЂ” yuborishda zaxira usul ishlatiladi
    if (found.length) return found[found.length - 1].replace(/[.,;:!?)\]]+$/, '');
    if (/^[\w.-]+(\/\S*)?$/.test(raw)) return 'https://' + raw;
    return raw.replace(/\s+/g, ' ');
}
function markBlocked(chatId, e) {
    const id = Number(chatId);
    if (!id || blockedChats.has(id)) return;
    blockedChats.add(id);
    analytics.trackBlocked(id, e);
    pgQuery('INSERT INTO blocked_users (chat_id) VALUES ($1) ON CONFLICT (chat_id) DO NOTHING', [id]).catch(() => {});
}
function logThrottled(key, message) {
    const now = Date.now();
    if (now - (logOnce.get(key) || 0) < LOG_THROTTLE_MS) return;
    logOnce.set(key, now);
    if (logOnce.size > 200) logOnce.clear();
    console.error(message);
}
async function loadBlockedChats() {
    try {
        const r = await pgQuery('SELECT chat_id FROM blocked_users');
        r.rows.forEach(x => blockedChats.add(Number(x.chat_id)));
    } catch (e) { /* jadval hali yo'q bo'lishi mumkin */ }
}
async function getSponsorChannels() {
    const now = Date.now();
    if (now - sponsorCacheAt < 60 * 1000 && sponsorChannelsCache.length) return sponsorChannelsCache;
    try {
        const r = await pgQuery('SELECT * FROM sponsor_channels');
        sponsorChannelsCache = r.rows;
        sponsorCacheAt = now;
    } catch (e) { sponsorChannelsCache = []; }
    return sponsorChannelsCache;
}

// --- POSTGRESQL BAZA ---
const dbUrl = process.env.DATABASE_URL;
const dbParts = new URL(dbUrl);
const pool = new Pool({
    host: dbParts.hostname,
    port: parseInt(dbParts.port || '5432'),
    database: dbParts.pathname.replace(/^\//, ''),
    user: decodeURIComponent(dbParts.username),
    password: decodeURIComponent(dbParts.password),
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
});
const pgConnected = { ok: false };
pool.on('error', (e) => console.error('PG pool xato:', e.message));
async function pgQuery(text, params) {
    return await pool.query(text, params);
}
async function waitDB() {
    try {
        await pool.query('SELECT 1');
        pgConnected.ok = true;
        console.log('PostgreSQL ulandi');
        await loadBlockedChats();
    } catch (e) {
        pgConnected.ok = false;
        console.error('PostgreSQL ulanishda xato:', e.message);
        setTimeout(waitDB, 5000);
    }
}
const dbReady = () => pgConnected.ok;

// --- YAGONA NUSXA TEKSHIRUVI (ikkita bot bir token bilan ishlamasin) ---
const lockFile = path.join(__dirname, '.bot.pid');
try {
    const oldPid = parseInt(fs.readFileSync(lockFile, 'utf8'), 10);
    if (oldPid) {
        try {
            process.kill(oldPid, 0);
            console.log('!!! Bot allaqachon ishlayapti (PID ' + oldPid + '). Ikkinchi nusxa qo\'zg\'atilmaydi.');
            process.exit(1);
        } catch (e) { /* eski jarayon o'chgan */ }
    }
} catch (e) { /* lock fayl yo'q */ }
fs.writeFileSync(lockFile, String(process.pid));
const removeLock = () => { try { fs.unlinkSync(lockFile); } catch (e) {} };
process.on('exit', removeLock);
process.on('SIGINT', () => { removeLock(); process.exit(0); });
process.on('SIGTERM', () => { removeLock(); process.exit(0); });

// --- SERVER ---
const app = express();
app.get('/', (req, res) => res.send('Bot faol va ishlamoqda!'));
app.listen(process.env.PORT || 3000, () => console.log('Server ishladi'));

// --- BOT ---
const bot = new TelegramBot(token, { polling: true, request: { agent: botTlsAgent } });
let botUsername = null;
async function getBotUsername() {
    if (!botUsername) {
        try { botUsername = (await bot.getMe()).username; } catch (e) {}
    }
    return botUsername;
}

// --- ANALYTICS (statistika tizimi) ---
analytics.init(bot, pgQuery, adminId);
analytics.startDailyReport();

// Hech qanday xato botni o'ldirmasligi uchun himoya
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e && e.message || e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e && e.message || e));

// --- POSTGRESQL ULANISH ---
waitDB();
setInterval(updateBotBio, 3600 * 1000);

async function updateBotBio() {
    try {
        if (!dbReady()) return;
        const u = await pgQuery('SELECT COUNT(*)::int AS c FROM users');
        const m = await pgQuery('SELECT COUNT(*)::int AS c FROM movies');
        await bot.setMyShortDescription({
            short_description: `рџЋ¬ Kino kodini yuboring!\n\nрџ‘Ґ ${u.rows[0].c} | рџ’ї ${m.rows[0].c}`
        });
    } catch (e) { console.error('Bio xato:', e.message); }
}

// --- ADMIN HOLATI ---
const adminState = new Map();
const pendingMovies = new Map();

const adminKeyboard = {
    reply_markup: {
        keyboard: [
            ['рџЋ¬ Kino Yuklash', "рџ—‘ Kino O'chirish"],
            ['рџ“Љ Statistika', 'рџ“ў Reklama Tarqatish'],
            ['рџ“ў Kanallar Sozlamasi']
        ],
        resize_keyboard: true
    }
};

// Yuklashda kontent turini tanlash tugmalari
const typeKeyboard = {
    reply_markup: {
        inline_keyboard: [
            [{ text: 'рџЋ¬ Video', callback_data: 'utype_video' }],
            [{ text: 'рџ”— Link', callback_data: 'utype_link' }],
            [{ text: 'рџ–ј Rasm', callback_data: 'utype_photo' }],
            [{ text: 'рџ“„ Hujjat', callback_data: 'utype_document' }],
            [{ text: 'рџљ« Bekor', callback_data: 'ucancel' }]
        ]
    }
};

const cancelKeyboard = {
    reply_markup: {
        keyboard: [['рџљ« Bekor qilish']],
        resize_keyboard: true
    }
};

// --- OBUNA TEKSHIRUVLARI ---
async function getMissingChannels(chatId) {
    if (chatId === adminId) return [];
    const id = Number(chatId);
    if (blockedChats.has(id)) return [];
    const channels = await getSponsorChannels();
    const missing = [];
    for (const ch of channels) {
        try {
            const m = await bot.getChatMember(ch.channel_id, chatId);
            if (['left', 'kicked'].includes(m.status)) missing.push(ch);
        } catch (e) {
            if (isForbidden(e)) {
                markBlocked(id, e);
                return [];
            }
            // 502 / timeout вЂ” vaqtinchalik xato: foydalanuvchini "obuna yo'q" deb jazolamaymiz
            logThrottled('chan:' + ch.id + ':' + (e && e.code), 'Kanal xato (vaqtinchalik): ' + ch.name + ' ' + (e && e.message));
        }
    }
    return missing;
}

function buildSubKeyboard(channels) {
    const rows = channels.map((ch, i) => [
        { text: `${i + 1}-obuna`, url: ch.link }
    ]);
    rows.push([{ text: 'вњ… Tekshirish', callback_data: 'check_sub' }]);
    return { inline_keyboard: rows };
}

// --- KINO YUBORISH ---
async function cleanupMovie(movieId) {
    try {
        const m = await pgQuery('SELECT code FROM movies WHERE id = $1', [movieId]);
        if (m.rows[0]) await pgQuery('DELETE FROM delivered_movies WHERE movie_code = $1', [m.rows[0].code]);
        await pgQuery('DELETE FROM movies WHERE id = $1', [movieId]);
    } catch (e) { console.error(e); }
}

async function sendMovie(chatId, movieId) {
    let upd = null;
    try {
        const updRes = await pgQuery('UPDATE movies SET views = views + 1 WHERE id = $1 RETURNING *', [movieId]);
        upd = updRes.rows[0];
        if (!upd) return false;
        const isUser = chatId !== adminId;
        const type = upd.type || 'video';
        const cap = `рџЋ¬ <b>${upd.caption}</b>\n\nрџ‘Ѓ Ko'rishlar: ${upd.views}\nрџ¤– Bot: @${await getBotUsername()}`;
        const opt = { parse_mode: 'HTML', ...(isUser ? { protect_content: true } : {}) };

        let sentMsg;
        if (type === 'link') {
            const raw = String(upd.url || '').trim();
            let buttonUrl = null;
            try {
                const u = new URL(raw);
                if (u.protocol === 'http:' || u.protocol === 'https:') buttonUrl = raw;
            } catch (e) { /* tugmasiz yuboramiz */ }

            if (buttonUrl) {
                try {
                    sentMsg = await bot.sendMessage(chatId, cap, {
                        ...opt,
                        disable_web_page_preview: true,
                        reply_markup: {
                            inline_keyboard: [[{ text: upd.button_text || 'Batafsil / Ko`rish', url: buttonUrl }]]
                        }
                    });
                } catch (e) {
                    // Telegram tugmadagi URL'ni rad etsa вЂ” oddiy xabar sifatida yuboramiz
                    buttonUrl = null;
                    logThrottled('linkbtn:' + (e && e.code), 'Link tugmasi xato: ' + (e && e.message));
                }
            }
            if (!sentMsg) {
                const text = cap + (raw ? `\n\nрџ”— ${raw}` : '');
                sentMsg = await bot.sendMessage(chatId, text, { ...opt, disable_web_page_preview: false });
            }
        } else if (type === 'photo') {
            sentMsg = await bot.sendPhoto(chatId, upd.file_id, { caption: cap, ...opt });
        } else if (type === 'document') {
            sentMsg = await bot.sendDocument(chatId, upd.file_id, { caption: cap, ...opt });
        } else {
            sentMsg = await bot.sendVideo(chatId, upd.file_id, { caption: cap, ...opt });
        }

        if (isUser) {
            try {
                await pgQuery('INSERT INTO delivered_movies (chat_id, message_id, movie_code) VALUES ($1,$2,$3)', [chatId, sentMsg.message_id, upd.code]);
            } catch (e) {}
            analytics.trackEvent('download', chatId, { movie_code: upd.code });
        }
        return true;
    } catch (e) {
        // Kontent yuborilmadi. Fayl CHINDAKAM o'chirilganligi aniq bo'lsa вЂ” bazadan o'chiramiz.
        // Aks holda (katta fayl, flood va h.k.) kino O'CHIRILMAYDI, faqat xato xabar yuboriladi.
        let deleted = false;
        if (upd && upd.file_id && upd.type !== 'link') {
            try {
                await bot.getFile(upd.file_id);
            } catch (e2) {
                const m = (e2.message || '').toLowerCase();
                deleted = !m.includes('too big') && !m.includes('flood');
            }
        }
        if (upd && deleted) {
            await cleanupMovie(upd.id);
            bot.sendMessage(chatId, 'вќЊ Bu kod bekor qilingan').catch(() => {});
        } else {
            analytics.trackBlocked(chatId, e);
            bot.sendMessage(chatId, 'вќЊ Kino uzilmayapti').catch(() => {});
        }
        return false;
    }
}

// --- KANALDA YO'QOLGAN KINOLARNI AVTO-SKANER QILISH O'CHIRILDI ---
// Eslatma: getFile tekshiruvi katta/uzoq saqlanadigan video uchun xato qaytarishi
// mumkin, bu esa to'g'ri kinolarni bazadan o'chirib yuborardi. Shu uchun olib tashlandi.
// Endi kino bazadan faqat admin qo'lda (admin panel) yoki sendVideo aniq xato bersa chiqariladi.

async function finishSubscription(chatId, msgId, queryId) {
    try { if (queryId) await bot.answerCallbackQuery(queryId, { text: 'вњ…' }); } catch (e) {}
    try { await bot.deleteMessage(chatId, msgId); } catch (e) {}
    const pend = pendingMovies.get(chatId);
    if (pend) {
        pendingMovies.delete(chatId);
        const m = await pgQuery('SELECT * FROM movies WHERE code = $1', [pend.code]);
        if (m.rows[0]) await sendMovie(chatId, m.rows[0].id);
    } else {
        bot.sendMessage(chatId, 'вњ…');
    }
}

// --- OBUNA AVTO-YANGILANISHI (hech narsa bosmasdan tugmalar o'zi o'chadi) ---
let refreshing = false;
async function refreshPendingSubs() {
    if (refreshing) return;
    if (pendingMovies.size === 0) return;
    if (!dbReady()) return;
    refreshing = true;
    try {
        for (const [chatId, pend] of pendingMovies) {
            const missing = await getMissingChannels(chatId);
            if (missing.length === 0) {
                // Hammasiga a'zo bo'ldi вЂ” kino avto yuboriladi, tugmalar o'chadi
                if (pendingMovies.get(chatId) === pend) pendingMovies.delete(chatId);
                try { await bot.deleteMessage(chatId, pend.msgId); } catch (e) {}
                const m = await pgQuery('SELECT * FROM movies WHERE code = $1', [pend.code]);
                if (m.rows[0]) await sendMovie(chatId, m.rows[0].id);
            } else {
                // Yangi holat: chiqib ketgan bo'lsa tugma qaytadi, a'zo bo'lgan bo'lsa yo'qoladi
                try {
                    await bot.editMessageReplyMarkup(buildSubKeyboard(missing), {
                        chat_id: chatId,
                        message_id: pend.msgId
                    });
                } catch (e) {}
            }
            await new Promise(r => setTimeout(r, 700));
        }
    } finally {
        refreshing = false;
    }
}
setInterval(refreshPendingSubs, 5000);

// --- YUBORILGAN KINOLARNI TEKSHIRISH (OBUNA BUZILSA вЂ” KINO O'CHIRILADI, OBUNA TUGMASI QAYTADI) ---
async function revokeDeliveredForChat(chatId, knownMissing) {
    const id = Number(chatId);
    if (blockedChats.has(id)) {
        await pgQuery('DELETE FROM delivered_movies WHERE chat_id = $1', [chatId]).catch(() => {});
        return;
    }
    try {
        const r = await pgQuery('SELECT * FROM delivered_movies WHERE chat_id = $1', [chatId]);
        const entries = r.rows;
        if (entries.length === 0) return;
        for (const entry of entries) {
            try {
                await bot.deleteMessage(chatId, entry.message_id);
            } catch (e) {
                if (isForbidden(e)) {
                    markBlocked(id, e);
                    break;
                }
                logThrottled('del:' + (e && e.code), 'Xabar o\'chirish xato: ' + (e && e.message));
            }
        }
        if (blockedChats.has(id)) {
            await pgQuery('DELETE FROM delivered_movies WHERE chat_id = $1', [chatId]).catch(() => {});
            return;
        }
        const missing = knownMissing || await getMissingChannels(chatId);
        if (missing.length === 0) return;
        const sent = await bot.sendMessage(chatId, 'вљ пёЏ Kanal obunasi buzildi! Kinoni olish uchun quyidagi kanalga obuna bo\'ling:', {
            reply_markup: buildSubKeyboard(missing)
        });
        const lastCode = entries[entries.length - 1].movie_code;
        pendingMovies.set(chatId, { code: lastCode, msgId: sent.message_id });
        await pgQuery('DELETE FROM delivered_movies WHERE chat_id = $1', [chatId]);
    } catch (e) {
        if (isForbidden(e)) {
            markBlocked(id, e);
            await pgQuery('DELETE FROM delivered_movies WHERE chat_id = $1', [chatId]).catch(() => {});
        } else {
            logThrottled('revoke:' + (e && e.code), 'Delivered revoke xato: ' + (e && e.message));
        }
    }
}
async function checkAllDelivered() {
    if (!dbReady() || refreshingDelivered) return;
    refreshingDelivered = true;
    try {
        const r = await pgQuery('SELECT DISTINCT chat_id FROM delivered_movies');
        const now = Date.now();
        const candidates = r.rows
            .map(x => Number(x.chat_id))
            .filter(id => !blockedChats.has(id) && now - (lastChecked.get(id) || 0) > CHAT_CACHE_MS)
            .sort((a, b) => (lastChecked.get(a) || 0) - (lastChecked.get(b) || 0));
        for (const chatId of candidates.slice(0, CHECK_BATCH)) {
            lastChecked.set(chatId, now);
            const missing = await getMissingChannels(chatId);
            if (missing.length > 0) await revokeDeliveredForChat(chatId, missing);
        }
        if (lastChecked.size > 5000) {
            for (const [id, t] of lastChecked) if (now - t > CHAT_CACHE_MS * 2) lastChecked.delete(id);
        }
    } catch (e) {
        logThrottled('checkall:' + (e && e.code), 'Check delivered xato: ' + (e && e.message));
    } finally {
        refreshingDelivered = false;
    }
}
setInterval(checkAllDelivered, CHECK_INTERVAL_MS);

// --- MESSAGE HANDLER ---
bot.on('message', (msg) => {
    (async () => {
    const chatType = msg.chat.type;

    // Guruh/superguruhda "kirdi/chiqdi" xizmat xabarlarini avto o'chirish
    if (chatType === 'supergroup' || chatType === 'group') {
        if (msg.new_chat_members || msg.left_chat_member) {
            try { await bot.deleteMessage(msg.chat.id, msg.message_id); } catch (e) {}
        }
        return;
    }

    if (chatType !== 'private') return;
    if (process.env.DEBUG_MSG) console.log('msg', msg.chat.id, msg.text);

    const chatId = msg.chat.id;
    const text = msg.text;
    const video = msg.video;

    // Foydalanuvchini saqlash (baza ulanganda)
    if (dbReady()) {
        try {
            const exists = await pgQuery('SELECT 1 FROM users WHERE chat_id = $1', [chatId]);
            if (!exists.rows[0]) {
                await pgQuery('INSERT INTO users (chat_id, first_name) VALUES ($1,$2)', [chatId, msg.chat.first_name || null]);
            }
        } catch (e) { console.error(e); }
    }

    // --- ADMIN ---
    if (chatId === adminId) {
        if (text === 'рџљ« Bekor qilish' || text === '/cancel') {
            adminState.delete(chatId);
            return bot.sendMessage(chatId, 'вќЊ Bekor qilindi.', adminKeyboard);
        }

        const state = adminState.get(chatId);
        const adminCmds = ['/start', '/panel', 'рџЋ¬ Kino Yuklash', "рџ—‘ Kino O'chirish", 'рџ“Љ Statistika', 'рџ“ў Reklama Tarqatish', 'рџ“ў Kanallar Sozlamasi'];
        const isAdminCmd = text && adminCmds.includes(String(text).trim());

        // Admin kutish holatida (video/kod/reklama kutayotganda) boshqa panel tugmasini bossa вЂ”
        // tugma matnini kutilayotgan xabar sifatida qabul qilmaymiz, o'sha tugma vazifasiga o'tamiz.
        if (state && isAdminCmd) adminState.delete(chatId);

        if (state && !isAdminCmd) {
            // KONTENT YUKLASH OQIMI
            if (state.step === 'await_media') {
                // video / rasm / hujjat qabul
                const media = video || msg.photo || (msg.document ? msg.document : null) ||
                    (msg.audio ? msg.audio : null) || (msg.voice ? msg.voice : null);
                if (media) {
                    let fileId = null, caption = (msg.caption || state.caption || 'Kino');
                    // Photos array holatida oxirgi (eng yuqori sifat) olinadi
                    if (Array.isArray(msg.photo)) {
                        fileId = msg.photo[msg.photo.length - 1].file_id;
                    } else if (video) {
                        fileId = video.file_id;
                    } else if (msg.document) {
                        fileId = msg.document.file_id;
                    } else if (msg.audio) {
                        fileId = msg.audio.file_id;
                    } else if (msg.voice) {
                        fileId = msg.voice.file_id;
                    }
                    adminState.set(chatId, { step: 'await_code', type: state.type, fileId, url: null, buttonText: null, caption });
                    // Saqlash vaqtida default caption
                    return bot.sendMessage(chatId, 'вњ… Qabul. <b>Kod</b> yozing:', { parse_mode: 'HTML', ...cancelKeyboard });
                }
                return bot.sendMessage(chatId, state.type === 'photo' ? 'вљ пёЏ Rasm yuboring:' : state.type === 'document' ? 'вљ пёЏ Hujjat/fayl yuboring:' : 'вљ пёЏ Video fayl yuboring:');
            }

            if (state.step === 'await_link_url') {
                if (text) {
                    const url = extractUrl(text);
                    if (!url) {
                        return bot.sendMessage(chatId, 'вљ пёЏ To\'g\'ri URL yuboring (masalan: https://example.com/kino). Matn emas, faqat manzil.', cancelKeyboard);
                    }
                    adminState.set(chatId, { step: 'await_link_btn', type: 'link', url, caption: state.caption || 'Link' });
                    return bot.sendMessage(chatId, 'рџ”— Tugma <b>nomini</b> yozing (foydalanuvchi ko\'radigan):', { parse_mode: 'HTML', ...cancelKeyboard });
                }
                return bot.sendMessage(chatId, 'вљ пёЏ Sayt manzili (URL) yuboring:', cancelKeyboard);
            }

            if (state.step === 'await_link_btn') {
                if (text) {
                    adminState.set(chatId, { step: 'await_code', type: 'link', fileId: null, url: state.url, buttonText: text.trim(), caption: state.caption || 'Link' });
                    return bot.sendMessage(chatId, 'вњ… Link qabul. <b>Kod</b> yozing:', { parse_mode: 'HTML', ...cancelKeyboard });
                }
                return bot.sendMessage(chatId, 'вљ пёЏ Tugma nomini yozing:', cancelKeyboard);
            }

            if (state.step === 'await_code') {
                if (text) {
                    const code = text.trim();
                    const dup = await pgQuery('SELECT 1 FROM movies WHERE code = $1', [code]);
                    if (dup.rows[0]) {
                        return bot.sendMessage(chatId, 'вќЊ Kod band. Boshqa kod:', cancelKeyboard);
                    }
                    const type = state.type || 'video';
                    // Link bo'lmasa media kanalga yuklanadi
                    if (type !== 'link') {
                        bot.sendMessage(chatId, 'вЏі...');
                        try {
                            let sentMsg;
                            if (type === 'photo') {
                                sentMsg = await bot.sendPhoto(dbChannelId, state.fileId, {
                                    caption: `рџ’ї ${code}\nрџ“„ ${state.caption}\nрџ‘Ѓ @${(await getBotUsername())}`
                                });
                            } else if (type === 'document') {
                                sentMsg = await bot.sendDocument(dbChannelId, state.fileId, {
                                    caption: `рџ’ї ${code}\nрџ“„ ${state.caption}\nрџ‘Ѓ @${(await getBotUsername())}`
                                });
                            } else {
                                sentMsg = await bot.sendVideo(dbChannelId, state.fileId, {
                                    caption: `рџ’ї ${code}\nрџ“„ ${state.caption}\nрџ‘Ѓ @${(await getBotUsername())}`
                                });
                            }
                            await pgQuery(
                                'INSERT INTO movies (code, file_id, caption, channel_msg_id, type, url, button_text) VALUES ($1,$2,$3,$4,$5,$6,$7)',
                                [code, state.fileId, state.caption, sentMsg.message_id, type, null, null]
                            );
                            adminState.delete(chatId);
                            return bot.sendMessage(chatId, `вњ… Qo'shildi. Kod: <code>${code}</code>`, { parse_mode: 'HTML', ...adminKeyboard });
                        } catch (err) {
                            console.error(err);
                            return bot.sendMessage(chatId, 'вќЊ Bot maxfiy kanalda admin emas yoki ID xato.', cancelKeyboard);
                        }
                    } else {
                        // Link вЂ” kanalga matn ko'rinishida joylanadi
                        bot.sendMessage(chatId, 'вЏі...');
                        try {
                            await pgQuery(
                                'INSERT INTO movies (code, file_id, caption, channel_msg_id, type, url, button_text) VALUES ($1,$2,$3,$4,$5,$6,$7)',
                                [code, null, state.caption || 'Link', null, type, state.url, state.buttonText]
                            );
                            adminState.delete(chatId);
                            return bot.sendMessage(chatId, `вњ… Qo'shildi. Kod: <code>${code}</code> (tugma: "${state.buttonText}")`, { parse_mode: 'HTML', ...adminKeyboard });
                        } catch (err) {
                            console.error(err);
                            return bot.sendMessage(chatId, 'вќЊ Xatolik. Qayta urinib ko\'ring.', cancelKeyboard);
                        }
                    }
                }
            }

            if (state.step === 'await_del_code') {
                if (text) {
                    const code = text.trim();
                    const m = await pgQuery('SELECT * FROM movies WHERE code = $1', [code]);
                    const movie = m.rows[0];
                    if (!movie) return bot.sendMessage(chatId, 'вќЊ Topilmadi. Kod:', cancelKeyboard);
                    if (movie.channel_msg_id) {
                        try { await bot.deleteMessage(dbChannelId, movie.channel_msg_id); } catch (e) {}
                    }
                    await pgQuery('DELETE FROM movies WHERE id = $1', [movie.id]);
                    await pgQuery('DELETE FROM delivered_movies WHERE movie_code = $1', [code]);
                    adminState.delete(chatId);
                    return bot.sendMessage(chatId, `рџ—‘ O'chirildi: <code>${code}</code>`, { parse_mode: 'HTML', ...adminKeyboard });
                }
            }

            if (state.step === 'add_ch_id') {
                try {
                    const chat = await bot.getChat(text);
                    let link = chat.username ? `https://t.me/${chat.username}` : null;
                    if (!link) {
                        try {
                            const inv = await bot.createChatInviteLink(text);
                            link = inv.invite_link;
                        } catch (e2) { console.log('Invite xato:', e2.message); }
                    }
                    if (!link) {
                        adminState.set(chatId, { step: 'add_ch_link', chId: text });
                        return bot.sendMessage(chatId, `Link yuboring (qo'lda):`, cancelKeyboard);
                    }
                    await pgQuery('INSERT INTO sponsor_channels (channel_id, link, name) VALUES ($1,$2,$3)', [text, link, chat.title]);
                    adminState.delete(chatId);
                    return bot.sendMessage(chatId, `вњ… Qo'shildi: <b>${chat.title}</b>`, { parse_mode: 'HTML', ...adminKeyboard });
                } catch (err) {
                    return bot.sendMessage(chatId, 'вќЊ ID topilmadi. Bot kanalda admin emas yoki ID xato.', cancelKeyboard);
                }
            }
            if (state.step === 'add_ch_link') {
                adminState.set(chatId, { ...state, step: 'add_ch_name' });
                return bot.sendMessage(chatId, 'Nom:', cancelKeyboard);
            }
            if (state.step === 'add_ch_name') {
                await pgQuery('INSERT INTO sponsor_channels (channel_id, link, name) VALUES ($1,$2,$3)', [state.chId, state.chLink, text]);
                adminState.delete(chatId);
                return bot.sendMessage(chatId, 'вњ… Qo\'shildi!', adminKeyboard);
            }

            if (state.step === 'broadcast') {
                const ur = await pgQuery('SELECT chat_id FROM users');
                const users = ur.rows;
                bot.sendMessage(chatId, `рџљЂ ${users.length} ga yuborilmoqda...`);
                let ok = 0, fail = 0;
                for (const u of users) {
                    if (u.chat_id < 0) continue;
                    try { await bot.copyMessage(u.chat_id, chatId, msg.message_id); ok++; }
                    catch (e) { analytics.trackBlocked(u.chat_id, e); fail++; }
                    await new Promise(r => setTimeout(r, 50));
                }
                adminState.delete(chatId);
                return bot.sendMessage(chatId, `вњ… ${ok} | вќЊ ${fail}`, adminKeyboard);
            }
            return;
        }

        switch (text) {
            case '/start':
            case '/panel':
                analytics.trackEvent('start', chatId);
                return bot.sendMessage(chatId, 'рџ‘‹ Admin panel!', adminKeyboard);
            case 'рџЋ¬ Kino Yuklash':
                adminState.set(chatId, { step: 'await_type' });
                return bot.sendMessage(chatId, 'рџ“Ґ Nima yuklamoqchisiz?', { ...typeKeyboard });
            case "рџ—‘ Kino O'chirish":
                adminState.set(chatId, { step: 'await_del_code' });
                return bot.sendMessage(chatId, 'рџ—‘ Kod yozing:', { parse_mode: 'HTML', ...cancelKeyboard });
            case 'рџ“ў Reklama Tarqatish':
                adminState.set(chatId, { step: 'broadcast' });
                return bot.sendMessage(chatId, 'рџ“ў Xabar yuboring:', cancelKeyboard);
            case 'рџ“Љ Statistika':
                if (!dbReady()) return bot.sendMessage(chatId, 'вЏі Baza ulanmoqda...');
                return analytics.openStats(chatId);
            case 'рџ“ў Kanallar Sozlamasi':
    const r = await pgQuery('SELECT * FROM sponsor_channels');
    const channels = r.rows;
                let msgText = "Kanallar:\n\n";
                channels.forEach((ch, i) => msgText += `${i + 1}. <a href="${ch.link}">${ch.name}</a>\n`);
                return bot.sendMessage(chatId, msgText, {
                    parse_mode: 'HTML',
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: "вћ• Qo'shish", callback_data: 'add_ch' }],
                            [{ text: "вћ– O'chirish", callback_data: 'del_ch' }]
                        ]
                    }
                });
        }
    }

    // --- USER ---
    if (text === '/start') {
        analytics.trackEvent('start', chatId);
        return bot.sendMessage(chatId, 'рџ‘‹ Kino kodini yuboring:');
    }

    if (text) {
        const mr = await pgQuery('SELECT * FROM movies WHERE code = $1', [text]);
        const movie = mr.rows[0];
        if (!movie) {
            if (!text.startsWith('/') && text.length <= 60) {
                analytics.trackEvent('not_found', chatId, { movie_code: text, payload: text });
            }
            return bot.sendMessage(chatId, 'вќЊ Bunday kod yo\'q');
        }

        const missing = await getMissingChannels(chatId);
        if (missing.length > 0) {
            const old = pendingMovies.get(chatId);
            if (old && old.msgId) { try { await bot.deleteMessage(chatId, old.msgId); } catch (e) {} }
            const sent = await bot.sendMessage(chatId, 'A\'zo bo\'ling:', {
                reply_markup: buildSubKeyboard(missing)
            });
            pendingMovies.set(chatId, { code: movie.code, msgId: sent.message_id });
            return;
        }
        await sendMovie(chatId, movie.id);
    }
    })().catch(e => logThrottled('msghandler', 'Message handler xato: ' + (e && e.message)));
});

// --- CALLBACK HANDLER ---
bot.on('callback_query', (query) => {
    (async () => {
    const chatId = query.message.chat.id;
    const data = query.data;

    // Admin har qanday tugma bossa вЂ” kutilayotgan matn holati bekor, tugma o'z vazifasini bajaradi
    if (chatId === adminId) adminState.delete(chatId);

    // Statistika menyusi tugmalari
    if (data && data.startsWith('st_') && chatId === adminId) {
        await analytics.handleStatsCallback(data, chatId, query);
        return;
    }

    // вњ… Tekshirish вЂ” hammasini tekshiradi
    if (data === 'check_sub') {
        const missing = await getMissingChannels(chatId);
        if (missing.length === 0) {
            return finishSubscription(chatId, query.message.message_id, query.id);
        }
        const nums = missing.map((c, i) => i + 1).join(', ');
        bot.answerCallbackQuery(query.id, { text: `Qoldi: ${nums}`, show_alert: true }).catch(() => {});
        bot.editMessageReplyMarkup(buildSubKeyboard(missing), {
            chat_id: chatId,
            message_id: query.message.message_id
        }).catch(() => {});
        return;
    }

    // Admin: kontent turini tanlash (kino yuklash)
    if (data === 'ucancel' && chatId === adminId) {
        adminState.delete(chatId);
        return bot.sendMessage(chatId, 'вќЊ Bekor qilindi.', adminKeyboard);
    }
    if (data && data.startsWith('utype_') && chatId === adminId) {
        const type = data.replace('utype_', '');
        if (type === 'link') {
            adminState.set(chatId, { step: 'await_link_url', type: 'link', caption: null });
            return bot.sendMessage(chatId, 'рџ”— Sayt manzili (URL) yuboring:', cancelKeyboard);
        }
        adminState.set(chatId, { step: 'await_media', type, caption: null });
        const tlabel = type === 'photo' ? 'рџ–ј Rasm' : type === 'document' ? 'рџ“„ Hujjat' : 'рџЋ¬ Video';
        return bot.sendMessage(chatId, `рџ“Ґ ${tlabel} yuboring (ixtiyoriy sarlavha bilan):`, cancelKeyboard);
    }

    // Admin: kanal qo'shish
    if (data === 'add_ch' && chatId === adminId) {
        adminState.set(chatId, { step: 'add_ch_id' });
        return bot.sendMessage(chatId, 'рџ“ў Kanal ID yozing:', cancelKeyboard);
    }

    // Admin: kanal o'chirish
    if (data === 'del_ch' && chatId === adminId) {
        const cr = await pgQuery('SELECT * FROM sponsor_channels');
        const channels = cr.rows;
        const kb = channels.map(ch => [{ text: `рџ—‘ ${ch.name}`, callback_data: `delete_${ch.id}` }]);
        kb.push([{ text: 'рџ”™ Bekor', callback_data: 'cancel_del' }]);
        return bot.editMessageText('Tanlang:', {
            chat_id: chatId,
            message_id: query.message.message_id,
            reply_markup: { inline_keyboard: kb }
        });
    }

    if (data.startsWith('delete_') && chatId === adminId) {
        await pgQuery('DELETE FROM sponsor_channels WHERE id = $1', [parseInt(data.split('_')[1], 10)]);
        return bot.sendMessage(chatId, 'вњ… O\'chirildi.');
    }

    if (data === 'cancel_del' && chatId === adminId) {
        return bot.deleteMessage(chatId, query.message.message_id);
    }
    })().catch(e => logThrottled('callback', 'Callback xato: ' + (e && e.message)));
});

// ====================================================================
// TOPShIRIQ BOT вЂ” BIRGA ISHLAYDI ("Guruhda N ta a'zo qo'sh вЂ” yozishing o'chirilmaydi")
// ====================================================================
const tgToken = process.env.TOPSHIRIQ_TOKEN;

if (tgToken) {
    const topshiriqBot = new TelegramBot(tgToken, {
        polling: { params: { allowed_updates: ['message', 'callback_query', 'chat_member'] } },
        request: { agent: botTlsAgent }
    });
    topshiriqBot.on('polling_error', (e) => logThrottled('tgpolling', 'Topshiriq polling: ' + (e && e.message)));

    // --- YORDAMCHILAR ---
    const tgRetryAfter = (err) => {
        const s = (err && err.message) || '';
        const m = s.match(/retry after (\d+)/i);
        return m ? parseInt(m[1], 10) : 0;
    };
    const tgSleep = (ms) => new Promise(r => setTimeout(r, ms));

    const tgAdminCache = new Map();
    async function tgIsAdmin(chatId, userId) {
        const key = `${chatId}:${userId}`;
        const c = tgAdminCache.get(key);
        if (c && c.expires > Date.now()) return c.isAdmin;
        const check = async () => {
            const member = await topshiriqBot.getChatMember(chatId, userId);
            const ok = member.status === 'creator' || member.status === 'administrator';
            tgAdminCache.set(key, { isAdmin: ok, expires: Date.now() + 5 * 60 * 1000 });
            return ok;
        };
        try {
            return await check();
        } catch (err) {
            const rt = tgRetryAfter(err);
            if (rt) { await tgSleep(rt * 1000); try { return await check(); } catch (e2) { return false; } }
            return false;
        }
    }

    // --- 20s AVTO-O'CHIRISH XIZMATI ---
    const tgDeleteTimers = new Map();
    async function tgDoDelete(chatId, messageId) {
        try { await topshiriqBot.deleteMessage(chatId, messageId); } catch (e) {}
        try { await pgQuery('DELETE FROM tg_scheduled_deletions WHERE chat_id = $1 AND message_id = $2', [chatId, messageId]); } catch (e) {}
    }
    function tgScheduleDeletion(chatId, messageId, deleteAtMs) {
        const key = `${chatId}:${messageId}`;
        const delay = deleteAtMs - Date.now();
        if (delay <= 0) { tgDoDelete(chatId, messageId); return; }
        const timer = setTimeout(async () => {
            tgDeleteTimers.delete(key);
            await tgDoDelete(chatId, messageId);
        }, delay);
        tgDeleteTimers.set(key, timer);
    }
    async function tgRecoverDeletions() {
        if (!dbReady()) return;
        try {
            const now = new Date();
            const exp = await pgQuery('SELECT * FROM tg_scheduled_deletions WHERE delete_at <= $1', [now]);
            for (const en of exp.rows) tgDoDelete(en.chat_id, en.message_id);
            const pend = await pgQuery('SELECT * FROM tg_scheduled_deletions WHERE delete_at > $1', [now]);
            for (const en of pend.rows) tgScheduleDeletion(en.chat_id, en.message_id, new Date(en.delete_at).getTime());
            console.log('Topshiriq recovery:', exp.rows.length, 'muddati o\'tgan,', pend.rows.length, 'kutilayotgan');
        } catch (e) { logThrottled('tgrecovery', 'Topshiriq recovery xato: ' + (e && e.message)); }
    }
    setInterval(async () => {
        if (!dbReady()) return;
        try {
            const exp = await pgQuery('SELECT * FROM tg_scheduled_deletions WHERE delete_at <= $1', [new Date()]);
            for (const en of exp.rows) tgDoDelete(en.chat_id, en.message_id);
        } catch (e) {}
    }, 5000);

    // --- IDEMPOTENTLIK ---
    const tgProcessed = new Set();
    setInterval(() => { if (tgProcessed.size > 10000) tgProcessed.clear(); }, 60000);

    // --- `/admin` PANELI ---
    const TG_OPTIONS = [1, 2, 3, 5, 10];
    const tgAdminSessions = new Map();
    function tgBuildKeyboard(requiredAdds, requireAdds) {
        const rows = [];
        rows.push([{ text: "вћ• A'zo qo'shish", callback_data: 'admin_add_member' }]);
        let row = [];
        for (let i = 0; i < TG_OPTIONS.length; i++) {
            const n = TG_OPTIONS[i];
            row.push({ text: n === requiredAdds ? `вњ… ${n}` : `${n}`, callback_data: `admin_set_${n}` });
            if (i % 2 === 1) { rows.push(row); row = []; }
        }
        if (row.length) rows.push(row);
        rows.push([{ text: requireAdds ? "вЏё Majburiy qo'shishni o'chirish" : "в–¶пёЏ Majburiy qo'shishni yoqish", callback_data: 'admin_toggle_req' }]);
        return { inline_keyboard: rows };
    }
    function tgPanelText(n, requireAdds) {
        const state = requireAdds ? 'рџџў YOQILGAN' : 'рџ”ґ O\'CHIRILGAN';
        return `рџ”§ <b>Admin Panel</b>\n\nрџ“Њ Hozirgi kerakli son: <b>${n}</b> ta a'zo\nрџЋЇ Majburiy talab: <b>${state}</b>\n\nрџ‘‰ Pastdagi tugmalardan tanlang:`;
    }
    const TG_MEMBER_GUIDE = `рџ“– <b>A'zo qo'shish yo'riqnomasi</b>\n\n1пёЏвѓЈ Guruhni oching\n2пёЏвѓЈ Yuqoridagi <b>в–ѕ sarlavha</b> yoki guruh nomi yonidagi belgini bosing\n3пёЏвѓЈ <b>Add Members</b> yoki <b>вћ•</b> tugmasini tanlang\n4пёЏвѓЈ Kontaktlaringizni belgilab <b>qo'shish</b> tugmasini bosing\n\nBajarilgach hisobingiz avtomatik yangilanadi. рџЋ‰\n\nвљ пёЏ <i>Siz qo'shgan a'zo guruhdan chiqib ketsa, sizning hisobingizdan ayriladi.</i>`;
    const TG_ADMIN_GUIDE = `рџ“– <b>A'zo qo'shish yo'riqnomasi</b>\n\n1пёЏвѓЈ Guruhni oching\n2пёЏвѓЈ Yuqoridan (sarlavha yonidagi) <b>вћ•</b> yoki <b>рџ—Ј A'zolar</b> tugmasini bosing\n3пёЏвѓЈ <b>Add Members</b> ni tanlang\n4пёЏвѓЈ Kontaktlarni belgilab qo'shing\n\nBajarilgach, a'zolaringiz soni avtomatik hisoblanadi. рџЋ‰`;

    async function tgUpsertGroup(chatId, title) {
        await pgQuery(
            'INSERT INTO tg_groups (telegram_group_id, title, is_active, required_adds) VALUES ($1,$2,TRUE,3) ON CONFLICT (telegram_group_id) DO UPDATE SET title = $2',
            [chatId, title || 'Unknown']
        );
        const r = await pgQuery('SELECT * FROM tg_groups WHERE telegram_group_id = $1', [chatId]);
        return r.rows[0];
    }
    async function tgEnsureUser(telegramUserId, groupId, requiredAdds) {
        await pgQuery(
            'INSERT INTO tg_users (telegram_user_id, group_id, current_adds, required_adds) VALUES ($1,$2,0,$3) ON CONFLICT (telegram_user_id, group_id) DO NOTHING',
            [telegramUserId, groupId, requiredAdds]
        );
    }
    async function tgSendReadyMessage(chatId, userId) {
        try {
            const member = await topshiriqBot.getChatMember(chatId, userId);
            const name = (member.user && member.user.first_name) || '';
            const sent = await topshiriqBot.sendMessage(
                chatId,
                `рџЋ‰ Xayrli kun, ${name}!\n\nвњ… Siz kerakli a'zolarni qo'shdiz!\nвњЌпёЏ Endi guruhda <b>bemalol yozishingiz</b> mumkin.\n\nрџ‘Џ Tabriklaymiz, endi kun tartibi siz tomonda! рџљЂ`,
                { parse_mode: 'HTML' }
            );
            const deleteAt = Date.now() + 20000;
            try { await pgQuery('INSERT INTO tg_scheduled_deletions (chat_id, message_id, delete_at) VALUES ($1,$2,$3)', [chatId, sent.message_id, new Date(deleteAt)]); } catch (e) {}
            tgScheduleDeletion(chatId, sent.message_id, deleteAt);
        } catch (e) {
            const rt = tgRetryAfter(e);
            if (rt) { await tgSleep(rt * 1000); tgSendReadyMessage(chatId, userId); return; }
            logThrottled('tggreet', 'Topshiriq tabrik xato: ' + (e && e.message));
        }
    }

    // --- XABAR (guruh) ---
    const tgNotifMap = new Map();
    async function tgHandleMessage(msg) {
        try {
            if (!msg || !msg.chat) return;
            const ct = msg.chat.type;
            if (ct !== 'supergroup' && ct !== 'group') return;
            const userId = msg.from && msg.from.id;
            if (!userId) return;
            if (!dbReady()) return;

            const chatId = msg.chat.id;
            const group = await tgUpsertGroup(chatId, msg.chat.title);
            if (!group.require_adds) return;

            await tgEnsureUser(userId, chatId, group.required_adds);
            const ur = await pgQuery('SELECT * FROM tg_users WHERE telegram_user_id = $1 AND group_id = $2', [userId, chatId]);
            const user = ur.rows[0];
            const currentAdds = Number(user.current_adds) || 0;
            const requiredAdds = Number(user.required_adds) || 0;

            if (await tgIsAdmin(chatId, userId)) {
                tgNotifMap.delete(`${chatId}:${userId}`);
                return;
            }

            if (currentAdds >= requiredAdds) {
                tgNotifMap.delete(`${chatId}:${userId}`);
                return;
            }

            try { await topshiriqBot.deleteMessage(chatId, msg.message_id); } catch (e) {}

            const notifKey = `${chatId}:${userId}`;
            const remaining = Math.max(0, requiredAdds - currentAdds);
            const first = (msg.from && msg.from.first_name) || '';
            const text = currentAdds === 0
                ? `рџ‘‹ Salom, ${first}!\n\nрџ” Afsuski, hozircha guruhda yozishimizga ruxsat yo'q.\n\nрџ“‹ <b>Shart:</b> Guruhda yozish uchun <b>${requiredAdds} ta a'zo</b> qo'shishingiz kerak.\n\nрџ“Љ Sizning holatingiz: <b>0 / ${requiredAdds}</b> рџ™Ѓ\n\nвњЁ Pastdagi tugmani bosib, qanday qo'shish kerakligini ko'ring. Omad! рџЌЂ`
                : `рџ‘‹ Salom, ${first}!\n\nрџ” Afsuski, hali ham guruhda yozishga ruxsat yo'q.\n\nрџ“‹ <b>Shart:</b> Guruhda yozish uchun <b>${requiredAdds} ta a'zo</b> qo'shishingiz kerak.\n\nрџ“Љ Sizning holatingiz: <b>${currentAdds} / ${requiredAdds}</b> рџ‘Ќ\n\nвћЎпёЏ Yana <b>${remaining} ta a'zo</b> qo'shsangiz, yozishingiz mumkin bo'ladi! рџЋЇ\n\nвњЁ Pastdagi tugmani bosib, qanday qo'shish kerakligini ko'ring. Sizga omad! рџЌЂ`;
            const keyboard = { inline_keyboard: [[{ text: "вћ• A'zo qo'shish", callback_data: 'member_add_guide' }]] };

            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    const existingMsgId = tgNotifMap.get(notifKey);
                    if (existingMsgId) {
                        try {
                            await topshiriqBot.editMessageText(text, {
                                chat_id: chatId, message_id: existingMsgId, parse_mode: 'HTML', reply_markup: keyboard
                            });
                            tgScheduleDeletion(chatId, existingMsgId, Date.now() + 20000);
                            return;
                        } catch (e) { tgNotifMap.delete(notifKey); }
                    }
                    const sent = await topshiriqBot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: keyboard });
                    tgNotifMap.set(notifKey, sent.message_id);
                    const deleteAt = Date.now() + 20000;
                    try { await pgQuery('INSERT INTO tg_scheduled_deletions (chat_id, message_id, delete_at) VALUES ($1,$2,$3)', [chatId, sent.message_id, new Date(deleteAt)]); } catch (e) {}
                    tgScheduleDeletion(chatId, sent.message_id, deleteAt);
                    return;
                } catch (err) {
                    const rt = tgRetryAfter(err);
                    if (rt) { await tgSleep(rt * 1000); } else { return; }
                }
            }
        } catch (e) { logThrottled('tgmsg', 'Topshiriq msg xato: ' + (e && e.message)); }
    }

    async function tgHandleAdmin(msg) {
        try {
            if (!msg || !msg.chat) return;
            const ct = msg.chat.type;
            if (ct !== 'supergroup' && ct !== 'group') return;
            const userId = msg.from && msg.from.id;
            if (!userId) return;

            let member;
            try { member = await topshiriqBot.getChatMember(msg.chat.id, userId); } catch (e) { return; }
            if (member.status !== 'creator' && member.status !== 'administrator') {
                try { await topshiriqBot.sendMessage(msg.chat.id, 'рџљ« Faqat guruh adminlari bu buyruqdan foydalana oladi.'); } catch (e) {}
                return;
            }

            const group = await tgUpsertGroup(msg.chat.id, msg.chat.title);
            tgAdminSessions.set(userId, { chatId: msg.chat.id });
            try {
                await topshiriqBot.sendMessage(msg.chat.id, tgPanelText(group.required_adds, group.require_adds), {
                    parse_mode: 'HTML', reply_markup: tgBuildKeyboard(group.required_adds, group.require_adds)
                });
            } catch (e) {}
        } catch (e) { logThrottled('tgadmin', 'Topshiriq /admin xato: ' + (e && e.message)); }
    }

    topshiriqBot.on('message', (msg) => {
        (async () => {
            if (!msg || !msg.chat) return;
            if (msg.chat.type !== 'supergroup' && msg.chat.type !== 'group') return;
            if (msg.from && msg.from.is_bot) return;
            const text = msg.text;
            if (text && text.startsWith('/admin')) await tgHandleAdmin(msg);
            else await tgHandleMessage(msg);
        })().catch(e => logThrottled('tgmsghandler', 'Topshiriq message handler xato: ' + (e && e.message)));
    });

    // --- CHAT_MEMBER (a'zo qo'shildi / chiqdi) ---
    topshiriqBot.on('chat_member', (update) => {
        (async () => {
            try {
                const chat = update && update.chat;
                const newMember = update && update.new_chat_member;
                const newStatus = newMember && newMember.status;
                const oldStatus = update && update.old_chat_member && update.old_chat_member.status;
                const newMemberId = newMember && newMember.user && newMember.user.id;
                const fromId = update && update.from && update.from.id;
                if (!chat || !newMemberId) return;
                if (!dbReady()) return;

                const chatId = chat.id;
                const group = await tgUpsertGroup(chatId, chat.title);
                if (!group.require_adds) return;

                if (newStatus === 'member' && (oldStatus === 'left' || oldStatus === 'kicked')) {
                    await tgEnsureUser(newMemberId, chatId, group.required_adds);
                    if (fromId && fromId !== newMemberId) {
                        await tgEnsureUser(fromId, chatId, group.required_adds);
                        // Faqat ACTIVE yozuv hisobga olinadi: avval qo'shilib, keyin chiqib ketgan
                        // a'zoni qayta qo'shsa, u yana hisoblanadi.
                        const ex = await pgQuery("SELECT id FROM tg_added_members WHERE added_user_id = $1 AND group_id = $2 AND adder_id = $3 AND status = 'ACTIVE'", [newMemberId, chatId, fromId]);
                        if (!ex.rows[0]) {
                            const re = await pgQuery("UPDATE tg_added_members SET status = 'ACTIVE' WHERE added_user_id = $1 AND group_id = $2 AND adder_id = $3 AND status = 'LEFT'", [newMemberId, chatId, fromId]);
                            if (!re.rowCount) {
                                await pgQuery('INSERT INTO tg_added_members (adder_id, added_user_id, group_id, status) VALUES ($1,$2,$3,$4)', [fromId, newMemberId, chatId, 'ACTIVE']);
                            }
                            const upd = await pgQuery('UPDATE tg_users SET current_adds = current_adds + 1 WHERE telegram_user_id = $1 AND group_id = $2 RETURNING *', [fromId, chatId]);
                            const updatedAdder = upd.rows[0];
                            if (updatedAdder && Number(updatedAdder.current_adds) >= Number(updatedAdder.required_adds)) {
                                await tgSendReadyMessage(chatId, fromId);
                            }
                        }
                    }
                }

                if (newStatus === 'left' || newStatus === 'kicked') {
                    const added = await pgQuery('SELECT * FROM tg_added_members WHERE added_user_id = $1 AND group_id = $2 AND status = $3', [newMemberId, chatId, 'ACTIVE']);
                    for (const a of added.rows) {
                        await pgQuery('UPDATE tg_added_members SET status = $1 WHERE id = $2', ['LEFT', a.id]);
                        await pgQuery('UPDATE tg_users SET current_adds = GREATEST(current_adds - 1, 0) WHERE telegram_user_id = $1 AND group_id = $2', [a.adder_id, chatId]);
                    }
                }
            } catch (e) { logThrottled('tgmember', 'Topshiriq chat_member xato: ' + (e && e.message)); }
        })();
    });

    // --- CALLBACK (panel + yo'riqnoma) ---
    topshiriqBot.on('callback_query', (q) => {
        (async () => {
            try {
                const data = q && q.data;
                const chatId = q && q.message && q.message.chat.id;
                const userId = q && q.from && q.from.id;
                if (!chatId || !userId) return;

                if (data === 'member_add_guide') {
                    try { await topshiriqBot.answerCallbackQuery(q.id, { text: "рџ‘Њ Yo'riqnoma" }); } catch (e) {}
                    const sent = await topshiriqBot.sendMessage(chatId, TG_MEMBER_GUIDE, { parse_mode: 'HTML' });
                    const deleteAt = Date.now() + 20000;
                    try { await pgQuery('INSERT INTO tg_scheduled_deletions (chat_id, message_id, delete_at) VALUES ($1,$2,$3)', [chatId, sent.message_id, new Date(deleteAt)]); } catch (e) {}
                    tgScheduleDeletion(chatId, sent.message_id, deleteAt);
                    return;
                }

                if (data && data.startsWith('admin_')) {
                    const session = tgAdminSessions.get(userId);
                    if (!session || session.chatId !== chatId) {
                        try { await topshiriqBot.answerCallbackQuery(q.id, { text: "рџљ« Bu panel boshqa guruh uchun. Yangi /admin bosing." }); } catch (e) {}
                        return;
                    }
                    if (data === 'admin_add_member') {
                        try { await topshiriqBot.answerCallbackQuery(q.id, { text: "рџ‘Њ Qo'llanma yuborildi" }); } catch (e) {}
                        const sent = await topshiriqBot.sendMessage(chatId, TG_ADMIN_GUIDE, { parse_mode: 'HTML' });
                        const deleteAt = Date.now() + 20000;
                        try { await pgQuery('INSERT INTO tg_scheduled_deletions (chat_id, message_id, delete_at) VALUES ($1,$2,$3)', [chatId, sent.message_id, new Date(deleteAt)]); } catch (e) {}
                        tgScheduleDeletion(chatId, sent.message_id, deleteAt);
                        tgAdminSessions.delete(userId);
                        return;
                    }
                    if (data === 'admin_toggle_req') {
                        await pgQuery('UPDATE tg_groups SET require_adds = NOT require_adds WHERE telegram_group_id = $1', [chatId]);
                        const gr = await pgQuery('SELECT * FROM tg_groups WHERE telegram_group_id = $1', [chatId]);
                        const grp = gr.rows[0];
                        try {
                            await topshiriqBot.editMessageText(tgPanelText(grp.required_adds, grp.require_adds), {
                                chat_id: chatId, message_id: q.message.message_id, parse_mode: 'HTML', reply_markup: tgBuildKeyboard(grp.required_adds, grp.require_adds)
                            });
                        } catch (e) {}
                        try { await topshiriqBot.answerCallbackQuery(q.id, { text: grp.require_adds ? "вњ… Majburiy talab YOQILDI" : "вњ… Majburiy talab O'CHIRILDI" }); } catch (e) {}
                        tgAdminSessions.delete(userId);
                        return;
                    }
                    const m = data.match(/^admin_set_(\d+)$/);
                    if (m) {
                        const n = parseInt(m[1], 10);
                        if (TG_OPTIONS.includes(n)) {
                            await pgQuery('UPDATE tg_groups SET required_adds = $1 WHERE telegram_group_id = $2', [n, chatId]);
                            await pgQuery('UPDATE tg_users SET required_adds = $1 WHERE group_id = $2', [n, chatId]);
                            const g2 = await pgQuery('SELECT * FROM tg_groups WHERE telegram_group_id = $1', [chatId]);
                            const grp = g2.rows[0];
                            try {
                                await topshiriqBot.editMessageText(tgPanelText(n, grp.require_adds), {
                                    chat_id: chatId, message_id: q.message.message_id, parse_mode: 'HTML', reply_markup: tgBuildKeyboard(n, grp.require_adds)
                                });
                            } catch (e) {}
                            try { await topshiriqBot.answerCallbackQuery(q.id, { text: `вњ… Kerakli son: ${n} ta qilindi.` }); } catch (e) {}
                            tgAdminSessions.delete(userId);
                        }
                    }
                }
            } catch (e) { logThrottled('tgcallback', 'Topshiriq callback xato: ' + (e && e.message)); }
        })();
    });

    // --- ISHGA TUSHIRISH ---
    (async () => {
        try {
            const me = await topshiriqBot.getMe();
            console.log('TOPSHIRIQ bot ishga tushdi: @' + me.username);
        } catch (e) { logThrottled('tggetme', 'Topshiriq bot getMe xato: ' + (e && e.message)); }
        setTimeout(tgRecoverDeletions, 3000);
    })();
} else {
    console.log('TOPSHIRIQ_TOKEN yo\'q вЂ” topshiriq bot o\'chirilgan (kinobot ishlayapti).');
}