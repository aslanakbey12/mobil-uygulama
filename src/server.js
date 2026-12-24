// Sesli tartışma odaları — eşleştirme + LiveKit token + moderasyon servisi.
// Kimlik: Supabase JWT (üretim) ya da dev yedeği (userId body/query/header).
import Fastify from "fastify";
import { premiumKarari } from "./premiumkarar.js";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import websocket from "@fastify/websocket";
import { originIzinli } from "./cors.js";
import * as mm from "./matchmaking.js";
import * as mod from "./moderation.js";
import * as sockets from "./sockets.js";
import * as league from "./league.js";
import * as game from "./game.js";
import * as voiceroom from "./voiceroom.js";
import * as reading from "./reading.js";
import * as images from "./images.js";
import * as chatAI from "./chat_ai.js";
import * as aiquota from "./aiquota.js";
import { moderateChat } from "./textsafety.js";
import { sendPush } from "./push.js";
import { rateLimited, aiRateLimited, perUserLimited } from "./ratelimit.js";
import { sayacDogrula } from "./anonimsayac.js";
const CLIENT_ERROR_MAX = parseInt(process.env.CLIENT_ERROR_RL_MAX || "10", 10);   // dakikada 10 rapor/kullanıcı

// AI sohbet sınırları — maliyet + pedagoji (oturumun net bir sonu olsun).
const AI_MAX_TURNS = parseInt(process.env.AI_CHAT_MAX_TURNS || "22", 10);   // tur limiti → sonra ders özeti
const AI_MIN_GAP_MS = parseInt(process.env.AI_CHAT_MIN_GAP_MS || "1500", 10); // spam koruması
const INVITE_TTL_MIN = parseInt(process.env.INVITE_TTL_MIN || "30", 10);   // oda daveti ömrü (dk)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;   // DM filtre enjeksiyonuna karşı

// Sesli tur odası klipleri ikili (binary) gelir — Fastify'a parser tanıt
voiceroom.setBroadcaster((roomName, members, payload) => {
  for (const m of members) sockets.push(m.userId, payload);
});
import { mintToken, livekitConfigured } from "./token.js";
import { getUserId, authConfigured, verifyToken, tokenFromReq } from "./auth.js";

