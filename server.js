const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { Telegraf, Markup } = require('telegraf');

// ================== এনভায়রনমেন্ট ভেরিয়েবল (Render → Environment ট্যাবে বসাবে) ==================
const BOT_TOKEN = process.env.BOT_TOKEN;
const REQUIRED_CHANNEL = '@taskpaybdofficial99';
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || '');
const MONGODB_URI = process.env.MONGODB_URI;
const WEBAPP_URL = process.env.WEBAPP_URL || '';                 // যেমন https://your-app.onrender.com
const BOT_USERNAME = process.env.BOT_USERNAME || '';              // @ ছাড়া, রেফার লিংক বানাতে লাগবে
const CLIENT_USERNAME = process.env.CLIENT_USERNAME || 'emone0011'; // Help & Support বাটনের জন্য (@ ছাড়া)
const ACTIVATION_FEE = Number(process.env.ACTIVATION_FEE || 10);
const INVITE_REWARD = Number(process.env.INVITE_REWARD || 70);      // প্রতি এক্টিভ ইনভাইটে
const WELCOME_BONUS = Number(process.env.WELCOME_BONUS || 10);      // নতুন ইউজার অ্যাক্টিভ হলে ওয়েলকাম বোনাস
const MIN_WITHDRAW = 25; // সর্বনিম্ন উত্তোলন ২৫ টাকা (সার্ভার-সাইডে বাধ্যতামূলক)
const AD_REWARD = Number(process.env.AD_REWARD || 0.10);            // প্রতি বিজ্ঞাপনে
const AD_DAILY_LIMIT = Number(process.env.AD_DAILY_LIMIT || 100);   // দিনে সর্বোচ্চ বিজ্ঞাপন
const AD_HOURLY_LIMIT = 10; // প্রতি এক ঘণ্টায় সর্বোচ্চ বিজ্ঞাপন
const AD_WATCH_SEC = 14; // Monetag বিজ্ঞাপনের ন্যূনতম দেখার সময় (সেকেন্ড)
const PAY_NUMBER = process.env.PAY_NUMBER || '01602725947';
const ADMIN_IDS = (process.env.ADMIN_IDS || '')                  // ঐচ্ছিক: "111,222"
    .split(',').map(s => s.trim()).filter(Boolean);
const PORT = process.env.PORT || 3000;

if (!BOT_TOKEN || !ADMIN_CHAT_ID || !MONGODB_URI) {
    console.error('BOT_TOKEN, ADMIN_CHAT_ID এবং MONGODB_URI সেট করা আবশ্যক।');
    process.exit(1);
}

// ================== ডাটাবেস মডেল ==================
const User = mongoose.model('User', new mongoose.Schema({
    tgId: { type: String, unique: true, index: true },
    name: String,
    username: String,
    photoUrl: String,
    status: { type: String, enum: ['pending', 'active', 'blocked'], default: 'pending' },

    balance: { type: Number, default: 0 },
    totalEarned: { type: Number, default: 0 },
    totalWithdrawn: { type: Number, default: 0 },

    referredBy: { type: String, default: null },
    totalReferrals: { type: Number, default: 0 },

    adsToday: { type: Number, default: 0 },   // আজ কতগুলো বিজ্ঞাপন দেখেছে
    adsDate: { type: String, default: '' },   // কোন তারিখের (বাংলাদেশ সময়) adsToday
    adsThisHour: { type: Number, default: 0 }, // চলতি এক ঘণ্টায় দেখা বিজ্ঞাপন
    hourlyResetAt: { type: Date, default: null }, // পরবর্তী hourly reset-এর সময়
    lastAdAt: { type: Date, default: null },
    adStartedAt: { type: Date, default: null }, // বিজ্ঞাপন দেখা শুরুর সময় (সার্ভারে রেকর্ড)
    justActivated: { type: Boolean, default: false },   // এক্টিভেশনের পর একবার "অভিনন্দন" দেখানোর ফ্ল্যাগ

    joinedAt: { type: Date, default: Date.now }
}, { timestamps: true }));

const Request = mongoose.model('Request', new mongoose.Schema({
    type: { type: String, enum: ['activation', 'withdraw', 'task'], required: true },
    tgId: { type: String, index: true },
    name: String,
    username: String,

    trx: String,             // activation
    method: String,          // activation/withdraw: bKash/Nagad
    number: String,          // withdraw: পেমেন্ট নম্বর
    amount: Number,          // withdraw
    proof: String,           // task: স্ক্রিনশট লিংক/প্রমাণ টেক্সট
    adminMessageId: Number,  // অ্যাডমিন গ্রুপে পাঠানো রিকোয়েস্ট মেসেজ
    paymentPhoto: String,   // অ্যাডমিন নির্বাচিত পেমেন্ট প্রমাণের Telegram file_id

    status: { type: String, enum: ['pending', 'approved', 'rejected', 'blocked'], default: 'pending' }
}, { timestamps: true }));

