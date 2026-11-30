// আম-কাঁঠাল গেম — সার্ভার API (Vercel Serverless Function)
// ডাটাবেস: Neon Postgres (DATABASE_URL env var)। টেবিল: game_rooms (শুধু এই গেমের টেবিল, অন্য কোনো টেবিল ছোঁয়া হয় না)
// DATABASE_URL না থাকলে in-memory store (শুধু লোকাল টেস্টের জন্য — Vercel-এ অবশ্যই DATABASE_URL লাগবে)
import { neon } from "@neondatabase/serverless";
import crypto from "node:crypto";

const FRUITS = ["aam", "jam", "lichu", "kathal"];
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;

let sql = null;
function getSql() {
  if (sql) return sql;
  const raw = process.env.DATABASE_URL;
  if (!raw) return null;
  // কপি-পেস্টে আসা বাড়তি স্পেস/কোটেশন সরিয়ে নেওয়া
  const clean = raw.trim().replace(/^["']+|["']+$/g, "").trim();
  sql = neon(clean);
  return sql;
}
const memStore = new Map(); // code -> {state, version}
let tableReady = false;

async function ensureTable() {
  const sql = getSql();
  if (!sql || tableReady) return;
  await sql`CREATE TABLE IF NOT EXISTS game_rooms (
    code TEXT PRIMARY KEY,
    state JSONB NOT NULL,
    version INT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  tableReady = true;
}

async function dbGet(code) {
  const sql = getSql();
  if (!sql) {
    const r = memStore.get(code);
    return r ? { state: structuredClone(r.state), version: r.version } : null;
  }
  await ensureTable();
  const rows = await sql`SELECT state, version FROM game_rooms WHERE code = ${code}`;
  if (!rows.length) return null;
  return { state: rows[0].state, version: rows[0].version };
}

async function dbCreate(code, state) {
  const sql = getSql();
  if (!sql) {
    if (memStore.has(code)) return false;
    memStore.set(code, { state: structuredClone(state), version: 0 });
    return true;
  }
  await ensureTable();
  const rows = await sql`INSERT INTO game_rooms (code, state, version)
    VALUES (${code}, ${JSON.stringify(state)}::jsonb, 0)
    ON CONFLICT (code) DO NOTHING RETURNING code`;
  return rows.length > 0;
}

// optimistic concurrency: version মিললেই আপডেট
async function dbUpdate(code, state, version) {
  const sql = getSql();
  if (!sql) {
    const r = memStore.get(code);
    if (!r || r.version !== version) return false;
    memStore.set(code, { state: structuredClone(state), version: version + 1 });
    return true;
  }
  await ensureTable();
  const rows = await sql`UPDATE game_rooms
    SET state = ${JSON.stringify(state)}::jsonb, version = version + 1, updated_at = now()
    WHERE code = ${code} AND version = ${version} RETURNING version`;
  return rows.length > 0;
}

/* ---------- গেম লজিক (সার্ভারই authoritative) ---------- */
function makeCode() {
  let s = "";
  const a = crypto.randomBytes(5);
  for (let i = 0; i < 5; i++) s += CODE_CHARS[a[i] % CODE_CHARS.length];
  return s;
}
function makeToken() { return crypto.randomUUID(); }
function buildDeck() {
  const d = [];
  for (const f of FRUITS) for (let i = 1; i <= 4; i++) d.push({ id: f + "-" + i, fruit: f });
  return d;
}
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function isWin(hand) { return hand.length === 4 && hand.every(c => c.fruit === hand[0].fruit); }

function dealCards(G) {
  const deck = shuffle(buildDeck());
  G.players.forEach((p, i) => { p.hand = deck.slice(i * 4, i * 4 + 4); });
  G.turn = 0; G.winner = null; G.lastPass = null; G.phase = "playing";
  G.notice = "কার্ড ভাগ হয়ে গেছে! প্রথম পালা " + G.players[0].name + "-এর।";
  for (let i = 0; i < G.players.length; i++) {
    if (isWin(G.players[i].hand)) { G.phase = "finished"; G.winner = { index: i, fruit: G.players[i].hand[0].fruit }; break; }
  }
}
function applyPass(G, fromIdx, cardId) {
  if (G.phase !== "playing" || fromIdx !== G.turn) return false;
  const from = G.players[fromIdx];
  const ci = from.hand.findIndex(c => c.id === cardId);
  if (ci < 0) return false;
  const toIdx = (fromIdx + 1) % G.players.length;
  const to = G.players[toIdx];
  const [card] = from.hand.splice(ci, 1);
  to.hand.push(card);
  G.lastPass = { from: fromIdx, to: toIdx };
  G.notice = from.name + " → " + to.name + "-কে ১টা কার্ড পাস করলো।";
  if (isWin(from.hand)) { G.phase = "finished"; G.winner = { index: fromIdx, fruit: from.hand[0].fruit }; return true; }
  if (isWin(to.hand)) { G.phase = "finished"; G.winner = { index: toIdx, fruit: to.hand[0].fruit }; return true; }
  G.turn = toIdx;
  return true;
}
function personalized(G, idx, code) {
  return {
    phase: G.phase,
    roomCode: code,
    myIndex: idx,
    players: G.players.map(p => ({ name: p.name, count: p.hand.length, connected: p.connected })),
    myHand: G.players[idx] ? G.players[idx].hand : [],
    turn: G.turn,
    notice: G.notice || "",
    lastPass: G.lastPass,
    winner: G.winner ? {
      index: G.winner.index, fruit: G.winner.fruit,
      allHands: G.players.map(p => ({ name: p.name, hand: p.hand }))
    } : null
  };
}
function cleanName(n) { return String(n || "").trim().slice(0, 20) || "খেলোয়াড়"; }
function isExpired(G) { return Date.now() - (G.createdAt || 0) > ROOM_TTL_MS; }

/* ---------- HTTP হ্যান্ডলার ---------- */
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  try {
    const body = req.method === "POST" ? (req.body || {}) : {};
    const q = req.query || {};
    const action = body.action || q.action || "state";
    const code = String(body.code || q.code || "").toUpperCase().trim();
    const token = String(body.token || q.token || "");

    if (action === "create") {
      const name = cleanName(body.name);
      for (let attempt = 0; attempt < 5; attempt++) {
        const newCode = makeCode();
        const myToken = makeToken();
        const G = {
          players: [{ name, token: myToken, hand: [], connected: true }],
          phase: "lobby", turn: 0, winner: null, lastPass: null, notice: "",
          createdAt: Date.now()
        };
        if (await dbCreate(newCode, G)) {
          return res.status(200).json({ ok: true, code: newCode, token: myToken, state: personalized(G, 0, newCode) });
        }
      }
      return res.status(500).json({ ok: false, error: "রুম বানানো গেল না, আবার চেষ্টা করো।" });
    }

    if (!code) return res.status(400).json({ ok: false, error: "রুম কোড নেই।" });

    if (action === "join") {
      const name = cleanName(body.name);
      for (let attempt = 0; attempt < 4; attempt++) {
        const row = await dbGet(code);
        if (!row || isExpired(row.state)) return res.status(404).json({ ok: false, error: "এই কোডের রুম পাওয়া যায়নি। কোডটা ঠিক আছে কিনা দেখো।" });
        const G = row.state;
        // একই ডিভাইস আবার ঢুকলে (রিফ্রেশ) পুরোনো টোকেনেই ফেরত
        const existing = token ? G.players.findIndex(p => p.token === token) : -1;
        if (existing >= 0) {
          G.players[existing].connected = true;
          await dbUpdate(code, G, row.version);
          return res.status(200).json({ ok: true, code, token, state: personalized(G, existing, code) });
        }
        if (G.phase !== "lobby") return res.status(409).json({ ok: false, error: "খেলা ইতিমধ্যে শুরু হয়ে গেছে। পরের ম্যাচের জন্য নতুন রুম লাগবে।" });
        if (G.players.length >= 4) return res.status(409).json({ ok: false, error: "রুম ভর্তি! ৪ জন হয়ে গেছে।" });
        const myToken = makeToken();
        G.players.push({ name, token: myToken, hand: [], connected: true });
        if (G.players.length === 4) dealCards(G);
        if (await dbUpdate(code, G, row.version)) {
          return res.status(200).json({ ok: true, code, token: myToken, state: personalized(G, G.players.length - 1, code) });
        }
        // version conflict -> আবার পড়ে চেষ্টা
      }
      return res.status(409).json({ ok: false, error: "একসাথে অনেকে ঢুকতে চাইছে, একটু পরে আবার চেষ্টা করো।" });
    }

    // বাকি অ্যাকশনে টোকেন দিয়ে নিজেকে চেনা লাগবে
    const row = await dbGet(code);
    if (!row || isExpired(row.state)) return res.status(404).json({ ok: false, error: "রুম পাওয়া যায়নি বা মেয়াদ শেষ।" });
    const G = row.state;
    const idx = G.players.findIndex(p => p.token === token);
    if (idx < 0) return res.status(403).json({ ok: false, error: "তুমি এই রুমের খেলোয়াড় নও।" });

    if (action === "state") {
      return res.status(200).json({ ok: true, state: personalized(G, idx, code) });
    }

    if (action === "pass") {
      const cardId = String(body.cardId || "");
      if (!applyPass(G, idx, cardId)) {
        return res.status(200).json({ ok: true, state: personalized(G, idx, code), note: "পাস হয়নি (হয়তো তোমার পালা নয়)" });
      }
      if (!(await dbUpdate(code, G, row.version))) {
        const fresh = await dbGet(code);
        return res.status(200).json({ ok: true, state: personalized(fresh.state, idx, code), note: "আপডেটে ধাক্কা লেগেছে, নতুন অবস্থা দেখো" });
      }
      return res.status(200).json({ ok: true, state: personalized(G, idx, code) });
    }

    if (action === "restart") {
      if (idx !== 0) return res.status(403).json({ ok: false, error: "শুধু রুমের হোস্ট আবার খেলা শুরু করতে পারে।" });
      if (G.players.length !== 4) return res.status(409).json({ ok: false, error: "৪ জন না থাকলে আবার শুরু করা যাবে না।" });
      G.players.forEach(p => { p.connected = true; });
      dealCards(G);
      await dbUpdate(code, G, row.version);
      return res.status(200).json({ ok: true, state: personalized(G, idx, code) });
    }

    if (action === "leave") {
      if (G.phase === "lobby") {
        G.players.splice(idx, 1);
      } else {
        G.players[idx].connected = false;
        G.notice = G.players[idx].name + " খেলা ছেড়ে গেছে ❌";
      }
      await dbUpdate(code, G, row.version);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ ok: false, error: "অজানা অ্যাকশন।" });
  } catch (e) {
    console.error("game api error:", e);
    const detail = String((e && e.message) || e || "")
      .replace(/postgres(ql)?:\/\/[^\s"']+/gi, "[redacted]")
      .slice(0, 200);
    return res.status(500).json({ ok: false, error: "সার্ভারে সমস্যা হয়েছে। একটু পরে আবার চেষ্টা করো।", detail });
  }
}