// ── GİRDİ TEMİZLİĞİ (20 Eyl 2026 denetimi) ──────────────────────────────────
// Başkasına gösterilen ad: 40 karakter, küfür süzgeci, boşsa "Kullanıcı".
// Eskiden altı rotada sınırsız ve denetimsizdi (lig tablosu, oda üyeleri,
// davet push'u).
const temizAd = (n) => { const t = moderateChat(String(n || "").slice(0, 40)); return String(t?.clean ?? t ?? "").trim() || "Kullanıcı"; };
const CEFR = ["A1", "A2", "B1", "B2", "C1", "C2"];
const seviye = (l) => (CEFR.includes(String(l || "").toUpperCase()) ? String(l).toUpperCase() : "B1");
// Kelime listesi: yalnız sözlük biçimindeki girdiler, her biri ≤40 karakter.
// Sınırsız öğe doğrudan isteme giriyordu (token maliyeti + yönlendirme noktası).
const kelimeListesi = (arr, max) => (Array.isArray(arr) ? [...new Set(arr.filter(Boolean).map((x) => String(x).slice(0, 40)).filter((x) => /^[A-Za-z][A-Za-z'’ -]*$/.test(x)))].slice(0, max) : []);
const havuz = (pool) => (Array.isArray(pool) ? pool.slice(0, 500) : []);
// YZ hatası istemciye SABİT metinle döner; sağlayıcı ayrıntısı loga.
const yzHatasi = (reply, e, log) => { log.warn({ err: String(e?.message || e) }, "yz-hata"); return reply.code(502).send({ error: "Yapay zekâ şu an yanıt veremedi, birazdan tekrar dene." }); };
import { supaConfigured, supa } from "./supabase.js";
import { revenueCatMusteriSil } from "./revenuecat.js";
import { isPremium, setPremium, isAgeConfirmed } from "./entitlements.js";
import * as coach from "./coach.js";

// Sosyal odaların yaş kapısı reddi. Tek metin: dört uçta da aynı şeyi söylemeli.
const AGE_ERR = "Sosyal odalar 16 yaş ve üzeri içindir. Kelime çalışma bölümlerini kullanmaya devam edebilirsin.";
import { canEnterRoom, recordRoomEntry, roomsUsedToday, freeDailyLimit } from "./quota.js";
import { pickTopic } from "./topics.js";
import { getRoom, roomStats, leaveRoom, createHostedRoom, getRoomByCode, addMember, createAiRoom, onRoomClose } from "./rooms.js";
import { sozlukte } from "./sozluk.js";
import { sosyalYolMu } from "./sosyal.js";

export const GUVENILIR_VEKIL = [
  "loopback", "linklocal", "uniquelocal",
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
  "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
  "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
  "2a06:98c0::/29", "2c0f:f248::/32",
];

// Logger: istek URL'lerindeki token/access_token query paramlarını REDAKTE et.
// (WS ve klip indirme token'ı query ile geçiyor → düz loglanırsa kısa ömürlü de olsa sızar.)
const app = Fastify({
  // Render bir ters proxy: bu olmadan req.ip = yük dengeleyicinin adresi, yani
  // TÜM kullanıcılar IP başına rate limit'te TEK kovayı paylaşıyordu.
  // `true` YANLIŞTI (denetim 18 Eki): zincirin EN SOLUNU alıyordu, orası
  // istemcinin kendi yazdığı yer — her istekte sahte X-Forwarded-For ile IP
  // sınırları aşılıyordu. Canlıda ölçüldü (/health?xff=1, 19 Eki 2026):
  //   xff = "<istemcinin yazdığı…>, <gerçek IP>, <Cloudflare>, <10.x Render>",
  //   soket = 127.0.0.1
  // Hop sayısı (3) yerine ADRES listesi: yerel/özel ağ + Cloudflare aralıkları.
  // Render araya bir iç vekil daha koyarsa da doğru kalır. Cloudflare yeni
  // aralık eklerse o kullanıcılar CF adresinde birleşir — liste:
  // https://www.cloudflare.com/ips/ (fastify ≥ 5.12.1 şart, package.json'da)
  trustProxy: GUVENILIR_VEKIL,
  // Gövde sınırı: /progress istemciden büyük bir jsonb alıyor (ağır kullanıcıda
  // ~700 KB). Fastify varsayılanı 1 MB — sınıra dayanıyorduk. Bilinçli 2 MB:
  // ağır kullanıcıya yer bırakır, keyfi büyük gövdeyi yine reddeder.
  bodyLimit: parseInt(process.env.BODY_LIMIT || "2097152", 10),
  logger: {
    serializers: {
      req(req) {
        const url = String(req.url || "").replace(/([?&](?:token|access_token)=)[^&]*/gi, "$1[REDACTED]");
        return { method: req.method, url, hostname: req.hostname, remoteAddress: req.ip };
      },
    },
  },
});

// KAYITLI ROTALAR: test/uclar_yetki.test.js her ucu kimliksiz çağırıp 401
// bekliyor. Liste elle yazılmıyor, yönlendiricinin kendisinden toplanıyor —
// yeni eklenen uç kendiliğinden teste girer. (Rotalardan ÖNCE eklenmeli.)
export const rotalar = [];
app.addHook("onRoute", (r) => {
  for (const m of [].concat(r.method)) if (m !== "HEAD") rotalar.push({ method: m, url: r.url });
});

// WebSocket eklentisi (anlık eşleşme + odadan çıkarma bildirimi)
app.register(websocket);

// SOSYAL BÖLÜM UYKUDA → SUNUCU UÇLARI DA KAPALI (18 Eki 2026).
// Uygulamada SOSYAL_ACIK=false; ekranlar gizli ama ~30 uç sunucuda canlıydı:
// sınırsız arkadaşlık isteği + bildirim, herkesi odadan attıran /report, LiveKit
// belirteci… (güvenlik denetimi). Ulaşılamayan özellik saldırı yüzeyi olmasın.
// Açmak: Render'da SOSYAL_ACIK=1 (uygulamadaki bayrakla BİRLİKTE).
// /me/activity bilerek açık: istemci (core/activity.js) hata alınca her
// tetiklemede yeniden deniyor; /profile/username-check ve /push/register sosyal değil.
const SOSYAL_ACIK = process.env.SOSYAL_ACIK === "1";
app.addHook("onRequest", async (req, reply) => {
  // EŞLEŞEN ROTAYA bakılır, ham adrese değil (24 Ara 2026): yönlendirici adresi çözüyor,
  // "/%66riends/add" ham metinde önekle eşleşmeyip kapıdan geçiyordu. Rota yoksa (404) ham adres.
  if (!SOSYAL_ACIK && sosyalYolMu(req.routeOptions?.url || req.url)) return reply.code(404).send({ error: "bulunamadı" });
});

// Sesli klip yüklemesi için ikili (binary) gövde ayrıştırıcı
app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (req, body, done) => done(null, body));
app.addContentTypeParser(/^audio\//, { parseAs: "buffer" }, (req, body, done) => done(null, body));

// Her istekte Supabase token'ını (varsa) doğrula → req.authUserId. getUserId bunu okur.
app.addHook("onRequest", async (req) => {
  const t = tokenFromReq(req);
  if (t) req.authUserId = await verifyToken(t);
});

function clientRoom(room) {
  return {
    name: room.name, level: room.level, mode: room.mode || "voice", topic: room.topic,
    focusWords: room.focusWords || [],
    ai: room.ai ? { name: room.ai.name } : undefined,
    members: room.members.map((m) => ({ name: m.name })), size: room.members.length
  };
}

// Kelime Casusu: odadaki herkese kişiye özel oyun durumunu yayınla (roller gizli)
function broadcastGame(room) {
  const g = game.getGame(room.name);
  if (!g) return;
  const names = {};
  for (const m of room.members) names[m.userId] = m.name;
  for (const m of room.members) sockets.push(m.userId, { type: "game", state: game.stateFor(g, m.userId, names) });
}

// Sesli tur odası durumunu odadaki herkese yayınla
function broadcastVoice(room) {
  const vr = voiceroom.getVoiceRoom(room.name);
  if (!vr) return;
  for (const m of room.members) sockets.push(m.userId, { type: "vr_state", state: voiceroom.stateFor(vr) });
}

// Oyun botlarını sürükle: bot anlatıcıysa ipucu versin, insan ipucundan sonra bot tahmin etsin.
function driveGameBots(room) {
  const step = () => {
    const g = game.getGame(room.name);
    if (!g || g.status !== "playing") return;
    const r = game.botTick(g);
    if (r && r.acted) { broadcastGame(room); setTimeout(step, 1500); }
  };
  setTimeout(step, 1500);
}

// Yazılı odada bot(lar) canlandırma mesajı atsın (oda ölü durmasın).
const BOT_LINES = ["Hi! Ready to practice? 🙂", "Let's discuss the topic in English!", "What do you think about it?"];
function seedBotChat(room) {
  const bots = room.members.filter((m) => m.bot);
  bots.slice(0, 2).forEach((bot, i) => {
    setTimeout(() => {
      const cur = getRoom(room.name);
      if (!cur || !cur.members.some((m) => m.userId === bot.userId)) return;
      const payload = { type: "chat", from: bot.userId, name: bot.name, text: BOT_LINES[i % BOT_LINES.length], ts: Date.now() };
      for (const m of cur.members) sockets.push(m.userId, payload);
    }, 1600 + i * 2600);
  });
}

// Oda kurulunca eşleşen herkese anlık "matched" bildir (+ moda göre kur & botları sürükle)
mm.onMatch((room) => {
  // Yazılı odada bot varsa (gerçek eşleşme bulunamadı) → gerçek AI sohbetine çevir
  if (room.mode === "text") {
    const bot = room.members.find((m) => m.bot);
    if (bot && chatAI.chatConfigured()) {
      room.ai = { name: bot.name, id: bot.userId };
      room.aiHistory = [];
    }
  }
  if (room.mode === "game") game.createGame(room);
  if (room.mode === "voice") voiceroom.createVoiceRoom(room);
  for (const m of room.members) sockets.push(m.userId, { type: "matched", room: clientRoom(room) });
  if (room.mode === "game") { broadcastGame(room); driveGameBots(room); }
  if (room.mode === "voice") { broadcastVoice(room); voiceroom.maybeBotTurn(voiceroom.getVoiceRoom(room.name)); }
  if (room.mode === "text") {
    if (room.ai) {
      const human = room.members.find((m) => !m.bot);
      chatAI.generateOpener(room.focusWords, room.level, room.ai.name)
        .catch(() => chatAI.fallbackOpener(room.focusWords, room.ai.name))   // AI yoksa boş odaya düşme
        .then((op) => {
          if (!op || !getRoom(room.name) || !human) return;
          room.aiHistory.push({ mine: false, text: op });
          sockets.push(human.userId, { type: "chat", from: room.ai.id, name: room.ai.name, text: op, ts: Date.now(), ai: true });
        })
        .catch(() => {});
    } else {
      seedBotChat(room);  // AI yapılandırılmamışsa eski hazır mesajlar (yazılıda artık bot yok → no-op)
    }
  }
});

// WebSocket rotası: istemci ?userId=&token= ile bağlanır, push alır
// (@fastify/websocket v10: handler'ın ilk argümanı doğrudan soket)
app.register(async function (appWs) {
  appWs.get("/ws", { websocket: true }, (socket, req) => {
    // GÜVENLİK: yalnız getUserId'ye güven. Strict modda bu, doğrulanmamış query userId'ye
    // DÜŞMEZ (eski `|| req.query.userId` yedeği AUTH_STRICT'i baypas edip kimlik taklidine izin veriyordu).
    const userId = getUserId(req);
    if (!userId) { try { socket.close(); } catch (e) {} return; }
    sockets.register(userId, socket);
    socket.on("close", () => sockets.unregister(userId, socket));
    socket.on("message", (raw) => {
      try {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
      if (!msg || !msg.roomName) return;
      const room = getRoom(msg.roomName);
      if (!room || !room.members.some((m) => m.userId === userId)) return;

      // Yazılı oda sohbeti → odadaki herkese yayınla
      if (msg.type === "chat" && room.mode === "text" && typeof msg.text === "string") {
        const me = room.members.find((m) => m.userId === userId);
        const raw = String(msg.text).slice(0, 500).trim();
        if (!raw) return;
        // İçerik güvenliği: küfür maskele; ağır uygunsuzlukta mesajı hiç iletme.
        const modres = moderateChat(raw);
        if (modres.blocked) { sockets.push(userId, { type: "chat_blocked", reason: "Mesaj topluluk kurallarına uymadığı için gönderilmedi." }); return; }
        const text = modres.clean;
        const payload = { type: "chat", from: userId, name: me.name, text, ts: Date.now() };
        for (const m of room.members) sockets.push(m.userId, payload);
        // AI odasıysa: geçmişi güncelle + AI yanıtı üret, "yazıyor…" göster, sonra push
        if (room.ai && chatAI.chatConfigured()) {
          room.aiHistory = room.aiHistory || [];
          room.aiHistory.push({ mine: true, text });
          room.aiTurns = (room.aiTurns || 0) + 1;

          // TUR LİMİTİ: sohbet sonsuza kadar sürmesin. Hem maliyet kontrolü hem PEDAGOJİ —
          // oturumun net bir sonu olur, kullanıcı enerjisi yüksekken biter ve ders özeti
          // (recap) ödül gibi gelir. Limit dolunca kapanış mesajı + özet sinyali gönderilir.
          if (room.aiTurns > AI_MAX_TURNS) {
            sockets.push(userId, { type: "typing_stop" });
            // KAPANIŞ ROLDEN ÇIKMASIN. Senaryoda karşındaki bir garson ya da
            // check-in görevlisi; oturum dolduğunda "That was a great
            // conversation! Let's look at what you did well" diyen bir
            // öğretmene dönüşüyordu. Provanın son cümlesi, provayı sohbet
            // dersine çeviren cümle oluyordu. Sahneyi karakter kapatmalı.
            const senaryoOdasi = room.aiCtx?.mode === "scenario";
            sockets.push(userId, {
              type: "chat", from: room.ai.id, name: room.ai.name, ai: true, ts: Date.now(),
              text: senaryoOdasi
                ? "Right, that's everything sorted. Thanks — have a good day! 👋"
                : "That was a great conversation! Let's stop here and look at what you did well. 👏",
            });
            sockets.push(userId, { type: "ai_session_end", reason: "turn_limit" });
            return;
          }

          // Hız sınırı: script/spam ile saniyede onlarca AI çağrısı yapılmasın.
          // (/ws global IP limitinden muaf olduğu için bu koruma burada gerekli.)
          // NOT: Bu yol da artık SESSİZ değil — kullanıcı neden cevap gelmediğini görür.
          const nowMs = Date.now();
          if (room.aiLastCall && nowMs - room.aiLastCall < AI_MIN_GAP_MS) {
            room.aiTurns = Math.max(0, room.aiTurns - 1);   // sayılmayan mesaj turu yakmasın
            sockets.push(userId, { type: "typing_stop" });
            sockets.push(userId, {
              type: "chat", from: room.ai.id, name: room.ai.name, ai: true, ts: Date.now(),
              text: "One moment — I'm still reading your last message! 🙂",
            });
            return;
          }
          room.aiLastCall = nowMs;

          // Günlük AI kotası aşıldıysa yanıt üretme (maliyet koruması) ama kullanıcıyı
          // sessizlikte bırakma — ne olduğunu söyle.
          // BURADA `reply` DİYE BİR ŞEY YOK — BU SATIR SUNUCUYU DÜŞÜRÜYORDU.
          // Burası bir WebSocket `socket.on("message")` geri çağrısı; kapsamda
          // yalnızca (socket, req) var. HTTP uçlarındaki satır buraya olduğu gibi
          // kopyalanmış (girinti bozukluğu da onu gösteriyor). Sınır aşılınca
          // ReferenceError fırlıyor, yakalayıcı olmadığı için Node süreci ölüyor
          // ve sunucu HERKES için kapanıyordu.
          //
          // ULAŞILABİLİRDİ: üstteki AI_MIN_GAP_MS kapısı 1,5 sn, yani dakikada 40
          // mesaja izin veriyor; AI_RL_MAX ise 20. ~1,6 sn'de bir yazan sıradan
          // bir kullanıcı 21. mesajda sunucuyu düşürüyordu. Kötü niyet gerekmiyor.
          if (aiRateLimited(userId)) {
            room.aiTurns = Math.max(0, room.aiTurns - 1);   // sayılmayan mesaj turu yakmasın
            sockets.push(userId, { type: "typing_stop" });
            sockets.push(userId, {
              type: "chat", from: room.ai.id, name: room.ai.name, ai: true, ts: Date.now(),
              text: "Slow down a little — I'm still catching up! 🙂",
            });
            return;
          }
  if (!aiquota.underAiCap(userId)) {
            room.aiTurns = Math.max(0, room.aiTurns - 1);
            sockets.push(userId, { type: "typing_stop" });
            sockets.push(userId, {
              type: "chat", from: room.ai.id, name: room.ai.name, ai: true, ts: Date.now(),
              text: "We've practiced a lot today! Let's continue tomorrow. 👋",
            });
            sockets.push(userId, { type: "ai_session_end", reason: "quota" });
            return;
          }
          sockets.push(userId, { type: "typing", name: room.ai.name });

          // Cevabı GARANTİ et: model boş dönerse/hata verirse yerel yedek gönderilir.
          // Eskiden bu yollarda yalnızca "typing_stop" gidiyordu → kullanıcı "yazıyor…"
          // görüp sonra hiçbir şey almıyordu ve sohbet sessizce ölüyordu.
          const sendReply = ({ reply, suggestions, fallback, done }) => {
            if (!getRoom(room.name)) return;              // oda kapandı → geç
            if (fallback) room.aiTurns = Math.max(0, room.aiTurns - 1);  // başarısız tur sayılmasın
            else {
              aiquota.bumpAi(userId);                     // kota SADECE başarılı cevapta yanar
              room.aiHistory.push({ mine: false, text: reply });
              if (room.aiHistory.length > 20) room.aiHistory = room.aiHistory.slice(-20);
            }
            // GOREV TIKLERI BIRIKIR, GERI ALINMAZ. Model her turda yalnizca
            // kalanlara bakiyor; bir kez verilen tik sonraki turda kaybolamaz.
            // Kullaniciya "yaptin" dedikten sonra geri almak, olcume olan guveni
            // bir daha toplanmayacak sekilde kirar.
            if (Array.isArray(done) && done.length) {
              room.senaryoDone = [...new Set([...(room.senaryoDone || []), ...done])];
            }
            sockets.push(userId, { type: "typing_stop" });
            sockets.push(userId, {
              type: "chat", from: room.ai.id, name: room.ai.name, text: reply, ts: Date.now(), ai: true,
              suggestions,                                   // 💡 dokunulabilir cevap önerileri
              turnsLeft: Math.max(0, AI_MAX_TURNS - room.aiTurns),
              done: room.senaryoDone || [],                  // provada canli gorev tikleri
            });
          };

          chatAI.generateReply(room.aiHistory, room.focusWords, room.level, room.ai.name, room.aiCtx, room.senaryoDone || [])
            .then((r) => {
              if (r && r.reply) sendReply(r);
              else sendReply(chatAI.fallbackReply(room.focusWords, room.aiTurns));
            })
            .catch(() => sendReply(chatAI.fallbackReply(room.focusWords, room.aiTurns)));
        }
        return;
      }

      // Kelime Casusu
      if (room.mode === "game") {
        if (msg.type === "game_join") {
          let g = game.getGame(room.name) || game.createGame(room);
          const names = {}; for (const m of room.members) names[m.userId] = m.name;
          sockets.push(userId, { type: "game", state: game.stateFor(g, userId, names) });
          return;
        }
        const g = game.getGame(room.name);
        if (!g) return;
        let r;
        if (msg.type === "game_clue") r = game.giveClue(g, userId, msg.word, msg.number);
        else if (msg.type === "game_guess") r = game.guess(g, userId, msg.index);
        else return;
        if (r && r.error) { sockets.push(userId, { type: "game_error", error: r.error }); return; }
        broadcastGame(room);
        driveGameBots(room); // insan aksiyonundan sonra botlar oynasın
        return;
      }

      // Sesli tur odası
      if (room.mode === "voice") {
        const vr = voiceroom.getVoiceRoom(room.name) || voiceroom.createVoiceRoom(room);
        if (msg.type === "vr_join") {
          const me = room.members.find((m) => m.userId === userId);
          voiceroom.ensureMember(vr, { userId, name: me?.name });  // özel odada sonradan gelen sıraya eklensin
          sockets.push(userId, { type: "vr_state", state: voiceroom.stateFor(vr) });
          return;
        }
        if (msg.type === "vr_pass") {
          const r = voiceroom.passTurn(vr, userId);
          if (r && r.error) sockets.push(userId, { type: "vr_error", error: r.error });
          return;
        }
      }
      } catch (e) {
        // EMNİYET AĞI. Bu işleyicinin içindeki yakalanmamış HERHANGİ bir hata
        // Node sürecini öldürüyor ve sunucu herkes için kapanıyor — nitekim tam
        // öyle bir satır (WS kapsamında reply çağrısı) canlıda duruyordu.
        // Tek kullanıcının tek mesajı, bütün sunucuyu düşürebilecek bir yol olmamalı.
        app.log.error({ err: String((e && e.message) || e) }, "ws message isleyicisi hatasi");
      }
    });
  });
});

// CORS. Üretimde CORS_ORIGINS env'iyle origin kısıtlanır (ör. Netlify web adresi);
// ayarlanmazsa "*" (mobil uygulama zaten Origin başlığı göndermez).
// Joker alt alan ("https://*.netlify.app") destekli — eşleştirme kuralları ve
// gerekçesi cors.js'te.
const CORS_ORIGINS = (process.env.CORS_ORIGINS || "*").split(",").map((s) => s.trim()).filter(Boolean);
const REDDEDILEN = new Set();
app.addHook("onRequest", async (req, reply) => {
  const origin = req.headers.origin;
  let allow = "*";
  if (!CORS_ORIGINS.includes("*")) {
    reply.header("Vary", "Origin");
    if (!origin) {
      allow = CORS_ORIGINS[0];            // mobil: Origin yok, başlık zaten önemsiz
    } else if (originIzinli(CORS_ORIGINS, origin)) {
      allow = origin;
    } else {
      // BAŞKA BİR ORIGIN YANSITMIYORUZ. Eski kod listenin ilk adresini
      // döndürüyordu; tarayıcı yine engelliyor ama yanıt geçerli görünüyor ve
      // arıza "CORS" yerine "ağ hatası" gibi okunuyordu.
      allow = "";
      if (!REDDEDILEN.has(origin)) {
        REDDEDILEN.add(origin);
        app.log.warn(`CORS reddedildi: ${origin} — izinliler: ${CORS_ORIGINS.join(", ")}`);
      }
    }
  }
  if (allow) reply.header("Access-Control-Allow-Origin", allow);
  reply.header("Access-Control-Allow-Headers", "content-type,authorization,x-user-id");
  reply.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") { reply.code(204).send(); return; }
  // Global flood koruması (IP başına, cömert eşik). /health (warmup) ve /ws (yeniden bağlanma) muaf.
  const u = req.url || "";
  // Muafiyet yalnız çıplak /health: /health/detay anahtarlı, deneme-yanılmaya açık kalmasın.
  if (!/^\/health(\?|$)/.test(u) && !u.startsWith("/ws")) {
    if (rateLimited(req.ip)) return reply.code(429).send({ error: "Çok fazla istek. Lütfen biraz sonra tekrar dene." });
  }
});

// 500'de Fastify varsayılanı error.message'ı (Supabase/fetch ayrıntısı) istemciye
// yazıyordu. Ayrıntı loga, istemciye sabit metin. 4xx'ler (doğrulama, gövde
// limiti) olduğu gibi geçer.
app.setErrorHandler((err, req, reply) => {
  const st = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
  if (st >= 500) app.log.error({ err: String(err?.message || err), url: req.url }, "sunucu hatası");
  reply.code(st).send({ error: st >= 500 ? "Sunucu hatası, birazdan tekrar dene." : String(err.message || "geçersiz istek").slice(0, 200) });
});

// HERKESE AÇIK SAĞLIK: yalnız ayakta mı + hangi sürüm. Ayrıntılar (kuyruklar,
// oda/soket sayısı, günlük YZ harcaması, hangi servis kapalı) herkese açıktı —
// saldırgana "YZ tavanı dolmak üzere, şimdi yüklen" diyen bir pano (denetim 28 Eyl).
// ?xff=1: çağıranın KENDİ X-Forwarded-For zinciri — Render'ın önünde kaç vekil
// olduğunu canlıda ölçmek için (trustProxy hop sayısı buna bağlı). Başkasının
// verisi yok; whatismyip kadar zararsız.
app.get("/health", async (req) => ({
  ok: true, surum: (process.env.RENDER_GIT_COMMIT || "dev").slice(0, 7),
  ...(req.query?.xff ? { xff: String(req.headers["x-forwarded-for"] || ""), soket: req.socket?.remoteAddress, ip: req.ip } : {}),
}));

// Ayrıntılı sağlık: x-saglik-anahtari başlığı SAGLIK_ANAHTARI ile eşleşmeli;
// anahtar tanımlı değilse uç yok (404).
app.get("/health/detay", async (req, reply) => {
  const anahtar = process.env.SAGLIK_ANAHTARI;
  if (!anahtar || !tokenEsit(req.headers["x-saglik-anahtari"], anahtar)) return reply.code(404).send({ error: "bulunamadı" });
  return saglikDetay();
});
const saglikDetay = () => ({
  ok: true,
  // HANGİ SÜRÜM ÇALIŞIYOR. Deploy sonrası "indi mi" sorusunun tek dürüst
  // cevabı buydu ve yoktu: /health hep aynı şeyi döndürdüğü için eski kod da
  // yeni kod da aynı görünüyordu. Render commit sha'yı ortama kendisi
  // koyuyor; yerelde tanımsız kalır ve "dev" yazar.
  surum: (process.env.RENDER_GIT_COMMIT || "dev").slice(0, 7),
  auth: authConfigured(),
  supabase: supaConfigured(),
  livekit: livekitConfigured(),
  reading: reading.readingConfigured(),
  queues: mm.queueStats(),
  rooms: roomStats(),
  sockets: sockets.count(),
  moderation: mod.moderationStats(),
  league: league.leagueStats(),
  // Sistem geneli günlük YZ harcaması — freni izleyebilelim (kaç/tavan)
  ai: aiquota.globalUsage()
});

// Okuma: kullanıcının öğrenme kelimelerinden seviyesine uygun parça + sorular üret
app.post("/reading/generate", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!reading.readingConfigured()) return reply.code(503).send({ error: "Okuma servisi yakında etkinleşecek." });
  if (aiRateLimited(userId)) return reply.code(429).send({ error: "Çok hızlı gidiyorsun — birkaç saniye bekle." });
  // Tavan kademeye göre; premium'a yükseltme teklifi de sadece ücretsiz kullanıcıya gider.
  const readPremium = await isPremium(userId);
  if (!reading.underDailyCap(userId, readPremium)) {
    return reply.code(429).send({
      error: readPremium
        ? "Bugünlük okuma hakkın doldu, yarın tekrar dene."
        : `Bugünlük okuma hakkın doldu (günde ${reading.dailyCapFor(false)}). Yarın yeni bir parça seni bekliyor.`,
      upgrade: !readPremium,
    });
  }
  const { level, words, knownSample, topic } = req.body || {};
  // 3 KELİME. Eskiden 8'di. Daha az hedef kelime = parçanın onlara ayıracağı yer
  // artar, metin "kelime tıkıştırılmış" olmaktan çıkar. Sunucu da kesiyor:
  // istemcinin gönderdiği sayıya güvenmek, maliyeti istemciye emanet etmek olurdu.
  const list = kelimeListesi(words, 3);
  // TEK KELİME, kısa: knownSample önbellek anahtarına ve isteme giriyor; boşluklu
  // "kelime" (bir cümle) paylaşılan önbelleğe talimat taşıyabiliyordu.
  const known = kelimeListesi(knownSample, 15).filter((w) => /^[A-Za-z][A-Za-z'-]{1,24}$/.test(w));
  const theme = String(topic || "").slice(0, 60);
  if (list.length < 1) return reply.code(400).send({ error: "Yeterli kelime yok. Önce Kelimeler'de birkaç kelime çalış." });
  try {
    const passage = await reading.generatePassage(seviye(level), list, { knownSample: known, topic: theme });
    reading.bumpDaily(userId);
    return { passage };
  } catch (e) {
    return yzHatasi(reply, e, app.log);
  }
});

// Okuma parçası ekleri: sözlükte olmayan kelimelerin bu metindeki anlamı + cümle
// çevirileri (tek çağrı, önbellekli — bkz. reading.readingExtras). Parça ekrana
// gelince istemci arka planda çağırıyor; okuma kotasından DÜŞMEZ (parça zaten
// düştü), ama küresel YZ freni ve kişi başı hız sınırı geçerli.
app.post("/reading/extras", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!reading.readingConfigured()) return reply.code(503).send({ error: "AI servisi yakında etkinleşecek." });
  if (perUserLimited("reading-extras", userId, 12)) return reply.code(429).send({ error: "çok sık" });
  // GÜNLÜK SINIR (denetim 28 Eyl): uç keyfî metin kabul ediyor; dakikalık sınır
  // tek başına bir hesabın günde binlerce çağrıyla küresel YZ tavanını
  // doldurmasına (herkesin okuma/koçunu durdurmasına) izin veriyordu. Okuma
  // günde birkaç parça; 40 fazlasıyla yeter.
  if (perUserLimited("reading-extras-gun", userId, 40, 24 * 60 * 60 * 1000)) return reply.code(429).send({ error: "Bugünlük sınır doldu" });
  const { passage, words, hedef } = req.body || {};
  const text = String(passage || "").slice(0, 3000);
  if (text.trim().length < 20) return reply.code(400).send({ error: "parça gerekli" });
  const list = kelimeListesi(words, 40).map((w) => w.toLowerCase());
  // Cümle bölme istemcidekiyle AYNI düzen (OkumaScreen `sentences`): çeviriler
  // indeksle eşleşiyor, iki taraf farklı bölerse yanlış cümlenin Türkçesi çıkar.
  const sentences = (text.match(/[^.!?]+[.!?]*\s*/g) || [text]).slice(0, 60);
  // BAĞLAM HEDEFLERİ (29 Eyl): istemcinin seçtiği kelime + cümle numarası; bu
  // cümledeki anlamı ve çeviride karşılık gelen parça istenir. Tek kelime, 30 tavan.
  const hedefler = (Array.isArray(hedef) ? hedef : [])
    .map((h) => ({ en: String(h?.en || "").toLowerCase().trim(), i: Number(h?.i) }))
    .filter((h) => /^[a-z][a-z'-]{1,29}$/.test(h.en) && Number.isInteger(h.i) && h.i >= 0 && h.i < sentences.length)
    .slice(0, 30);
  const onbellekte = reading.eklerOnbellekte(text, list, hedefler);
  if (!onbellekte && !aiquota.underGlobalCap()) return reply.code(429).send({ error: "Şu an yoğunluk var, biraz sonra tekrar dene." });
  try {
    const ekler = await reading.readingExtras(text, list, sentences, hedefler);
    if (!onbellekte) aiquota.bumpGlobal(1);
    return ekler;
  } catch (e) {
    return yzHatasi(reply, e, app.log);
  }
});

// Hafıza kancası: bir kelime için akılda tutmayı kolaylaştıran kısa Türkçe ipucu üret
app.post("/word/mnemonic", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!reading.readingConfigured()) return reply.code(503).send({ error: "AI servisi yakında etkinleşecek." });
  if (aiRateLimited(userId)) return reply.code(429).send({ error: "Çok hızlı gidiyorsun — birkaç saniye bekle." });
  if (!aiquota.underAiCap(userId)) return reply.code(429).send({ error: "Bugünlük AI hakkın doldu, yarın tekrar dene." });
  const { en, tr } = req.body || {};
  if (!en) return reply.code(400).send({ error: "kelime gerekli" });
  aiquota.bumpAi(userId);
  try {
    const mnemonic = await reading.generateMnemonic(String(en).slice(0, 40), String(tr || "").slice(0, 80));
    return { mnemonic };
  } catch (e) {
    return yzHatasi(reply, e, app.log);
  }
});

// Kelime kartçığı çevirisi: İngilizce tanım + örnek cümle → Türkçe.
// Kullanıcı alıştırmada kartçığa dokununca Türkçesini görür. Sunucuda kalıcı önbellek →
// aynı kelime tüm kullanıcılar için bir kez çevrilir. Ayrı (yüksek) kota kullanır.
app.post("/word/translate", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!reading.readingConfigured()) return reply.code(503).send({ error: "AI servisi yakında etkinleşecek." });
  if (aiRateLimited(userId)) return reply.code(429).send({ error: "Çok hızlı gidiyorsun — birkaç saniye bekle." });
  const { en, definition, example } = req.body || {};
  if (!en) return reply.code(400).send({ error: "kelime gerekli" });
  // ÖNBELLEK İSABETİ KOTA YAKMAZ (18 Eki 2026). Kota önce yanıyordu: çoğu çeviri
  // önbellekten dönse de hem kişisel hem GENEL günlük tavan doluyordu — birkaç
  // hesap herkesin YZ'sini bir günlüğüne kapatabiliyordu (güvenlik denetimi).
  const hazir = reading.translateOnbellekte(String(en).slice(0, 40), definition, example);
  if (hazir) return { tr: hazir };
  if (!aiquota.underTranslateCap(userId)) return reply.code(429).send({ error: "Bugünlük çeviri hakkın doldu, yarın tekrar dene." });
  aiquota.bumpTranslate(userId);
  try {
    const tr = await reading.translateWordCard(String(en).slice(0, 40), definition, example);
    return { tr };
  } catch (e) {
    return yzHatasi(reply, e, app.log);
  }
});

// Kelime fotoğrafı oyu (👍/👎) — beğenilen foto herkes için öne çıkar, beğenilmeyen elenir
app.post("/word/image/rate", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (perUserLimited("feedback", userId, 20)) return reply.code(429).send({ error: "çok sık" });
  const { en, url, up } = req.body || {};
  if (!en || !url) return reply.code(400).send({ error: "en ve url gerekli" });
  return images.rateWordImage(String(en).slice(0, 60), String(url).slice(0, 500), !!up, userId);
});

