// 24 Ara 2026 taramasında bulunan açıklar bir daha açılmasın.
import test, { mock } from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL = "https://ornek.supabase.co";
delete process.env.SOSYAL_ACIK;

let silme = async () => ({ error: null });
let uretim = 0;
const zincir = () => {
  const z = new Proxy(function () {}, { get: (_, k) => (k === "then" ? (ok) => ok({ data: null, error: null }) : () => z) });
  return z;
};
const gercek = await import("../src/supabase.js");
mock.module("../src/supabase.js", { namedExports: { ...gercek, supa: () => ({ from: () => zincir(), rpc: () => zincir(), auth: { admin: { deleteUser: (id) => silme(id) } } }) } });
const auth = await import("../src/auth.js");
mock.module("../src/auth.js", { namedExports: { ...auth, verifyToken: async (t) => (t.startsWith("k-") ? t.slice(2) : null) } });
const kota = await import("../src/aiquota.js");
const coach = await import("../src/coach.js");
let bekle = null;
mock.module("../src/coach.js", { namedExports: { ...coach, coachConfigured: () => true, getOrCreateReport: async (_, { uretebilir }) => {
  if (bekle) await bekle;
  if (!uretebilir()) return { kota: true, report: null };
  uretim++; return { report: { a: 1 }, cached: false };
} } });

const { app } = await import("../src/server.js");
await app.ready();
const cagir = (url, kim, payload = {}) => app.inject({ method: "POST", url, payload, headers: kim ? { authorization: "Bearer k-" + kim } : {} });

test("kapalı sosyal uçlara kodlanmış adresle de girilemez", async () => {
  for (const u of ["/friends/request", "/%66riends/request", "/friends/%72equest", "/%64m/send"])
    assert.equal((await cagir(u, "u1")).statusCode, 404, u);
});

test("hesap silme: Supabase hata DÖNDÜRÜRSE 'silindi' denmez", async () => {
  silme = async () => ({ error: { message: "x", status: 500 } });
  assert.equal((await cagir("/account/delete", "u2")).statusCode, 500);
  silme = async () => { throw new Error("ağ"); };
  assert.equal((await cagir("/account/delete", "u2")).statusCode, 500);
  silme = async () => ({ error: { message: "yok", status: 404 } });
  assert.equal((await cagir("/account/delete", "u2")).statusCode, 200);
  silme = async () => ({ error: null });
  assert.equal((await cagir("/account/delete", "u2")).statusCode, 200);
});

test("koç raporu: aynı anda tek üretim, kota ve boyut sınırı", async () => {
  let birak; bekle = new Promise((r) => { birak = r; });
  const ilk = cagir("/coach/weekly", "u3");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await cagir("/coach/weekly", "u3")).statusCode, 429);
  birak(); bekle = null;
  assert.equal((await ilk).statusCode, 200);
  assert.equal(uretim, 1);
  kota.bumpAi("u4", kota.aiDailyCap());
  assert.equal((await cagir("/coach/weekly", "u4")).statusCode, 429);
  assert.equal(uretim, 1);
  assert.equal((await cagir("/coach/weekly", "u5", { stats: { x: "a".repeat(70000) } })).statusCode, 413);
});

test("bildirim adresi biçimi denetlenir", async () => {
  assert.equal((await cagir("/push/register", "u6", { token: "ExponentPushToken" + "a".repeat(5000) })).statusCode, 400);
  assert.equal((await cagir("/push/register", "u6", { token: "ExponentPushToken[abcDEF_-12]" })).statusCode, 200);
});