// ================== হেল্পার ==================
const esc = s => String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

const dhakaDay = () => new Date(Date.now() + 6 * 3600 * 1000).toISOString().slice(0, 10); // বাংলাদেশ সময়ের তারিখ
// বাংলাদেশ সময় অনুযায়ী পরবর্তী পূর্ণ ঘণ্টা (যেমন ৩:২৫ → ৪:০০, ৪:০০ → ৫:০০)।
const nextDhakaHour = (timestamp = Date.now()) => new Date(Math.floor((timestamp + 6 * 3600 * 1000) / 3600000) * 3600000 + 3600000 - 6 * 3600 * 1000);

// Telegram Mini App-এর initData যাচাই (নকল আইডি ঠেকায়)
function verifyInitData(initData) {
    if (!initData) return null;
    const p = new URLSearchParams(initData);
    const hash = p.get('hash');
    if (!hash) return null;
    p.delete('hash');
    const str = [...p.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `${k}=${v}`)
        .join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(str).digest('hex');
    const a = Buffer.from(calc), b = Buffer.from(hash);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 86400) return null; // ২৪ ঘণ্টার পুরোনো হলে বাতিল
    let user = null;
    try { user = JSON.parse(p.get('user')); } catch { return null; }
    if (!user || !user.id) return null;
    return { user, startParam: p.get('start_param') || null };
}

// চ্যানেল মেম্বারশিপ সবসময় সার্ভার থেকে Telegram Bot API দিয়ে যাচাই হবে।
async function isChannelMember(userId) {
    const member = await bot.telegram.getChatMember(REQUIRED_CHANNEL, Number(userId));
    return ['creator', 'administrator', 'member'].includes(member.status) ||
        (member.status === 'restricted' && member.is_member === true);
}