// Okuma kalite geri bildirimi (👍/👎) — çok olumsuz alan parça önbellekten silinir
app.post("/reading/rate", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (perUserLimited("feedback", userId, 20)) return reply.code(429).send({ error: "çok sık" });
  const { key, up } = req.body || {};
  if (!key) return reply.code(400).send({ error: "key gerekli" });
  const r = await reading.rateReading(String(key).slice(0, 160), !!up, userId);
  return { ok: true, ...r };
});

// Okuma şikâyeti — Play "YZ içeriği" beyanının şartı (bkz. reading.reportReading)
app.post("/reading/report", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (perUserLimited("feedback", userId, 20)) return reply.code(429).send({ error: "çok sık" });
  const { key, reason, note } = req.body || {};
  if (!key || !reading.SIKAYET_SEBEPLERI.includes(reason)) return reply.code(400).send({ error: "key ve geçerli sebep gerekli" });
  return reading.reportReading(String(key).slice(0, 160), reason, note, userId);
});

// YZ içeriği bildirimi — koç raporu, okuma ekleri (bkz. reading.reportAi)
app.post("/ai/report", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (perUserLimited("feedback", userId, 20)) return reply.code(429).send({ error: "çok sık" });
  // Günlük tavan: dakikalık sınır tek hesabın günde ~28 bin satır yazıp ücretsiz
  // veritabanını doldurmasına izin veriyordu. Gerçek kullanıcı günde birkaç bildirir.
  if (perUserLimited("yz-bildir-gun", userId, 30, 24 * 60 * 60 * 1000)) return reply.code(429).send({ error: "Bugünlük bildirim sınırı doldu" });
  const { kind, ref, reason, note } = req.body || {};
  if (!reading.YZ_BILDIRIM_TURLERI.includes(kind) || !ref || !reading.YZ_BILDIRIM_SEBEPLERI.includes(reason)) {
    return reply.code(400).send({ error: "tür, ref ve geçerli sebep gerekli" });
  }
  return reading.reportAi(kind, String(ref).slice(0, 300), reason, note, userId);
});

// Gramer dersi geri bildirimi — "anlatım yeterli miydi?" (bkz. reading.rateGrammar)
app.post("/grammar/rate", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (perUserLimited("feedback", userId, 20)) return reply.code(429).send({ error: "çok sık" });
  const { id, up, reason } = req.body || {};
  if (!id) return reply.code(400).send({ error: "id gerekli" });
  const r = await reading.rateGrammar(String(id).slice(0, 80), !!up, reason ? String(reason) : null, userId);
  if (!r.ok) return reply.code(400).send({ error: "geçersiz sebep" });
  return r;
});

// Kişiselleştirilmiş örnek cümle (seviye + ilgi/motive bağlamına göre; profil-önbellekli)
app.post("/word/example", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!reading.readingConfigured()) return reply.code(503).send({ error: "AI servisi yakında etkinleşecek." });
  if (aiRateLimited(userId)) return reply.code(429).send({ error: "Çok hızlı gidiyorsun — birkaç saniye bekle." });
  if (!aiquota.underAiCap(userId)) return reply.code(429).send({ error: "Bugünlük AI hakkın doldu, yarın tekrar dene." });
  const { en, tr, level, context } = req.body || {};
  if (!en) return reply.code(400).send({ error: "kelime gerekli" });
  aiquota.bumpAi(userId);
  try {
    // İstemcinin "tr"si yalnız sözlükte OLMAYAN kelimede kullanılır ve o sonuç
    // paylaşılan önbelleğe yazılmaz (bkz. sozluk.js — önbellek zehirlenmesi).
    const kayit = sozlukte(en);
    const anlam = kayit ? kayit.tr : String(tr || "").slice(0, 80);
    const example = await reading.generateExample(String(en).slice(0, 40), anlam, String(level || "B1"), String(context || "").slice(0, 40), { paylas: !!kayit });
    return { example };
  } catch (e) {
    return yzHatasi(reply, e, app.log);
  }
});

// Kelime görseli (Pexels) — dual coding. Kelime bazında önbellekli.
app.post("/word/image", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!images.imagesConfigured()) return reply.code(503).send({ error: "Görsel servisi yakında." });
  if (aiRateLimited(userId)) return reply.code(429).send({ error: "Çok hızlı gidiyorsun — birkaç saniye bekle." });
  const { en } = req.body || {};
  if (!en) return reply.code(400).send({ error: "kelime gerekli" });
  const word = String(en).slice(0, 40);
  // GÖRSEL YALNIZ SÖZLÜK KELİMESİNE (18 Eki 2026). Sonuç kelime bazında herkes için
  // saklanıyor; istemcinin gönderdiği tr/definition aramayı yönlendirebildiği için
  // artık hiç kullanılmıyor, anlam sunucunun sözlüğünden geliyor (sozluk.js).
  const kayit = sozlukte(word);
  if (!kayit) return { image: { photos: [], depictable: false } };
  const { tr, definition } = kayit;
  // SÖZLÜK DIŞI RASTGELE DİZGE MODELE HİÇ GİTMESİN.
  // Önbellek kelime bazında; uydurma dizge her seferinde ıska üretip
  // Gemini + Pexels çağrısı doğuruyor ve word_images tablosunu şişiriyordu.
  if (!/^[A-Za-z][A-Za-z'’ -]{0,39}$/.test(word)) return reply.code(400).send({ error: "geçersiz kelime" });
  try {
    // ── 1) KALICI ÖNBELLEK: YALNIZCA "fotoğraflanabilir mi" kararı için ──
    // Bellek içi önbellek her yeniden başlamada siliniyor; Render ücretsiz
    // katmanda süreç sık uyuduğu için pratikte çoğu istek soğuk düşüyordu.
    // Buradan bir okuma ~50 ms; alternatifi Gemini çağrısı (1-3 sn).
    //
    // Fotoğraf listesini BURADAN DÖNDÜRMÜYORUZ: kayıtlı liste HAM (sıralanmamış)
    // ve sıralama kullanıcı oylarına göre her okumada yeniden yapılmalı. O iş
    // fetchWordImage'in içinde, rankPhotos'un yanında duruyor.
    const kayitli = await images.loadWordImage(word);
    if (kayitli && !kayitli.depictable) return { image: { photos: [], depictable: false } };

    // ── 2) AI'ya sor: fotoğraflanabilir mi + doğru arama terimi ne? ──
    // (AI yoksa/hata verirse eski davranışa — ham kelimeyle arama — düşülür.)
    let q = kayitli?.query || null;
    // KOTA BURADA YANAR, ÖNBELLEK ISKASI OLDUĞUNDA. Kota dolduysa modele hiç
    // gitmiyoruz; davranış "AI erişilemedi" yolunun aynısı (ham kelimeyle arama),
    // yani kullanıcı boş ekran değil daha zayıf bir sonuç görüyor.
    if (!q && reading.readingConfigured() && aiquota.underAiCap(userId)) {
      aiquota.bumpAi(userId);
      try {
        const iq = await reading.imageQueryFor(word, tr, definition);
        // Soyut/işlev kelimesi → alakasız foto göstermektense HİÇ gösterme.
        // Bu kararı da SAKLIYORUZ: asıl tekrar maliyeti buradaydı — soyut
        // kelimeler için Pexels'e hiç gidilmiyor ama Gemini'ye her uyanışta
        // yeniden soruluyordu.
        if (!iq.depictable) {
          images.saveWordImage(word, { depictable: false, query: null, photos: [] }).catch(() => {});
          return { image: { photos: [], depictable: false } };
        }
        q = iq.query;
      } catch (_) { /* AI erişilemedi → ham kelimeyle devam */ }
    }

    // ── 3) Pexels ── (fetchWordImage kalıcı önbelleği kendi okur/yazar)
    const image = await images.fetchWordImage(word, q);
    return { image: { ...image, depictable: true } };
  } catch (e) {
    return yzHatasi(reply, e, app.log);
  }
});

// HAFTALIK KOÇ RAPORU.
//
// ÜCRETSİZ KULLANICIYA DA AÇIK — bilinçli. Ödeme kararı, ürünün kullanıcıyı
// anladığına inanmasından geçiyor; o inancı kuran şey bu rapor. Ücretli tarafa
// saklasaydık, kimse görmeden karar vermek zorunda kalırdı.
// Maliyeti de küçük: haftada tek çağrı, önbellekli (aynı hafta tekrar üretilmez).
// PREMIUM KAPISI — koç ve YZ modları.
//
// Bu uçlar YZ faturasının pahalı ucu: koç mesajı başına ~₺0,75 (pro modeli +
// düşünme token'ları). Ücretsiz kullanıcıya açık kaldığında tipik bir premium
// abonenin bile getirdiğinden fazlasını harcıyorduk.
//
// KAPI SUNUCUDA. İstemcide kilit çizmek yeterli değil: istekleri doğrudan atan
// biri parayı yine harcatır. İstemci kilidi görgü kuralı, bu satır ise fatura.
//
// `upgrade: true` istemciye Paywall'a yönlendirmesini söyler — çıkmaz sokak
// yerine satın alma yolu gösterilir.
async function premiumKapisi(userId, reply, ne) {
  if (await isPremium(userId)) return false;
  reply.code(402).send({ error: ne + " Premium ile açılıyor.", upgrade: true });
  return true;
}

const raporUretiliyor = new Set();
const KOC_GOVDE_SINIRI = 64 * 1024;
app.post("/coach/weekly", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!coach.coachConfigured()) return reply.code(503).send({ error: "Koç raporu yakında." });
  if (aiRateLimited(userId)) return reply.code(429).send({ error: "Çok hızlı gidiyorsun — birkaç saniye bekle." });
  const { profile, stats, behaviour } = req.body || {};
  // Rakamlar olduğu gibi veritabanına yazılıyor, hepsi modele gidiyor: boyut sınırı.
  if (JSON.stringify({ profile, stats, behaviour }).length > KOC_GOVDE_SINIRI) return reply.code(413).send({ error: "istek çok büyük" });
  // Aynı anda tek üretim: paralel istekler önbelleği ıskalayıp her biri ayrı rapor ürettiriyordu.
  if (raporUretiliyor.has(userId)) return reply.code(429).send({ error: "Raporun hazırlanıyor, birazdan tekrar bak." });
  raporUretiliyor.add(userId);
  try {
    // Kademe SUNUCUDAN okunuyor, istemciden gelen bir bayraktan değil: rapor
    // sıklığı artık buna bağlı ve istemcinin söylediğine güvenmek onu bedava
    // haftalık rapora çevirirdi.
    const premium = await isPremium(userId);
    const out = await coach.getOrCreateReport(userId, { profile, stats, behaviour, premium, uretebilir: () => aiquota.underAiCap(userId) });
    // Kota SADECE gerçekten üretim yapıldıysa harcanır. Önbellekten dönen rapor
    // hiçbir YZ çağrısı yapmıyor; onu da saymak kullanıcıyı kendi raporuna
    // bakmaktan caydırırdı.
    // `out.report` yoksa hiç üretim yapılmadı (yeni kullanıcı, arkasında
    // tamamlanmış hafta yok) — kota harcamak yanlış olurdu.
    if (!out.cached && out.report) aiquota.bumpAi(userId);
    if (out.kota) return reply.code(429).send({ error: "Bugünlük YZ hakkın doldu, yarın tekrar dene." });
    return out;
  } catch (e) {
    return yzHatasi(reply, e, app.log);
  } finally {
    raporUretiliyor.delete(userId);
  }
});

// GRAMER DERSİ UCU SİLİNDİ — gramer artık YZ ile üretilmiyor.
//
// Dersler istemcide, elle yazılmış içerik olarak duruyor (app/src/data/
// grammar.a1.js ve grammar.a2.js: 54 konu, kural + fark adımı + alıştırma).
// Bu uç, gramerin YZ'ye sorulduğu dönemden kalmıştı ve UZUN SÜREDİR ÖLÜYDÜ:
// onu çağıran ekran hiçbir yığında kayıtlı değildi, istemcideki api.grammarLesson
// da çağrılmıyordu. Üstelik yalnızca eski 6 konuyu tanıyordu; bugünkü 54
// konudan biri gelseydi "bilinmeyen konu" ile 400 dönerdi.
//
// SİLİNMESİNİN SEBEBİ ZARARSIZ OLMAMASI: üzerinde premiumKapisi("Gramer
// dersleri") duruyordu ve koda bakan biri —bu satırları yazan dahil— gramerin
// premium olduğu sonucuna varıyordu. Ölü kod yer kaplamıyor, YANLIŞ HARİTA
// veriyor. Gramer ücretsiz ve öyle kalıyor.