function telegramFullName(user) {
    return [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || 'User';
}

function boldLatinText(value) {
    return String(value || 'User').toUpperCase().replace(/[A-Z0-9]/g, ch => {
        const code = ch.charCodeAt(0);
        return String.fromCodePoint(code <= 57 ? 0x1D7CE + (code - 48) : 0x1D400 + (code - 65));
    });
}

async function notify(id, text, extra = {}) {
    try {
        // /start welcome message-এর মতো সব user notice-এর নিচে Open App button,
        // তবে বহিষ্কারের notice-এ ইচ্ছাকৃতভাবে কোনো button থাকবে না।
        const isExpulsionNotice = String(text).includes('🚫 আপনার অনৈতিক কাজের জন্য আপনাকে বহিষ্কার করা হয়েছে।');
        const appKeyboard = WEBAPP_URL && !isExpulsionNotice
            ? Markup.inlineKeyboard([Markup.button.webApp('🚀 Open App', WEBAPP_URL)])
            : {};
        await bot.telegram.sendMessage(id, text, { ...appKeyboard, ...extra });
        return true;
    } catch (e) {
        console.log(`ইউজার ${id}-কে মেসেজ যায়নি:`, e.message);
        return false;
    }
}

function userPublicState(u) {
    return {
        status: u.status,
        name: u.name,
        username: u.username,
        tgId: u.tgId,
        joinedAt: u.joinedAt,
        balance: Math.round(u.balance * 100) / 100,
        totalEarned: Math.round(u.totalEarned * 100) / 100,
        totalWithdrawn: u.totalWithdrawn,
        totalReferrals: u.totalReferrals,
        adsToday: u.adsDate === dhakaDay() ? u.adsToday : 0,
        adsThisHour: u.adsDate === dhakaDay() ? (u.hourlyResetAt && new Date(u.hourlyResetAt).getTime() > Date.now() ? u.adsThisHour : 0) : 0,
        hourlyResetAt: u.adsDate === dhakaDay() && u.hourlyResetAt && new Date(u.hourlyResetAt).getTime() > Date.now() ? u.hourlyResetAt : nextDhakaHour(),
        adHourlyLimit: AD_HOURLY_LIMIT,
        adReward: AD_REWARD,
        adDailyLimit: AD_DAILY_LIMIT,
        adWatchSec: AD_WATCH_SEC,
        justActivated: u.justActivated,
        activationFee: ACTIVATION_FEE,
        inviteReward: INVITE_REWARD,
        minWithdraw: MIN_WITHDRAW,
        payNumber: PAY_NUMBER,
        clientUsername: CLIENT_USERNAME,
        botUsername: BOT_USERNAME
    };
}

// ================== বট ==================
const bot = new Telegraf(BOT_TOKEN);

function isAdminGroup(ctx) { return String(ctx.chat.id) === ADMIN_CHAT_ID; }
function isAllowedAdmin(ctx) { return !ADMIN_IDS.length || ADMIN_IDS.includes(String(ctx.from.id)); }

bot.start(async ctx => {
    if (ctx.chat.type !== 'private') return;
    // ব্যবহারকারী referral লিংক দিয়ে ঢুকলে (t.me/BotUsername?start=রেফারারের_আইডি) সেভ রাখা,
    // যদি Mini App খোলার আগেই বট চ্যাটে এসে থাকে। Mini App নিজে খোলার সময় initData-র start_param থেকেও ধরা হয়।
    const refId = ctx.startPayload && /^\d{5,15}$/.test(ctx.startPayload) ? ctx.startPayload : null;
    if (refId && refId !== String(ctx.from.id)) {
        try {
            const invitedId = String(ctx.from.id);
            let invitedUser = await User.findOne({ tgId: invitedId });
            if (!invitedUser) {
                try {
                    invitedUser = await User.create({
                        tgId: invitedId,
                        referredBy: refId,
                        name: telegramFullName(ctx.from),
                        username: ctx.from.username || ''
                    });
                } catch (createError) {
                    // A simultaneous Mini App registration may have created the user.
                    if (createError.code !== 11000) throw createError;
                    invitedUser = await User.findOne({ tgId: invitedId });
                }
            }
            if (invitedUser && !invitedUser.referredBy && invitedUser.status !== 'active') {
                invitedUser.referredBy = refId;
                await invitedUser.save();
            }
        } catch (e) { console.log('start referral সেভ এরর:', e.message); }
    }
    if (!WEBAPP_URL) return ctx.reply('🎉 𝐓𝐚𝐬𝐤𝐏𝐚𝐲 𝐁𝐃- তে আপনাকে স্বাগতম!\n\n🏠 ঘরে বসেই মাইক্রো-জব করে আয় করুন।\n💳 বিকাশ অথবা নগদে দ্রুত পেমেন্ট নিন।\nঅ্যাপ খুলতে এখনই নিচের বাটনে চাপুন 👇');
    return ctx.reply('🎉 𝐓𝐚𝐬𝐤𝐏𝐚𝐲 𝐁𝐃- তে আপনাকে স্বাগতম!\n\n🏠 ঘরে বসেই মাইক্রো-জব করে আয় করুন।\n💳 বিকাশ অথবা নগদে দ্রুত পেমেন্ট নিন।\nঅ্যাপ খুলতে এখনই নিচের বাটনে চাপুন 👇',
        Markup.inlineKeyboard([Markup.button.webApp('🚀 Open App', WEBAPP_URL)]));
});

// ---------- অ্যাডমিন গ্রুপে Approved/Reject/Block বাটন ----------
bot.on('callback_query', async ctx => {
    if (!isAdminGroup(ctx) || !isAllowedAdmin(ctx)) return ctx.answerCbQuery();

    const data = ctx.callbackQuery.data || '';
    const m = data.match(/^req:(approve|reject|block|photo):([a-f0-9]{24})$/);
    if (!m) return ctx.answerCbQuery();
    const [, action, reqId] = m;

    if (action === 'photo') {
        const request = await Request.findOne({ _id: reqId, type: 'withdraw', status: 'pending' });
        if (!request) return ctx.answerCbQuery('এই রিকোয়েস্টটি আর Pending নেই।');
        await ctx.answerCbQuery('ছবি পাঠানোর নির্দেশনা পাঠানো হয়েছে।');
        return ctx.reply('📷 পেমেন্টের ছবি যুক্ত করতে নিচের রিকোয়েস্ট মেসেজটির উপর Reply করে Gallery থেকে ছবিটি পাঠাও।');
    }

    // একই রিকোয়েস্ট দুইবার প্রসেস ঠেকাতে atomic ভাবে pending থেকে স্ট্যাটাস বদলানো
    const newStatus = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'blocked';
    const request = await Request.findOneAndUpdate({ _id: reqId, status: 'pending' }, { status: newStatus }, { new: true });
    if (!request) return ctx.answerCbQuery('এটা আগেই প্রসেস হয়ে গেছে বা খুঁজে পাওয়া যায়নি।');

    const user = await User.findOne({ tgId: request.tgId });
    if (!user) return ctx.answerCbQuery('ইউজার খুঁজে পাওয়া যায়নি।');

    let resultLine = '';

    if (action === 'block') {
        user.status = 'blocked';
        await user.save();
        request.status = 'blocked';
        await request.save();
        await notify(user.tgId, '🚫 আপনার অনৈতিক কাজের জন্য আপনাকে বহিষ্কার করা হয়েছে।');
        resultLine = `🚫 Blocked — User ID: ${request.tgId}`;
    } else if (action === 'reject') {
        request.status = 'rejected';
        await request.save();
        if (request.type === 'activation') {
            await notify(user.tgId, '❌ আপনার ভেরিফিকেশন রিকোয়েস্ট রিজেক্ট করা হয়েছে। সঠিক তথ্য দিয়ে আবার চেষ্টা করুন।');
        } else if (request.type === 'withdraw') {
            await User.updateOne({ tgId: user.tgId }, { $inc: { balance: request.amount } }); // রিজার্ভ করা ব্যালেন্স ফেরত
            await notify(user.tgId, `❌ আপনার ৳${request.amount} উত্তোলনের রিকোয়েস্ট রিজেক্ট করা হয়েছে এবং ব্যালেন্স ফেরত দেওয়া হয়েছে।`);
        }
        resultLine = `🔴 Rejected — User ID: ${request.tgId}`;
    } else if (action === 'approve') {
        request.status = 'approved';
        await request.save();

        if (request.type === 'activation') {
            user.status = 'active';
            user.justActivated = true;
            await user.save();
            // ওয়েলকাম বোনাস: অ্যাক্টিভ হওয়ার সাথে সাথে নতুন ইউজারের ব্যালেন্সে যোগ
            await User.updateOne({ tgId: user.tgId }, { $inc: { balance: WELCOME_BONUS, totalEarned: WELCOME_BONUS } });
            const successText =
                `🎉 <b>Verification Successful !</b>\n\n` +
                `👤 <b>Name:</b> ${esc(request.name || user.name || 'User')}\n` +
                `🆔 <b>User ID:</b> <code>${esc(request.tgId)}</code>\n` +
                `💳 <b>Method:</b> ${esc(request.method || '')}\n` +
                `🔢 <b>TrxID:</b> <code>${esc(request.trx || '')}</code>\n` +
                `💵 <b>Paid:</b> ৳${Number(request.amount || ACTIVATION_FEE)}\n\n` +
                `✅ আপনার অ্যাকাউন্টটি সফলভাবে ভেরিফাইড হয়েছে।`;
            await notify(user.tgId, successText, { parse_mode: 'HTML' });

            // যে ইনভাইট করেছিল তার ব্যালেন্সে সরাসরি টাকা যোগ (কোনো টাস্ক নেই)
            if (user.referredBy && user.referredBy !== user.tgId) {
                const inviter = await User.findOneAndUpdate(
                    { tgId: user.referredBy, status: { $ne: 'blocked' } },
                    { $inc: { totalReferrals: 1, balance: INVITE_REWARD, totalEarned: INVITE_REWARD } }
                );
                if (inviter) {
                    await notify(inviter.tgId, `🎉 অভিনন্দন!\n🎁 আপনার ইনভাইট করা User: ${boldLatinText(user.name || 'User')} সক্রিয় হয়েছে। আপনি <b>${Number(INVITE_REWARD).toFixed(2)} টাকা</b> বোনাস পেয়েছেন!`, { parse_mode: 'HTML' });
                }
            }
        } else if (request.type === 'withdraw') {
            const receivedAmount = Math.max(0, Number(request.amount || 0) - 5);
            // Total Withdraw is recalculated from all approved withdrawal requests,
            // matching the full amounts displayed in Withdrawal History (without subtracting the ৳5 charge).
            const approvedWithdrawals = await Request.aggregate([
                { $match: { tgId: user.tgId, type: 'withdraw', status: 'approved' } },
                { $group: { _id: null, total: { $sum: '$amount' } } }
            ]);
            await User.updateOne(
                { tgId: user.tgId },
                { $set: { totalWithdrawn: Number(approvedWithdrawals[0]?.total || 0) } }
            );
            const successText =
                `🎉 <b>Withdraw Successful !</b>\n\n` +
                `👤 <b>Name:</b> ${esc(request.name || user.name || 'User')}\n` +
                `🆔 <b>User ID:</b> <code>${esc(request.tgId)}</code>\n` +
                `💳 <b>Method:</b> ${esc(request.method || '')}\n` +
                `📱 <b>Number:</b> <code>${esc(request.number || '')}</code>\n` +
                `💵 <b>Request amount:</b> ৳${Number(request.amount || 0)}\n` +
                `🔴 <b>Send money charge:</b> -৳5\n` +
                `💵 <b>Received amount:</b> ৳${receivedAmount}\n\n` +
                `✅ আপনার পেমেন্ট সফলভাবে সম্পন্ন হয়েছে।`;
            if (request.paymentPhoto) {
                try {
                    const appKeyboard = WEBAPP_URL
                        ? Markup.inlineKeyboard([Markup.button.webApp('🚀 Open App', WEBAPP_URL)])
                        : {};
                    await bot.telegram.sendPhoto(user.tgId, request.paymentPhoto, { caption: successText, parse_mode: 'HTML', ...appKeyboard });
                }
                catch (photoError) { console.error('withdraw photo send failed:', photoError.message); await notify(user.tgId, successText, { parse_mode: 'HTML' }); }
            } else {
                await notify(user.tgId, successText, { parse_mode: 'HTML' });
            }
            // একই Withdraw Successful notice অ্যাডমিনকেও পাঠানো হবে।
            try {
                await bot.telegram.sendMessage(ADMIN_CHAT_ID, successText, { parse_mode: 'HTML' });
            } catch (adminNoticeError) {
                console.error('withdraw admin notice failed:', adminNoticeError.message);
            }
        }
        resultLine = `✅ Approved — User ID: ${request.tgId}`;
    }

    try {
        await ctx.editMessageText(ctx.callbackQuery.message.text + `\n\n${resultLine} (by ${ctx.from.first_name})`, { parse_mode: 'HTML' });
    } catch (e) { /* মেসেজ এডিট না হলেও সমস্যা নেই */ }
    await ctx.answerCbQuery('হয়ে গেছে ✅');
});

// ---------- /unblock <id> ----------
bot.on('text', async ctx => {
    if (!isAdminGroup(ctx) || !isAllowedAdmin(ctx)) return;
    const m = ctx.message.text.trim().match(/^\/unblock(?:@\w+)?\s+(\d{5,15})/i);
    if (!m) return;
    const id = m[1];
    const user = await User.findOneAndUpdate({ tgId: id }, { status: 'active' });
    if (!user) return ctx.reply(`User ID: ${id} খুঁজে পাওয়া যায়নি।`);
    await ctx.reply(`✅ User ID: ${id} আনব্লক করা হয়েছে।`);
    await notify(id, '✅ আপনার অ্যাকাউন্টটি আনব্লক করা হয়েছে! আপনাকে সুশৃঙ্খল ভাবে কাজ করার জন্য বিশেষ ভাবে বলা হলো।');
});

// অ্যাডমিন গ্রুপে নির্দিষ্ট Withdraw Request-এর Reply হিসেবে পাঠানো ছবি সংরক্ষণ
bot.on('photo', async ctx => {
    if (!isAdminGroup(ctx) || !isAllowedAdmin(ctx)) return;
    const replyId = ctx.message.reply_to_message && ctx.message.reply_to_message.message_id;
    if (!replyId) return;
    const request = await Request.findOne({ adminMessageId: replyId, type: 'withdraw', status: 'pending' });
    if (!request) return;
    const photos = ctx.message.photo || [];
    const largest = photos[photos.length - 1];
    if (!largest) return;
    request.paymentPhoto = largest.file_id;
    await request.save();
    await ctx.reply('✅ ছবিটি এই Withdraw Request-এর সঙ্গে যুক্ত হয়েছে। এখন Approved করলে ছবিসহ ইউজারকে পাঠানো হবে।');
});

bot.catch((err) => console.error('Bot error:', err));

async function sendToAdmin(request, extraLines) {
    const rows = [];
    if (request.type === 'withdraw') rows.push([Markup.button.callback('📷 Choose a photo', `req:photo:${request._id}`)]);
    rows.push([
        Markup.button.callback('🟢 Approved', `req:approve:${request._id}`),
        Markup.button.callback('🔴 Reject', `req:reject:${request._id}`),
        Markup.button.callback('🚫 Block', `req:block:${request._id}`)
    ]);
    const keyboard = Markup.inlineKeyboard(rows);
    const text =
        `📥 <b>${extraLines.title}</b>\n\n` +
        `👤 <b>Name:</b> ${esc(request.name)}\n` +
        `🆔 <b>User ID:</b> <code>${request.tgId}</code>\n` +
        (request.username ? `🔗 <b>Username:</b> @${esc(request.username)}\n` : '') +
        extraLines.body;
    try {
        const sent = await bot.telegram.sendMessage(ADMIN_CHAT_ID, text, { parse_mode: 'HTML', ...keyboard });
        request.adminMessageId = sent.message_id;
        await request.save();
    } catch (e) {
        // অ্যাডমিন গ্রুপে মেসেজ না গেলেও ইউজারের রিকোয়েস্ট সফল হিসেবেই থাকবে; শুধু লগে এরর দেখাবে
        console.error('sendToAdmin ব্যর্থ (ADMIN_CHAT_ID/বট গ্রুপ মেম্বারশিপ চেক করুন):', e.message);
    }
}

// ================== Express সার্ভার ==================
const app = express();
app.use(cors());
app.use(express.json({ limit: '10kb' }));
app.use(express.static('public'));

const lastAction = new Map(); // সহজ স্প্যাম-রোধ (প্রতি ইউজার প্রতি অ্যাকশনে সর্বনিম্ন ব্যবধান)
function tooFast(key, ms = 15000) {
    const now = Date.now();
    if (now - (lastAction.get(key) || 0) < ms) return true;
    lastAction.set(key, now);
    return false;
}

// ---------- অ্যাপ খোলার সময় প্রথম কল: রেজিস্টার/স্ট্যাটাস ----------
app.post('/api/init', async (req, res) => {
    const verified = verifyInitData(req.body.initData);
    if (!verified) return res.status(403).json({ ok: false, error: 'invalid_user' });
    const { user: tgUser, startParam } = verified;
    const id = String(tgUser.id);

    try {
        const channelJoined = await isChannelMember(id);
        let user = await User.findOne({ tgId: id });
        if (!user) {
            const refId = startParam && /^\d{5,15}$/.test(startParam) && startParam !== id ? startParam : null;
            user = await User.create({
                tgId: id,
                name: telegramFullName(tgUser),
                username: tgUser.username || '',
                photoUrl: tgUser.photo_url || '',
                referredBy: refId
            });
        } else {
            // If the bot created this account before the Mini App opened, attach
            // the Telegram Mini App start_param when no inviter was recorded yet.
            const incomingRef = startParam && /^\d{5,15}$/.test(startParam) && startParam !== id ? startParam : null;
            if (!user.referredBy && incomingRef) user.referredBy = incomingRef;
            user.name = telegramFullName(tgUser) || user.name;
            user.username = tgUser.username || user.username;
            if (tgUser.photo_url) user.photoUrl = tgUser.photo_url;
            await user.save();
        }

        const state = userPublicState(user);
        if (user.justActivated) { user.justActivated = false; await user.save(); } // একবার দেখানোর পর ফ্ল্যাগ সাফ

        const withdrawHistory = await Request.find({ tgId: id, type: 'withdraw' })
            .sort({ createdAt: -1 }).limit(20).lean();

        res.set('Cache-Control', 'no-store');
        res.json({ ok: true, ...state, channelJoined, requiredChannel: REQUIRED_CHANNEL, withdrawHistory });
    } catch (e) {
        console.error('init error:', e);
        res.status(500).json({ ok: false, error: 'server_error' });
    }
});

// ---------- অ্যাক্টিভেশন TrxID জমা ----------
app.post('/api/submit-activation', async (req, res) => {
    const verified = verifyInitData(req.body.initData);
    if (!verified) return res.status(403).json({ ok: false, error: 'invalid_user' });
    const id = String(verified.user.id);
    try { if (!(await isChannelMember(id))) return res.status(403).json({ ok: false, error: 'not_joined' }); }
    catch (e) { console.error('channel membership check failed:', e.message); return res.status(503).json({ ok: false, error: 'membership_check_unavailable' }); }
    const trx = String(req.body.trx || '').trim();
    const method = String(req.body.method || '').trim();
    if (!['bKash', 'Nagad'].includes(method)) return res.status(400).json({ ok: false, error: 'invalid_method' });
    if (!/^[A-Za-z0-9]{6,20}$/.test(trx)) return res.status(400).json({ ok: false, error: 'invalid_trx' });
    if (tooFast('act:' + id)) return res.status(429).json({ ok: false, error: 'too_fast' });

    try {
        const user = await User.findOne({ tgId: id });
        if (!user) return res.status(404).json({ ok: false, error: 'not_found' });
        if (user.status === 'active') return res.json({ ok: true, already: true });
        if (user.status === 'blocked') return res.status(403).json({ ok: false, error: 'blocked' });

        const existing = await Request.findOne({ type: 'activation', trx: trx.toUpperCase() });
        if (existing) return res.status(409).json({ ok: false, error: 'duplicate_trx' });

        const request = await Request.create({
            type: 'activation', tgId: id, name: user.name, username: user.username,
            method, amount: ACTIVATION_FEE, trx: trx.toUpperCase()
        });
        await sendToAdmin(request, {
            title: 'New Account Verification Request!',
            body: `💳 <b>Method:</b> ${esc(method)}\n🔢 <b>TrxID:</b> <code>${esc(trx)}</code>\n💵 <b>Amount:</b> ৳${ACTIVATION_FEE}`
        });
        await notify(id, `📩 <b>Verification Request Submitted.</b>\n\n👤 <b>Name:</b> ${esc(user.name || 'User')}\n🆔 <b>User ID:</b> <code>${esc(id)}</code>\n💳 <b>Method:</b> ${esc(method)}\n🔢 <b>TrxID:</b> <code>${esc(trx.toUpperCase())}</code>\n💵 <b>Amount:</b> ৳${ACTIVATION_FEE}\n\n✅ অ্যাডমিন রিভিউ শেষে ভেরিফাই করা হবে।`, { parse_mode: 'HTML' });
        res.json({ ok: true });
    } catch (e) {
        console.error('submit-activation error:', e);
        res.status(500).json({ ok: false, error: 'server_error' });
    }
});

// ---------- উত্তোলন (Withdraw) ----------
app.post('/api/submit-withdraw', async (req, res) => {
    const verified = verifyInitData(req.body.initData);
    if (!verified) return res.status(403).json({ ok: false, error: 'invalid_user' });
    const id = String(verified.user.id);
    try { if (!(await isChannelMember(id))) return res.status(403).json({ ok: false, error: 'not_joined' }); }
    catch (e) { console.error('channel membership check failed:', e.message); return res.status(503).json({ ok: false, error: 'membership_check_unavailable' }); }
    const method = String(req.body.method || '').trim();
    const number = String(req.body.number || '').trim();
    const amount = Number(req.body.amount);

    if (!['bKash', 'Nagad'].includes(method)) return res.status(400).json({ ok: false, error: 'invalid_method' });
    if (!/^01\d{9}$/.test(number)) return res.status(400).json({ ok: false, error: 'invalid_number' });
    if (!Number.isInteger(amount) || amount < MIN_WITHDRAW) return res.status(400).json({ ok: false, error: 'min_amount', min: MIN_WITHDRAW });
    if (tooFast('wd:' + id)) return res.status(429).json({ ok: false, error: 'too_fast' });

    try {
        const user = await User.findOne({ tgId: id });
        if (!user) return res.status(404).json({ ok: false, error: 'not_found' });
        if (user.status !== 'active') return res.status(403).json({ ok: false, error: 'not_active' });
        if (user.balance < amount) return res.status(400).json({ ok: false, error: 'insufficient_balance' });

        // ব্যালেন্স চেক ও কাটা একসাথে (atomic), যাতে দ্রুত দুইবার চাপলে বেশি তোলা না যায়
        const reserved = await User.findOneAndUpdate(
            { tgId: id, status: 'active', balance: { $gte: amount } },
            { $inc: { balance: -amount } }
        );
        if (!reserved) return res.status(400).json({ ok: false, error: 'insufficient_balance' });

        const request = await Request.create({
            type: 'withdraw', tgId: id, name: user.name, username: user.username, method, number, amount
        });
        await sendToAdmin(request, {
            title: 'New Withdraw Request!',
            body: `💳 <b>Method:</b> ${esc(method)}\n📱 <b>Number:</b> <code>${esc(number)}</code>\n💵 <b>Amount:</b> ৳${amount}`
        });
        const receivedAmount = Math.max(0, amount - 5);
        await notify(id, `📩 <b>Withdraw Request Submitted.</b>\n\n👤 <b>Name:</b> ${esc(user.name || 'User')}\n🆔 <b>User ID:</b> <code>${esc(id)}</code>\n💳 <b>Method:</b> ${esc(method)}\n📱 <b>Number:</b> <code>${esc(number)}</code>\n💵 <b>Request amount:</b> ৳${amount}\n🔴 <b>Send money charge:</b> -৳5\n💵 <b>You will get:</b> ৳${receivedAmount}\n🛡️ <b>Status:</b> Pending\n\n✅ অ্যাডমিন রিভিউ শেষে পেমেন্ট সম্পন্ন করা হবে।`, { parse_mode: 'HTML' });
        res.json({ ok: true });
    } catch (e) {
        console.error('submit-withdraw error:', e);
        res.status(500).json({ ok: false, error: 'server_error' });
    }
});

// ---------- Monetag বিজ্ঞাপন: শুরু (১৪ সেকেন্ড সার্ভারেও যাচাই হয়) ----------
app.post('/api/ad-start', async (req, res) => {
    const verified = verifyInitData(req.body.initData);
    if (!verified) return res.status(403).json({ ok: false, error: 'invalid_user' });
    const id = String(verified.user.id);
    try { if (!(await isChannelMember(id))) return res.status(403).json({ ok: false, error: 'not_joined' }); }
    catch (e) { console.error('channel membership check failed:', e.message); return res.status(503).json({ ok: false, error: 'membership_check_unavailable' }); }
    try {
        let user = await User.findOne({ tgId: id });
        if (!user) return res.status(404).json({ ok: false, error: 'not_found' });
        if (user.status !== 'active') return res.status(403).json({ ok: false, error: 'not_active' });
        const today = dhakaDay();
        const now = Date.now();

        // নতুন দিন হলে দৈনিক কাউন্টার নতুন করে শুরু হবে।
        if (user.adsDate !== today) {
            await User.updateOne({ tgId: id }, { $set: { adsDate: today, adsToday: 0, adsThisHour: 0, hourlyResetAt: null } });
            user = await User.findOne({ tgId: id });
        }
        // বাংলাদেশ সময়ে প্রতিটি পূর্ণ ঘণ্টা শুরু হলে hourly counter reset হবে।
        if (!user.hourlyResetAt || new Date(user.hourlyResetAt).getTime() <= now) {
            await User.updateOne({ tgId: id }, { $set: { adsThisHour: 0, hourlyResetAt: nextDhakaHour(now) } });
            user = await User.findOne({ tgId: id });
        }
        if (user.adsToday >= AD_DAILY_LIMIT) return res.status(429).json({ ok: false, error: 'daily_limit' });
        if (user.adsThisHour >= AD_HOURLY_LIMIT) return res.status(429).json({ ok: false, error: 'hourly_limit' });

        await User.updateOne({ tgId: id }, { $set: { adStartedAt: new Date() } });
        res.json({ ok: true, watchSec: AD_WATCH_SEC });
    } catch (e) {
        console.error('ad-start error:', e);
        res.status(500).json({ ok: false, error: 'server_error' });
    }
});

// ---------- Monetag বিজ্ঞাপন: রিওয়ার্ড (valued + ১৪ সেকেন্ড যাচাই) ----------
const addRound = (field, v) => ({ $round: [{ $add: [{ $ifNull: ['$' + field, 0] }, v] }, 2] });
app.post('/api/ad-reward', async (req, res) => {
    const verified = verifyInitData(req.body.initData);
    if (!verified) return res.status(403).json({ ok: false, error: 'invalid_user' });
    const id = String(verified.user.id);
    if (req.body.rewardEventType !== 'valued') return res.status(403).json({ ok: false, error: 'not_valued' });
    try { if (!(await isChannelMember(id))) return res.status(403).json({ ok: false, error: 'not_joined' }); }
    catch (e) { console.error('channel membership check failed:', e.message); return res.status(503).json({ ok: false, error: 'membership_check_unavailable' }); }

    try {
        const today = dhakaDay();
        const now = Date.now();
        const watched = { adStartedAt: { $lte: new Date(now - AD_WATCH_SEC * 1000), $gte: new Date(now - 10 * 60 * 1000) } };
        const opts = { new: true, updatePipeline: true };
        let cur = await User.findOne({ tgId: id }).lean();
        if (!cur) return res.status(404).json({ ok: false, error: 'not_found' });
        if (cur.status !== 'active') return res.status(403).json({ ok: false, error: 'not_active' });

        // নতুন দিন: দৈনিক ও hourly দুই কাউন্টারই শূন্য থেকে শুরু।
        if (cur.adsDate !== today) {
            await User.updateOne({ tgId: id, adsDate: { $ne: today } }, { $set: { adsDate: today, adsToday: 0, adsThisHour: 0, hourlyResetAt: null } });
            cur = await User.findOne({ tgId: id }).lean();
        }
        // বাংলাদেশ সময়ে পরবর্তী পূর্ণ ঘণ্টার boundary-তে নতুন hourly window শুরু।
        if (!cur.hourlyResetAt || new Date(cur.hourlyResetAt).getTime() <= now) {
            await User.updateOne({ tgId: id }, { $set: { adsThisHour: 0, hourlyResetAt: nextDhakaHour(now) } });
        }

        let u = await User.findOneAndUpdate(
            { tgId: id, status: 'active', adsDate: today, adsToday: { $lt: AD_DAILY_LIMIT }, adsThisHour: { $lt: AD_HOURLY_LIMIT }, hourlyResetAt: { $gt: new Date(now) }, ...watched },
            [{ $set: {
                balance: addRound('balance', AD_REWARD),
                totalEarned: addRound('totalEarned', AD_REWARD),
                adsToday: { $add: ['$adsToday', 1] },
                adsThisHour: { $add: [{ $ifNull: ['$adsThisHour', 0] }, 1] },
                lastAdAt: '$$NOW',
                adStartedAt: null
            } }], opts);

        if (!u) {
            const latest = await User.findOne({ tgId: id }).lean();
            if (latest && latest.adsDate === today && latest.adsToday >= AD_DAILY_LIMIT) return res.status(429).json({ ok: false, error: 'daily_limit' });
            if (latest && latest.adsDate === today && latest.adsThisHour >= AD_HOURLY_LIMIT) return res.status(429).json({ ok: false, error: 'hourly_limit' });
            return res.status(429).json({ ok: false, error: 'not_watched' });
        }
        res.json({ ok: true, adsToday: u.adsToday, adsThisHour: u.adsThisHour, balance: Math.round(u.balance * 100) / 100 });
    } catch (e) {
        console.error('ad-reward error:', e);
        res.status(500).json({ ok: false, error: 'server_error' });
    }
});

// ================== চালু করা ==================
(async () => {
    await mongoose.connect(MONGODB_URI);
    console.log('MongoDB connected');

    app.listen(PORT, () => console.log(`Server is running on port ${PORT}`));

    bot.launch({ dropPendingUpdates: true }).catch(e => {
        console.error('Bot launch failed:', e.message);
    });
    console.log('Bot started');
})().catch(e => {
    console.error('Startup failed:', e);
    process.exit(1);
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