// KOÇ SOHBETİ — kısa, hedef odaklı, EYLEMLE biten.
// Serbest sohbet değil: koç 3-5 mesajda kullanıcıyı somut bir işe yönlendirir.
// Cevap eylem butonları taşır; iş sohbetin içinden başlar.
app.post("/coach/chat", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!coach.coachConfigured()) return reply.code(503).send({ error: "Koç yakında." });
  // BAYRAĞIN SUNUCU EŞİ. İstemcide KOC_SOHBETI_ACIK=false ama uç açıktı: curl +
  // gerçek hesapla en pahalı kalem kota tavanına kadar harcanabiliyordu.
  if (process.env.COACH_CHAT_OPEN !== "1") return reply.code(404).send({ error: "Koç sohbeti henüz açık değil." });
  if (await premiumKapisi(userId, reply, "Kişisel koç")) return;
  if (aiRateLimited(userId)) return reply.code(429).send({ error: "Çok hızlı gidiyorsun — birkaç saniye bekle." });
  if (!aiquota.underAiCap(userId)) return reply.code(429).send({ error: "Bugünlük YZ hakkın doldu, yarın tekrar dene." });
  aiquota.bumpAi(userId);
  const { profile, behaviour, text } = req.body || {};
  // Plan alanları isteme giriyor; sınırsız serbest metindi. Kısa ve sayılı.
  const planRaw = req.body?.plan;
  const plan = planRaw && typeof planRaw === "object" ? {
    goal: String(planRaw.goal || "").slice(0, 80), deadline: String(planRaw.deadline || "").slice(0, 40),
    focus: String(planRaw.focus || "").slice(0, 80),
    steps: (Array.isArray(planRaw.steps) ? planRaw.steps : []).slice(0, 5).map((s) => ({ kind: String(s?.kind || "").slice(0, 30), done: !!s?.done })),
  } : null;
  try {
    // GEÇMİŞ SUNUCUDAN. İstemci artık kendi geçmişini taşımıyor — yalnızca yeni
    // mesajını gönderiyor. Böylece sohbet ekran kapanınca kaybolmuyor, ikinci
    // cihazda da sürüyor, ve kalitesi görülebiliyor.
    const { messages, updatedAt, notes, noteMark } = await coach.loadChat(userId);
    // Zaman damgası TAŞINIYOR: aşama hesabı oturuma göre yapılıyor ve oturum
    // sınırını bulmak için mesajların ne zaman yazıldığını bilmek gerekiyor.
    const gecmis = messages.map((m) => ({ mine: m.m === 1, text: m.t, at: m.at }));
    const yeni = String(text || "").slice(0, 1000).trim();
    if (yeni) gecmis.push({ mine: true, text: yeni });

    const gapDays = updatedAt ? Math.floor((Date.now() - new Date(updatedAt).getTime()) / 86400000) : null;
    const out = await coach.coachReply({ profile, behaviour, plan, history: gecmis, first: !messages.length, gapDays, notes });

    // Kullanıcının mesajı + koçun cevabı kalıcıya. Hata YUTULMAZ değil ama
    // isteği düşürmez: kaydedilemeyen mesaj hatırlanmaz, cevap yine gider.
    const kayit = messages.slice();
    if (yeni) kayit.push({ m: 1, t: yeni, at: new Date().toISOString() });
    if (out.reply) kayit.push({ m: 0, t: out.reply, at: new Date().toISOString() });
    await coach.saveChat(userId, kayit);

    // KOÇUN NOTLARI — cevabı BEKLETMEDEN, arka planda. Kullanıcı koçun cevabını
    // beklerken bir de not üretimini beklememeli; not bu turda değil bir
    // sonrakinde işe yarayacak zaten. Yeterli yeni mesaj birikince tetiklenir.
    if (coach.notesDue(kayit.length, noteMark)) {
      coach.updateNotes({ notes, history: gecmis.concat(out.reply ? [{ mine: false, text: out.reply }] : []) })
        .then((n) => (n ? coach.saveNotes(userId, n, kayit.length) : null))
        .catch(() => {});   // not üretimi başarısız olsa da sohbet etkilenmez
    }

    return { ...out, history: gecmis.concat(out.reply ? [{ mine: false, text: out.reply }] : []) };
  } catch (e) {
    return yzHatasi(reply, e, app.log);
  }
});

// Koç sohbet geçmişi — ekran açılışında yüklenir.
// AYRI UÇ: /coach/chat'i boş metinle çağırmak her açılışta yeni bir YZ cevabı
// üretirdi (hem maliyet hem "koç kendi kendine konuşuyor" hissi).
app.get("/coach/history", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const { messages } = await coach.loadChat(userId);
  return { history: messages.map((m) => ({ mine: m.m === 1, text: m.t, at: m.at || null })) };
});

// Haftalık lig: kullanıcının haftalık XP'sini bildir, pod sıralamasını al
app.post("/league/sync", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const { name, weeklyXp, level } = req.body || {};
  return league.sync({ userId, name: temizAd(name), weeklyXp: Math.max(0, Math.min(100000, Number(weeklyXp) || 0)), level: seviye(level) });
});

// Sesli tur odası: sıra gelen konuşan klibini yükler → herkese oynatılır, sıra döner
app.post("/voiceroom/clip", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const roomName = req.query?.room;
  const room = getRoom(roomName);
  if (!room || room.mode !== "voice") return reply.code(404).send({ error: "oda bulunamadı" });
  if (!room.members.some((m) => m.userId === userId)) return reply.code(403).send({ error: "erişim yok" });
  const buf = req.body;
  if (!buf || !buf.length) return reply.code(400).send({ error: "ses verisi yok" });
  // SIRA KONTROLÜ SAKLAMADAN ÖNCE. Eskiden klip önce belleğe alınıyor, sonra
  // "sıra sende değil" deniyordu; 2 MB'lık gövdeler 30 dk bellekte kalıyordu.
  if (buf.length > 512 * 1024) return reply.code(413).send({ error: "klip çok büyük" });
  if (perUserLimited("clip", userId, 10)) return reply.code(429).send({ error: "çok sık" });
  const vr = voiceroom.getVoiceRoom(roomName);
  if (!vr || voiceroom.currentSpeaker(vr) !== userId) return reply.code(409).send({ error: "sıra sende değil" });
  const clipId = voiceroom.putClip(buf, req.headers["content-type"] || "audio/m4a", roomName);
  const durationMs = Math.max(500, Math.min(30000, parseInt(req.headers["x-duration-ms"] || "3000", 10) || 3000));
  const r = voiceroom.onClip(vr, userId, clipId, durationMs);
  if (r.error) return reply.code(409).send({ error: r.error });
  return { ok: true, clipId };
});

// Klibi indir (oynatmak için) — kısa ömürlü, tahmin edilemez id.
// GÜVENLİK: yalnız klibin ait olduğu odanın üyesi indirebilir (ses kaydı mahremiyeti).
// İstemci token'ı query ile geçer (?token= / ?userId=) → onRequest hook doğrular.
app.get("/voiceroom/clip/:id", async (req, reply) => {
  const c = voiceroom.getClip(req.params.id);
  if (!c) return reply.code(404).send({ error: "klip bulunamadı" });
  if (c.room) {
    const userId = getUserId(req);
    const room = getRoom(c.room);
    if (!userId || !room || !room.members.some((m) => m.userId === userId)) {
      return reply.code(403).send({ error: "erişim yok" });
    }
  }
  reply.header("content-type", c.contentType);
  reply.header("cache-control", "no-store");
  return reply.send(c.buf);
});

// Kuyruğa katıl
app.post("/matchmaking/join", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const { name, level, mode, pool } = req.body || {};
  // Yaş, gövdeden DEĞİL veritabanından okunur (bkz. entitlements.isAgeConfirmed).
  if (!(await isAgeConfirmed(userId))) return reply.code(403).send({ error: AGE_ERR });
  return mm.join({ userId, name: temizAd(name), level: seviye(level), mode, pool: havuz(pool) });
});

// Durum
app.get("/matchmaking/status", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  return mm.status(userId);
});

// Kuyruktan ayrıl
app.post("/matchmaking/leave", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  mm.leave(userId);
  return { ok: true };
});

// LiveKit token (oda üyeliği + freemium kota doğrulanır)
app.post("/token", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const { name, roomName } = req.body || {};
  if (!roomName) return reply.code(400).send({ error: "roomName gerekli" });
  const room = getRoom(roomName);
  if (!room) return reply.code(404).send({ error: "oda bulunamadı" });
  if (!room.members.some((m) => m.userId === userId)) return reply.code(403).send({ error: "bu odaya erişim yok" });

  // Freemium: ücretsiz kullanıcı günlük oda limitine takılır
  const premium = await isPremium(userId);
  if (!premium && !canEnterRoom(userId)) {
    return reply.code(402).send({ error: "limit", message: `Ücretsiz planda günde ${freeDailyLimit()} oda. Premium ile sınırsız.`, upgrade: true });
  }

  try {
    const out = await mintToken({ identity: userId, name, roomName });
    if (!premium) recordRoomEntry(userId);
    return out;
  } catch (e) {
    return reply.code(500).send({ error: String(e.message || e) });
  }
});

// Odadan ayrıl
app.post("/rooms/leave", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  leaveRoom(userId);
  return { ok: true };
});

// Bildir (eşik aşılırsa kullanıcı odadan çıkarılır)
app.post("/report", async (req, reply) => {
  const reporterId = getUserId(req);
  if (!reporterId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const { targetId } = req.body || {};
  if (!UUID_RE.test(String(targetId || ""))) return reply.code(400).send({ error: "targetId gerekli" });
  if (perUserLimited("report", reporterId, 10)) return reply.code(429).send({ error: "çok sık" });
  const roomName = String(req.body?.roomName || "").slice(0, 64) || null;
  const reason = String(req.body?.reason || "").slice(0, 300);
  const count = mod.report({ reporterId, targetId, roomName, reason });
  app.log.warn({ reporterId, targetId, roomName }, "report");   // sebep metni loga yazılmaz

  // Otomatik moderasyon: aynı odada birden çok kişi bildirdiyse çıkar
  if (roomName && mod.shouldEject(roomName, targetId)) {
    leaveRoom(targetId);
    mod.clearRoomReports(roomName, targetId);
    sockets.push(targetId, { type: "ejected", reason: "topluluk kurallarının ihlali bildirildi" });
    app.log.warn({ targetId, roomName }, "auto-eject");
  }
  return { ok: true, count };
});

// Engelle
app.post("/block", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const { targetId } = req.body || {};
  if (!UUID_RE.test(String(targetId || ""))) return reply.code(400).send({ error: "targetId gerekli" });
  mod.block(userId, targetId);
  return { ok: true };
});

// Kullanıcının yetkisi (istemci paywall/limit gösterimi için)
app.get("/me/entitlement", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const premium = await isPremium(userId);
  return { premium, roomsUsedToday: roomsUsedToday(userId), freeDailyLimit: freeDailyLimit() };
});

// Kendi odanı kur (eşleştirme beklemeden), davet kodu al.
// Ücretsiz kullanıcı günde freeDailyLimit() oda kurabilir; premium sınırsız → arkadaşla oynama herkese açık.
app.post("/rooms/create", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!(await isAgeConfirmed(userId))) return reply.code(403).send({ error: AGE_ERR });
  const premium = await isPremium(userId);
  if (!premium && !canEnterRoom(userId)) {
    return reply.code(402).send({ error: "limit", message: `Ücretsiz planda günde ${freeDailyLimit()} oda kurabilirsin. Premium ile sınırsız.`, upgrade: true });
  }
  const { level: lvRaw, name: nameRaw, mode, pool: poolRaw } = req.body || {};
  const level = seviye(lvRaw), name = temizAd(nameRaw), pool = havuz(poolRaw);
  const topic = pickTopic(level);
  // Oda kurulunca ORTAK kelime YOK (arkadaş henüz gelmedi) → focusWords boş.
  // Kuran kişinin havuzunu sakla; arkadaş katılınca kesişim hesaplanır.
  const room = createHostedRoom({ host: { userId, name }, level, topic, mode, focusWords: [] });
  room.hostPool = [...new Set(pool.filter(Boolean).map((x) => String(x).toLowerCase()))];
  // Oyun modu: ızgara kelimeleri için havuz listesi (kuran + katılanların havuzları)
  room.memberPools = [{ userId, name, pool }];
  if (!premium) recordRoomEntry(userId);   // ücretsiz günlük oda sayacı
  return { room: { name: room.name, level: room.level, mode: room.mode, topic: room.topic, focusWords: [], code: room.code, members: room.members.map(m => ({ name: m.name })), size: room.members.length } };
});

// AI konuşma partneri odası (AÇIK): kullanıcının seçtiği kelimelerle AI sohbet başlatır.
const AI_BOT_NAMES = ["Alex", "Emma", "Leo", "Mia", "Sam", "Nora", "Kai", "Lucy"];
app.post("/rooms/ai", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!chatAI.chatConfigured()) return reply.code(503).send({ error: "AI sohbet yakında etkinleşecek." });
  // Senaryo provası da premium. Oda AÇILDIKTAN sonra her mesaj ayrı bir YZ
  // çağrısı; ücretsiz tarafta en kolay kaçak maliyet kalemi burasıydı.
  if (await premiumKapisi(userId, reply, "Senaryo provası")) return;
  if (aiRateLimited(userId)) return reply.code(429).send({ error: "Çok hızlı gidiyorsun — birkaç saniye bekle." });
  if (!aiquota.underAiCap(userId)) return reply.code(429).send({ error: "Bugünlük AI hakkın doldu, yarın tekrar dene." });
  aiquota.bumpAi(userId);
  const { level: lvRaw, name: nameRaw, words, mode, scenario, topic } = req.body || {};
  const level = seviye(lvRaw), name = temizAd(nameRaw);
  const focusWords = kelimeListesi(words, 4);
  // MOD/SENARYO/KONU İSTEMCİDEN GELİR AMA DOĞRUDAN İSTEME GİRMEZ.
  // chat_ai.js bunları BİLİNEN id listesiyle eşleştirir; eşleşmeyen değer sessizce
  // varsayılana düşer. İstemciden gelen serbest metnin YZ istemine sızması, istem
  // enjeksiyonunun en klasik yoludur — kapıyı burada kapatıyoruz.
  const ctx = chatAI.resolveMode({ mode, scenario, topic });
  const botName = AI_BOT_NAMES[Math.floor(Math.random() * AI_BOT_NAMES.length)];
  const room = createAiRoom({ user: { userId, name: name || "Sen" }, level: level || "B1", focusWords, botName });
  room.aiCtx = ctx;   // sonraki cevaplar da aynı modda kalsın
  room.senaryoDone = [];   // provada tamamlanan görevler; her turda büyür, küçülmez
  let opener = "";
  try { opener = await chatAI.generateOpener(focusWords, level || "B1", botName, ctx); }
  catch (_) { opener = chatAI.fallbackOpener(focusWords, botName); }
  room.aiHistory = opener ? [{ mine: false, text: opener }] : [];
  return {
    room: { name: room.name, level: room.level, mode: "text", focusWords: room.focusWords, ai: { name: botName }, members: [{ name: name || "Sen" }], size: 1 },
    opener: opener ? { name: botName, text: opener } : null,
  };
});

// Sohbet sonrası ders özeti (AI): kullanılan hedef kelimeler + düzeltmeler + övgü
app.post("/chat/recap", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!chatAI.chatConfigured()) return { recap: null };
  const { messages, words, level, tasks } = req.body || {};
  const msgs = Array.isArray(messages) ? messages.slice(-20) : [];
  if (!msgs.some((m) => m && m.mine)) return { recap: null }; // öğrenci hiç yazmamış
  if (aiRateLimited(userId)) return reply.code(429).send({ error: "Çok hızlı gidiyorsun — birkaç saniye bekle." });
  if (!aiquota.underAiCap(userId)) return { recap: null };    // günlük AI kotası doldu → sessizce geç
  aiquota.bumpAi(userId);
  try {
    const recap = await chatAI.generateRecap(msgs, kelimeListesi(words, 12), seviye(level), Array.isArray(tasks) ? tasks.slice(0, 10) : []);
    return { recap };
  } catch (e) {
    return { recap: null }; // özet üretilemedi → çıkışı bloklama, sessizce geç
  }
});

// Davet koduyla odaya katıl (ücretsiz kullanıcılar da katılabilir)
app.post("/rooms/join", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!(await isAgeConfirmed(userId))) return reply.code(403).send({ error: AGE_ERR });
  const { code, name: nameRaw, pool: poolRaw } = req.body || {};
  const name = temizAd(nameRaw), pool = havuz(poolRaw);
  if (!code) return reply.code(400).send({ error: "code gerekli" });
  const room = getRoomByCode(code);
  if (!room) return reply.code(404).send({ error: "oda bulunamadı veya kapandı" });
  const res = addMember(room, { userId, name });
  if (!res.ok) return reply.code(409).send({ error: res.reason });
  // Arkadaş katıldı → GERÇEK ortak kelimeleri hesapla (kuran havuzu ∩ katılan havuzu)
  const joinPool = new Set(pool.filter(Boolean).map((x) => String(x).toLowerCase()));
  const common = (room.hostPool || []).filter((w) => joinPool.has(w)).slice(0, 12);
  room.focusWords = common;
  // Oyun modu: katılanın havuzunu da ızgara için ekle
  if (room.mode === "game") { room.memberPools = room.memberPools || []; room.memberPools.push({ userId, name, pool }); }
  // Kuran kişiye WS ile bildir: ortak kelimeler + arkadaş katıldı → aktiviteye başla
  const cr = { name: room.name, level: room.level, mode: room.mode, topic: room.topic, focusWords: common, code: room.code, members: room.members.map(m => ({ name: m.name })), size: room.members.length };
  for (const m of room.members) {
    sockets.push(m.userId, { type: "room_focus", focusWords: common });
    if (m.userId !== userId) sockets.push(m.userId, { type: "room_start", room: cr }); // lobby'deki kurana
  }
  return { room: cr };
});

// ── 👥 Arkadaş sistemi (basit kodla-ekle; onay yok) ──────────────────
function genFriendCode() {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // karışan harfler (I/O/0/1) yok
  let s = ""; for (let i = 0; i < 6; i++) s += A[Math.floor(Math.random() * A.length)];
  return s;
}

// Kalıcı arkadaş kodunu al/oluştur (+ görünen adı güncelle)
app.post("/friends/code", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return reply.code(503).send({ error: "Arkadaş sistemi yakında." });
  const name = String(req.body?.name || "").slice(0, 40);
  const { data: ex } = await db.from("friend_codes").select("code").eq("user_id", userId).maybeSingle();
  if (ex?.code) { await db.from("friend_codes").update({ name }).eq("user_id", userId); return { code: ex.code, name }; }
  let code;
  for (let i = 0; i < 8; i++) {
    code = genFriendCode();
    const { data: taken } = await db.from("friend_codes").select("user_id").eq("code", code).maybeSingle();
    if (!taken) break;
  }
  await db.from("friend_codes").insert({ user_id: userId, code, name });
  return { code, name };
});

// Kullanıcı adı müsait mi? + müsait ÖNERİLER.
//
// NEDEN SUNUCUDA: profiles tablosunda RLS `auth.uid() = id` — istemci başkasının
// satırını okuyamaz, dolayısıyla "alınmış mı" sorusunu cevaplayamaz (her zaman
// "boş" görünür). Sunucu service-role ile RLS'i aştığı için doğru cevabı burası verir.
//
// Gerçek kullanıcı şikâyeti: 4 adımlık profil sihirbazını doldurup EN SONDA
// "kullanıcı adı alınmış" hatası alıyor ve başa atılıyordu. Artık daha ilk adımda
// öğreniyor ve önerilen boş adlardan birine tek dokunuşla geçebiliyor.
app.get("/profile/username-check", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const raw = String(req.query?.u || "").trim();
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(raw)) {
    return { available: false, invalid: true, suggestions: [] };
  }
  const db = supa();
  if (!db) return { available: true, suggestions: [] };   // DB yoksa engelleme

  const lower = raw.toLowerCase();
  // Aday havuzu: istenen ad + sayılı/eklemeli varyantlar. Tek sorguda kontrol edilir.
  const cands = [raw];
  for (let i = 1; i <= 3; i++) cands.push(`${raw}${Math.floor(Math.random() * 90) + 10}`);
  cands.push(`${raw}_${new Date().getFullYear() % 100}`);
  cands.push(`${raw}_tr`);

  const { data } = await db.from("profiles").select("id, username").in("username", cands);
  const takenSet = new Set((data || []).map((r) => String(r.username || "").toLowerCase()));
  // Kendi adın "alınmış" sayılmaz (profilini güncelliyor olabilirsin)
  const mine = (data || []).find((r) => r.id === userId);
  if (mine && String(mine.username || "").toLowerCase() === lower) takenSet.delete(lower);

  const available = !takenSet.has(lower);
  const suggestions = available ? [] : cands.slice(1).filter((c) => !takenSet.has(c.toLowerCase())).slice(0, 3);
  return { available, suggestions };
});

// Kodla arkadaş ekle (çift yönlü yazılır)
app.post("/friends/add", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return reply.code(503).send({ error: "Arkadaş sistemi yakında." });
  const code = String(req.body?.code || "").trim().toUpperCase();
  if (!code) return reply.code(400).send({ error: "kod gerekli" });
  const { data: fc } = await db.from("friend_codes").select("user_id, name").eq("code", code).maybeSingle();
  if (!fc) return reply.code(404).send({ error: "Bu kod bulunamadı." });
  if (fc.user_id === userId) return reply.code(400).send({ error: "Kendini ekleyemezsin 🙂" });
  if (mod.areBlocked(userId, fc.user_id)) return reply.code(403).send({ error: "Bu kullanıcıyla bağlantı kurulamıyor." });
  await db.from("friendships").upsert([
    { user_id: userId, friend_id: fc.user_id },
    { user_id: fc.user_id, friend_id: userId },
  ], { onConflict: "user_id,friend_id", ignoreDuplicates: true });
  return { friend: { id: fc.user_id, name: fc.name || "Arkadaş" } };
});

// ── Arkadaşlık İSTEĞİ (kullanıcı adı + onay) ──────────────────────────
// Kullanıcı adıyla istek gönder. Karşı taraf zaten sana istek attıysa OTOMATİK kabul.
app.post("/friends/request", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return reply.code(503).send({ error: "Arkadaş sistemi yakında." });
  const uname = String(req.body?.username || "").trim();
  // Yalnız gerçek kullanıcı adı biçimi: PostgREST ilike'ta "*" da joker sayılır,
  // kaçış listesinde yoktu → desenle var/yok yoklaması yapılabiliyordu.
  if (!/^[A-Za-z0-9_]{3,20}$/.test(uname)) return reply.code(400).send({ error: "Kullanıcı adı gerekli." });
  // ilike ile büyük/küçük harf duyarsız; LIKE joker karakterlerini (% _ \) escape et.
  const esc = uname.replace(/([\\%_])/g, "\\$1");
  const { data: target } = await db.from("profiles").select("id,username,name").ilike("username", esc).maybeSingle();
  if (!target) return reply.code(404).send({ error: "Bu kullanıcı adı bulunamadı." });
  if (target.id === userId) return reply.code(400).send({ error: "Kendine istek gönderemezsin 🙂" });
  if (mod.areBlocked(userId, target.id)) return reply.code(403).send({ error: "Bu kullanıcıyla bağlantı kurulamıyor." });
  const { data: already } = await db.from("friendships").select("friend_id").eq("user_id", userId).eq("friend_id", target.id).maybeSingle();
  if (already) return reply.code(400).send({ error: "Zaten arkadaşsınız." });
  // Karşı taraf zaten sana istek attıysa → çift yönlü arkadaşlık + istekleri temizle
  const { data: reverse } = await db.from("friend_requests").select("id").eq("from_user", target.id).eq("to_user", userId).maybeSingle();
  if (reverse) {
    await db.from("friendships").upsert([
      { user_id: userId, friend_id: target.id },
      { user_id: target.id, friend_id: userId },
    ], { onConflict: "user_id,friend_id", ignoreDuplicates: true });
    await db.from("friend_requests").delete().eq("from_user", target.id).eq("to_user", userId);
    await db.from("friend_requests").delete().eq("from_user", userId).eq("to_user", target.id);
    return { accepted: true, friend: { id: target.id, name: target.name || target.username } };
  }
  await db.from("friend_requests").upsert({ from_user: userId, to_user: target.id }, { onConflict: "from_user,to_user", ignoreDuplicates: true });
  // Karşı tarafa push: "X sana arkadaşlık isteği gönderdi" (fire-and-forget)
  const { data: mp } = await db.from("profiles").select("name, username").eq("id", userId).maybeSingle();
  const myName = mp?.name || mp?.username || "Biri";
  sendPush(target.id, { title: "👋 Yeni arkadaşlık isteği", body: `${myName} sana arkadaşlık isteği gönderdi.`, data: { screen: "ChatTab" } });
  return { requested: true, to: { name: target.name || target.username } };
});

// Gelen (bekleyen) arkadaşlık istekleri
app.get("/friends/requests", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return { requests: [] };
  const { data: rows } = await db.from("friend_requests").select("from_user, created_at")
    .eq("to_user", userId).order("created_at", { ascending: false }).limit(50);
  const ids = (rows || []).map((r) => r.from_user);
  if (!ids.length) return { requests: [] };
  const { data: profs } = await db.from("profiles").select("id, name, username").in("id", ids);
  const byId = Object.fromEntries((profs || []).map((p) => [p.id, p]));
  return { requests: ids.map((id) => ({ id, name: byId[id]?.name || byId[id]?.username || "Kullanıcı" })) };
});

// İsteği kabul et → çift yönlü arkadaşlık
app.post("/friends/requests/accept", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return reply.code(503).send({ error: "Arkadaş sistemi yakında." });
  const fromId = String(req.body?.fromId || "");
  if (!fromId) return reply.code(400).send({ error: "fromId gerekli" });
  const { data: reqRow } = await db.from("friend_requests").select("id").eq("from_user", fromId).eq("to_user", userId).maybeSingle();
  if (!reqRow) return reply.code(404).send({ error: "İstek bulunamadı (geri çekilmiş olabilir)." });
  if (mod.areBlocked(userId, fromId)) return reply.code(403).send({ error: "Bu kullanıcıyla bağlantı kurulamıyor." });
  await db.from("friendships").upsert([
    { user_id: userId, friend_id: fromId },
    { user_id: fromId, friend_id: userId },
  ], { onConflict: "user_id,friend_id", ignoreDuplicates: true });
  await db.from("friend_requests").delete().eq("from_user", fromId).eq("to_user", userId);
  await db.from("friend_requests").delete().eq("from_user", userId).eq("to_user", fromId);
  const { data: p } = await db.from("profiles").select("name, username").eq("id", fromId).maybeSingle();
  // İsteği gönderene push: "X isteğini kabul etti"
  const { data: mp2 } = await db.from("profiles").select("name, username").eq("id", userId).maybeSingle();
  const myName2 = mp2?.name || mp2?.username || "Arkadaşın";
  sendPush(fromId, { title: "✅ Arkadaşlık kabul edildi", body: `${myName2} arkadaşlık isteğini kabul etti.`, data: { screen: "ChatTab" } });
  return { friend: { id: fromId, name: p?.name || p?.username || "Arkadaş" } };
});

// İsteği reddet (ya da gönderdiğin isteği geri çek)
app.post("/friends/requests/reject", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return { ok: true };
  const fromId = String(req.body?.fromId || "");
  if (fromId) {
    await db.from("friend_requests").delete().eq("from_user", fromId).eq("to_user", userId);   // gelen isteği reddet
    await db.from("friend_requests").delete().eq("from_user", userId).eq("to_user", fromId);   // gönderdiğini geri çek
  }
  return { ok: true };
});

// ── Push token kaydı (Expo Push) ──────────────────────────────────────
app.post("/push/register", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const token = String(req.body?.token || "").trim();
  if (!/^ExponentPushToken\[[\w-]{1,100}\]$/.test(token)) return reply.code(400).send({ error: "geçersiz token" });
  if (perUserLimited("push-gun", userId, 20, 24 * 60 * 60 * 1000)) return reply.code(429).send({ error: "çok sık" });
  const db = supa();
  if (!db) return { ok: true };
  await db.from("push_tokens").upsert({ user_id: userId, token, updated_at: new Date().toISOString() }, { onConflict: "user_id,token" });
  return { ok: true };
});

// ── Anonim geri dönüş sayacı (db/28) ──────────────────────────────────────────
// Kimliksiz, rızasız, KİMLİK TAŞIMAYAN sayaç: gövde yalnız {k,g,p} + bağlantı etiketi s (bkz. anonimsayac.js).
// logLevel "silent": Fastify'ın istek günlüğü remoteAddress (IP) yazıyor; bu uçta ne IP
// ne gövde loga girmemeli. Hatada da hiçbir şey loglanmaz. Gövde sınırı 256 bayt.
// IP başına günde 3. Operatör NAT'ında aynı IP'yi paylaşanlar
// eksik sayılır; oranlar (D1/D7) yine de yaklaşık doğru kalır.
const SAYAC_IP_GUNLUK = 200;   // operatör NAT: yüzlerce telefon tek IP arkasında; düşük tavan saymayı bozar, şişirme riski yalnız sayıyı etkiler
app.post("/sayac", { bodyLimit: 256, logLevel: "silent" }, async (req, reply) => {
  const v = sayacDogrula(req.body);
  if (!v) return reply.code(400).send({ error: "geçersiz" });
  if (perUserLimited("sayac", req.ip, SAYAC_IP_GUNLUK, 86400000)) return reply.code(429).send({ error: "çok fazla" });
  const db = supa();
  if (db) {
    try {
      const { error } = await db.rpc("anonim_sayac_artir", { p_kurulum_gunu: v.k, p_gun_farki: v.g, p_platform: v.p });
      if (error) return reply.code(503).send({ error: "geçici hata" });
    } catch (_) { return reply.code(503).send({ error: "geçici hata" }); }
    // Kaynak kırılımı AYRI tabloda (db/31), kurulum günü olmadan. Yazılamazsa ana sayaç bozulmaz.
    if (v.s) { try { await db.rpc("anonim_kaynak_artir", { p_kaynak: v.s, p_gun_farki: v.g, p_platform: v.p }); } catch (_) {} }
  }
  return reply.code(204).send();
});

// ── İstemci çökme/hata raporu (hafif crash reporting — Sentry'ye kadar sunucu logu) ──
// KİMLİKLİ ve kullanıcı başına sınırlı: kimliksizken her istek 2,5 KB log
// yazıyordu — tek IP Render log kotasını doldurup gerçek hataları gömebilirdi.
app.post("/client-error", async (req, reply) => {
  // MİSAFİR DE RAPORLAYABİLİR (29 Eyl 2026). Eskiden kimliksiz istek 401 alıyordu;
  // kullanıcıların çoğu hesapsız başladığı için çökmelerin çoğu hiç görünmüyordu
  // (Sentry de kapalı). Misafirde sınır IP başına ve daha sıkı; kayıtta kimlik yok.
  const userId = getUserId(req);
  const anahtar = userId || `misafir:${req.ip}`;
  if (perUserLimited("client-error", anahtar, userId ? CLIENT_ERROR_MAX : Math.min(CLIENT_ERROR_MAX, 10))) return reply.code(429).send({ error: "çok fazla rapor" });
  const { message, stack, screen, version } = req.body || {};
  app.log.error({
    userId: userId || null, misafir: !userId, screen: String(screen || "").slice(0, 60), version: String(version || "").slice(0, 20),
    message: String(message || "").slice(0, 500), stack: String(stack || "").slice(0, 1000),
  }, "client-error");
  return { ok: true };
});

// Aktiflik nabzı: kullanıcının ilerleme özetini yaz (arkadaşların "aktiflik" görünümü için).
// last_active her çağrıda now() olur → çevrimiçi/son görülme buradan hesaplanır.
app.post("/me/activity", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return { ok: false };
  const b = req.body || {};
  const clamp = (v, max) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
  const nowIso = new Date().toISOString();
  await db.from("user_stats").upsert({
    user_id: userId,
    last_active: nowIso,
    streak: clamp(b.streak, 100000),
    xp: clamp(b.xp, 1e9),
    learned: clamp(b.learned, 1e6),
    updated_at: nowIso,
  }, { onConflict: "user_id" });
  return { ok: true };
});

// Arkadaş listesi (adları + aktiflik: son görülme, seri, XP, öğrenilen kelime)
app.get("/friends", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return { friends: [] };
  const { data: rows } = await db.from("friendships").select("friend_id").eq("user_id", userId);
  const ids = (rows || []).map(r => r.friend_id);
  if (!ids.length) return { friends: [] };
  // İsim kaynağı: profiles (name → username). Kullanıcı adı zaten benzersiz ve her hesapta var.
  // avatar: kullanıcının seçtiği emoji (bkz. db/11_avatar.sql). Sütun henüz eklenmemişse
  // sorgu hata verir → avatarsız sürüme düşülür, arkadaş listesi yine çalışır.
  let profs = null;
  try {
    const r = await db.from("profiles").select("id, name, username, avatar").in("id", ids);
    if (!r.error) profs = r.data;
  } catch (_) {}
  if (!profs) {
    const r2 = await db.from("profiles").select("id, name, username").in("id", ids);
    profs = r2.data;
  }
  const byId = Object.fromEntries((profs || []).map(p => [p.id, p]));
  // Aktiflik özeti (service-role → arkadaşların satırlarını okuyabiliriz)
  const { data: stats } = await db.from("user_stats").select("user_id, last_active, streak, xp, learned").in("user_id", ids);
  const statById = Object.fromEntries((stats || []).map(s => [s.user_id, s]));
  const friends = ids.map(id => {
    const st = statById[id] || {};
    return {
      id,
      name: byId[id]?.name || byId[id]?.username || "Arkadaş",
      avatar: byId[id]?.avatar || null,
      lastActive: st.last_active || null,
      streak: st.streak || 0,
      xp: st.xp || 0,
      learned: st.learned || 0,
    };
  });
  // En son aktif olan üstte
  friends.sort((a, b) => (Date.parse(b.lastActive) || 0) - (Date.parse(a.lastActive) || 0));
  return { friends };
});

// Arkadaşı çıkar (çift yönlü)
app.post("/friends/remove", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return reply.code(503).send({ error: "yok" });
  const fid = String(req.body?.friendId || "");
  if (!fid) return reply.code(400).send({ error: "friendId gerekli" });
  await db.from("friendships").delete().eq("user_id", userId).eq("friend_id", fid);
  await db.from("friendships").delete().eq("user_id", fid).eq("friend_id", userId);
  return { ok: true };
});

// Arkadaşı engelle: arkadaşlığı sil + kalıcı engel (davet/ekleme/eşleşme kapanır)
app.post("/friends/block", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const fid = String(req.body?.friendId || "");
  if (!fid) return reply.code(400).send({ error: "friendId gerekli" });
  mod.block(userId, fid);   // kalıcı engel (bellek + blocks tablosu) — areBlocked her yerde kontrol eder
  const db = supa();
  if (db) {
    await db.from("friendships").delete().eq("user_id", userId).eq("friend_id", fid);
    await db.from("friendships").delete().eq("user_id", fid).eq("friend_id", userId);
  }
  return { ok: true };
});

// Arkadaşı odaya davet et: oda kur + davet kaydı (karşı taraf Sosyal'de görür)
app.post("/friends/invite", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  if (!(await isAgeConfirmed(userId))) return reply.code(403).send({ error: AGE_ERR });
  const db = supa();
  if (!db) return reply.code(503).send({ error: "Arkadaş sistemi yakında." });
  const { friendId, name: nameRaw, level, mode } = req.body || {};
  const name = temizAd(nameRaw);
  if (!friendId) return reply.code(400).send({ error: "friendId gerekli" });
  if (mod.areBlocked(userId, friendId)) return reply.code(403).send({ error: "Bu kullanıcıya davet gönderilemez." });
  // YETKİ: sadece gerçek arkadaşa davet gönderilebilir (rastgele userId'lere davet spam'i engellenir).
  const { data: fr } = await db.from("friendships").select("friend_id").eq("user_id", userId).eq("friend_id", String(friendId)).maybeSingle();
  if (!fr) return reply.code(403).send({ error: "Sadece arkadaş listendekilere davet gönderebilirsin." });
  const m = mode === "voice" ? "voice" : "text";
  const topic = pickTopic(level || "B1");
  const room = createHostedRoom({ host: { userId, name: name || "Arkadaşın" }, level: level || "B1", topic, mode: m, focusWords: [] });
  await db.from("room_invites").insert({ to_user: friendId, from_name: name || "Arkadaşın", room_code: room.code, mode: m });
  sendPush(friendId, { title: "🎧 Oda daveti", body: `${name || "Arkadaşın"} seni İngilizce pratiğe davet etti.`, data: { screen: "ChatTab" } });
  return { room: { name: room.name, level: room.level, mode: room.mode, topic: room.topic, code: room.code, members: room.members.map(x => ({ name: x.name })), size: room.members.length } };
});

// ── ASENKRON ARKADAŞ MESAJLAŞMASI (DM) ───────────────────────────────────────
// Eşzamanlı "odama gel" daveti yerine kalıcı sohbet: arkadaş ne zaman açarsa okur.
// Yalnız gerçek arkadaşlar yazışabilir; her mesaj moderasyondan geçer.
async function areFriends(db, a, b) {
  const { data } = await db.from("friendships").select("friend_id").eq("user_id", a).eq("friend_id", b).maybeSingle();
  return !!data;
}

app.post("/dm/send", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return reply.code(503).send({ error: "Mesajlaşma yakında." });
  const to = String(req.body?.toUserId || "");
  const raw = String(req.body?.text || "").slice(0, 1000).trim();
  if (!to || !raw) return reply.code(400).send({ error: "alıcı ve mesaj gerekli" });
  if (to === userId) return reply.code(400).send({ error: "kendine mesaj gönderemezsin" });
  if (mod.areBlocked(userId, to)) return reply.code(403).send({ error: "Bu kullanıcıya mesaj gönderilemez." });
  if (!(await areFriends(db, userId, to))) return reply.code(403).send({ error: "Sadece arkadaşlarına mesaj gönderebilirsin." });

  // İçerik güvenliği: küfür maskele, ağır uygunsuzlukta hiç kaydetme.
  const m = moderateChat(raw);
  if (m.blocked) return reply.code(400).send({ error: "Mesaj topluluk kurallarına uymadığı için gönderilmedi." });

  const { data, error } = await db.from("dm_messages")
    .insert({ from_user: userId, to_user: to, text: m.clean })
    .select("id, from_user, to_user, text, created_at").single();
  if (error) return reply.code(500).send({ error: "Mesaj kaydedilemedi." });

  const { data: me } = await db.from("profiles").select("name, username").eq("id", userId).maybeSingle();
  const who = me?.name || me?.username || "Arkadaşın";
  sendPush(to, { title: `💬 ${who}`, body: m.clean.slice(0, 120), data: { screen: "ChatTab" } });
  return { message: data };
});

// İki kişi arasındaki sohbet dizisi (en yeniden eskiye çekip istemcide sıralanır).
app.get("/dm/thread", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return { messages: [] };
  const other = String(req.query?.withUserId || "");
  // GÜVENLİK: bu değer aşağıdaki .or() filtre METNİNE gömülüyor. Kullanıcı kontrollü olduğu
  // için doğrulanmadan geçerse PostgREST filtre söz dizimi enjekte edilebilir → UUID şartı.
  if (!UUID_RE.test(other)) return reply.code(400).send({ error: "geçersiz kullanıcı" });
  // Yalnız arkadaşının dizisini okuyabilirsin (yabancının mesajları görünmesin).
  if (!(await areFriends(db, userId, other))) return reply.code(403).send({ error: "Bu kişiyle arkadaş değilsin." });
  const { data } = await db.from("dm_messages")
    .select("id, from_user, to_user, text, created_at, read_at")
    .or(`and(from_user.eq.${userId},to_user.eq.${other}),and(from_user.eq.${other},to_user.eq.${userId})`)
    .order("created_at", { ascending: false }).limit(100);
  const messages = (data || []).reverse();
  // Karşıdan gelenleri okundu işaretle
  await db.from("dm_messages").update({ read_at: new Date().toISOString() })
    .eq("from_user", other).eq("to_user", userId).is("read_at", null);
  return { messages };
});

// Okunmamış mesaj sayıları (arkadaş listesinde rozet).
app.get("/dm/unread", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return { unread: {}, total: 0 };
  const { data } = await db.from("dm_messages")
    .select("from_user").eq("to_user", userId).is("read_at", null).limit(500);
  const unread = {};
  for (const r of data || []) unread[r.from_user] = (unread[r.from_user] || 0) + 1;
  return { unread, total: (data || []).length };
});

// Bekleyen davetler (son 3 dk) — Sosyal'de banner
app.get("/friends/invites", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return { invites: [] };
  // Davet ömrü 3 dk ÇOK KISAYDI: karşı taraf o anda uygulamada değilse davet sessizce
  // ölüyor, davet eden boş odada bekliyordu. 30 dk daha gerçekçi (bildirimi görüp
  // dönmeye zaman tanır). Kalıcı yazışma için asenkron DM var.
  const since = new Date(Date.now() - INVITE_TTL_MIN * 60 * 1000).toISOString();
  const { data } = await db.from("room_invites").select("id, from_name, room_code, mode")
    .eq("to_user", userId).gt("created_at", since).order("created_at", { ascending: false }).limit(5);
  return { invites: data || [] };
});

// Daveti temizle (katılınca/reddedince)
app.post("/friends/invites/clear", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  const db = supa();
  if (!db) return { ok: true };
  const id = req.body?.id;
  if (id) await db.from("room_invites").delete().eq("id", id).eq("to_user", userId);
  else await db.from("room_invites").delete().eq("to_user", userId);
  return { ok: true };
});

// Sabit zamanlı dize eşitliği: uzunluk farkını da sızdırmamak için önce
// uzunluk kontrolü, sonra Buffer karşılaştırması.
function tokenEsit(a, b) {
  const x = Buffer.from(String(a || ""), "utf8"), y = Buffer.from(String(b || ""), "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

// RevenueCat webhook → premium durumunu güncelle
// (RevenueCat'te app_user_id = Supabase user id olacak şekilde ayarla)
app.post("/webhooks/revenuecat", async (req, reply) => {
  const auth = req.headers["authorization"];
  const rcToken = process.env.REVENUECAT_WEBHOOK_TOKEN;
  // FAIL-CLOSED: token yapılandırılmamışsa DA reddet. (Eskiden token yoksa kontrol atlanıyordu
  // → herkes app_user_id yollayıp kendine/başkasına premium yazabiliyordu.)
  // Sabit zamanlı karşılaştırma: ücretsiz premium yazma yolu tek bu kontrole dayanıyor.
  if (!rcToken || !tokenEsit(auth, `Bearer ${rcToken}`)) {
    return reply.code(401).send({ error: "yetkisiz" });
  }
  const ev = req.body?.event || {};
  const uid = ev.app_user_id;
  // Karar core'da (premiumkarar.js, testli): iptal/ödeme sorunu dönem sonuna kadar açık.
  const karar = uid ? premiumKarari(ev) : null;
  const yazildi = karar ? await setPremium(uid, karar.premium, karar.bitis) : null;
  // SONUCU DA LOGLA. Eskiden yalnizca "olay geldi" yaziliyordu; yazmanin
  // BASARILI olup olmadigi hicbir yerde gorunmuyordu. Odeme akisinda
  // "istegi aldim" ile "hakki verdim" arasindaki fark her seydir.
  if (yazildi === false) app.log.error({ type: ev.type, uid }, "revenuecat webhook — PREMIUM YAZILAMADI");
  else app.log.info({ type: ev.type, uid, yazildi }, "revenuecat webhook");
  return reply.code(200).send({ received: true });
});

// Hesabı sil (Apple 5.1.1 zorunlu). Supabase kullanıcısı + bağlı veriler (FK cascade) silinir.
app.post("/account/delete", async (req, reply) => {
  const userId = getUserId(req);
  if (!userId) return reply.code(401).send({ error: "kimlik doğrulanamadı" });
  mm.leave(userId);
  leaveRoom(userId);
  const s = supa();
  if (s) {
    // content_reports'ta FK yok (user_id "hesap silinince null kalır" diye
    // yazılmıştı ama bunu yapan kod yoktu): bildirim kayıtları kimliği taşıyarak
    // 2 yıl kalıyordu. Silmeden önce kimlik düşürülüyor (denetim 28 Eyl).
    try { await s.from("content_reports").update({ user_id: null }).eq("user_id", userId); } catch (_) {}
    // supabase-js API hatasını FIRLATMAZ, { error } döndürür: okunmayınca kullanıcıya
    // "hesabın silindi" deniyor, hesap duruyordu (24 Ara 2026). Zaten yoksa silinmiş sayılır.
    try {
      const { error } = await s.auth.admin.deleteUser(userId);
      if (error && error.status !== 404 && error.code !== "user_not_found") throw error;
    } catch (e) {
      // Ham hata metni istemciye gitmesin (iç ayrıntı sızıntısı); gerçeği sunucu loguna yaz.
      app.log.error({ err: String(e?.message || e) }, "hesap-silme-hatasi");
      return reply.code(500).send({ error: "Hesap silinemedi, birazdan tekrar dene." });
    }
    // Supabase silindikten SONRA: RevenueCat hatası kullanıcının silmesini bozmamalı.
    await revenueCatMusteriSil(userId, app.log);
  }
  return { ok: true };
});

// KALDIRILDI: /livekit/webhook
//
// Sesli Oda LiveKit ile DEĞİL, sıra tabanlı kayıtlı klip mimarisiyle çalışıyor
// (voiceroom.js + /voiceroom/clip + expo-av). LiveKit hiç yapılandırılmadı
// (/health → livekit:false) ve bu webhook hiçbir zaman çağrılmadı.
// Kimlik doğrulaması olmayan TEK uçtu (imza doğrulaması da yoktu): herkes POST
// atıp log şişirebiliyordu. Ölü + korumasız olduğu için kaldırıldı.
// Not: /token ucu duruyor — kimlik doğrulamalı ve zararsız; app tarafında
// api.token() tanımlı ama hiçbir yerden çağrılmıyor.

// Oda kapandığında oyun/ses odası bellek state'ini de temizle (sızıntı önlemi).
onRoomClose((name) => {
  try { game.endGame(name); } catch (e) {}
  try { voiceroom.endVoiceRoom(name); } catch (e) {}
});

const PORT = parseInt(process.env.PORT || "3000", 10);
mm.startSweeper();
mod.loadBlocks().catch(() => {});
// ── GÖZLEMLENEBİLİRLİK ────────────────────────────────────────────────────────
// Sunucu kördü: hangi uç yavaş, kaç istek hata dönüyor bilmiyorduk.
// Yavaş (>2 sn) ve hatalı (>=500) istekler loglanır; gürültü yapmasın diye
// normal istekler loglanmaz.
// Ham URL yerine ROTA KALIBI ("/word/:id") loglanır; yoksa her id ayrı satır olur
// ve "hangi uç yavaş" sorusu cevapsız kalır. routeOptions.url fastify 5 yolu,
// routerPath fastify 4 yolu — ikisi de yoksa ham url'e düşeriz.
const routeOf = (req) => req.routeOptions?.url || req.routerPath || req.url;
app.addHook("onResponse", async (req, reply) => {
  const ms = reply.elapsedTime ?? 0;
  const code = reply.statusCode;
  if (code >= 500) app.log.error({ url: routeOf(req), code, ms: Math.round(ms) }, "istek hatası");
  else if (ms > 2000) app.log.warn({ url: routeOf(req), code, ms: Math.round(ms) }, "yavaş istek");
});

// ── AÇILIŞ / KAPANIŞ ──────────────────────────────────────────────────────────
// Doğrudan çalıştırıldığında dinle; testte (import) yalnız app dışa verilir.
export { app };
const anaModul = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (anaModul) app.listen({ port: PORT, host: "0.0.0.0" })
  .then(async () => {
    app.log.info(`Sunucu http://localhost:${PORT} üzerinde çalışıyor`);
    // Kotaları kalıcı depodan yükle (dağıtım/uyku kotayı sıfırlamasın) + periyodik yazma
    try { await aiquota.loadQuotas(); } catch (_) {}
    aiquota.startQuotaPersistence();
    // VERİ SAKLAMA: eski kayıtları temizle (db/13_feedback_retention.sql).
    // Açılışta bir kez + günde bir.
    //
    // SONUÇ LOGLANIR. Eskiden hem başarı hem hata yutuluyordu (.then(()=>{}, ()=>{}))
    // ve bu sessiz bir yalan riski taşıyordu: migration uygulanmadıysa temizlik hiç
    // çalışmaz, ama gizlilik politikamız §6'da "rapor kayıtlarını sınırlı süre
    // saklarız" diye TAAHHÜT ediyoruz. Yerine getirilmeyen bir taahhüdü fark
    // edemiyorsak, taahhüt yok demektir.
    const purge = () => {
      const db = supa();
      if (!db) return;
      db.rpc("purge_old_data").then(
        () => app.log.info("veri saklama temizliği çalıştı"),
        (e) => app.log.error({ err: String(e?.message || e) },
          "veri saklama temizliği BAŞARISIZ — db/13_feedback_retention.sql uygulandı mı?")
      );
      // İçerik bildirimleri 730 gün (db/23). Tablo/fonksiyon yoksa yalnız log.
      db.rpc("purge_content_reports").then(
        () => {},
        (e) => app.log.warn({ err: String(e?.message || e) }, "content_reports temizliği çalışmadı — db/22 + db/23 uygulandı mı?")
      );
    };
    purge();
    const purgeTimer = setInterval(purge, 24 * 60 * 60 * 1000);
    if (purgeTimer.unref) purgeTimer.unref();
  })
  .catch((err) => { app.log.error(err); process.exit(1); });

// DÜZGÜN KAPANMA.
// Render her dağıtımda süreci öldürüyor. Eskiden açık WebSocket'ler ANİDEN kopuyor,
// bekleyen kota yazmaları kayboluyordu. Artık: istemcilere haber ver → kotaları yaz →
// sunucuyu kapat. Süre aşılırsa yine de çık (asılı kalmasın).
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "kapanıyor");
  const hardExit = setTimeout(() => process.exit(0), 8000);
  if (hardExit.unref) hardExit.unref();
  try { sockets.broadcastAll?.({ type: "server_restart" }); } catch (_) {}
  try { aiquota.stopQuotaPersistence(); await aiquota.flushQuotas(); } catch (_) {}
  try { await app.close(); } catch (_) {}
  clearTimeout(hardExit);
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
