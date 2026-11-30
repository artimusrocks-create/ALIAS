// Two Truths and a Lie: game rooms (same Upstash database as Alias, separate keys).
// GET  /api/truths?code=KQ7M&pid=...        -> state for that player
// POST /api/truths {action, code, pid, ...}  -> do something, returns new state
import { hasStore, redis } from "../lib/store.js";

const TTL = 60 * 60 * 12; // games live 12 hours
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => Array.from({ length: 4 }, () => ALPHA[Math.floor(Math.random() * ALPHA.length)]).join("");
const newId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const shuffle = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const cleanName = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 16);
const cleanLine = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 220);
const SECS = [0, 60, 90, 120, 180];

const key = (c) => "tt:" + c;
async function getRoom(code) { const s = await redis("GET", key(code)); return s ? JSON.parse(s) : null; }
async function putRoom(room) { await redis("SET", key(room.code), JSON.stringify(room), "EX", TTL); }
async function withRoom(code, fn) {
  const lockKey = "ttlock:" + code, me = Math.random().toString(36).slice(2);
  for (let i = 0; i < 40; i++) {
    if (await redis("SET", lockKey, me, "NX", "PX", 3000)) {
      try {
        const room = await getRoom(code);
        if (!room) return { notFound: true };
        const out = await fn(room);
        if (out && out.changed) { room.v = (room.v || 0) + 1; await putRoom(room); }
        return { room, out };
      } finally {
        if ((await redis("GET", lockKey)) === me) await redis("DEL", lockKey);
      }
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error("busy");
}

const plays = (room, pid) => !(pid === room.hostId && !room.settings.hostPlays);
const voters = (room) => room.players.filter((p) => plays(room, p.id) && p.id !== room.cur?.pid).map((p) => p.id);

function openSeat(room) {
  const pid = room.order[room.seat];
  const sub = room.subs[pid];
  const idx = shuffle([0, 1, 2]);
  room.cur = {
    pid,
    items: idx.map((i) => sub.s[i]),
    lie: idx.indexOf(sub.lie),
    votes: {},
    endsAt: room.settings.secs ? Date.now() + room.settings.secs * 1000 : 0,
    result: null,
  };
  room.phase = "ask";
}

function advance(room) {
  while (room.seat < room.order.length && !room.subs[room.order[room.seat]]) room.seat++;
  if (room.seat < room.order.length) openSeat(room);
  else { room.phase = "final"; room.cur = null; }
}

function reveal(room) {
  const c = room.cur;
  const right = [], fooled = [];
  Object.entries(c.votes).forEach(([pid, v]) => (v === c.lie ? right : fooled).push(pid));
  right.forEach((pid) => (room.scores[pid] = (room.scores[pid] || 0) + 1));
  room.scores[c.pid] = (room.scores[c.pid] || 0) + fooled.length;
  room.stats[c.pid] = room.stats[c.pid] || { fooled: 0, caught: 0 };
  room.stats[c.pid].fooled += fooled.length;
  right.forEach((pid) => { room.stats[pid] = room.stats[pid] || { fooled: 0, caught: 0 }; room.stats[pid].caught++; });
  c.result = { right, fooled };
  room.phase = "reveal";
}

// What one player is allowed to see
function view(room, pid, now) {
  const me = room.players.find((p) => p.id === pid) || null;
  const host = pid === room.hostId;
  const c = room.cur;
  const iAmSeat = c && c.pid === pid;
  const seeLie = room.phase === "reveal" || iAmSeat || (host && !room.settings.hostPlays);
  const seeDrafts = host && !room.settings.hostPlays;
  return {
    code: room.code, v: room.v, now, phase: room.phase, hostId: room.hostId, me,
    settings: room.settings, players: room.players, scores: room.scores, stats: room.stats,
    ready: Object.keys(room.subs),
    mySub: me ? room.subs[pid] || null : null,
    drafts: seeDrafts ? room.subs : null,
    order: room.order, seat: room.seat, round: room.round,
    cur: c ? {
      pid: c.pid, items: c.items,
      lie: seeLie ? c.lie : null,
      voted: Object.keys(c.votes),
      myVote: c.votes[pid] ?? null,
      votes: room.phase === "reveal" ? c.votes : null,
      voters: voters(room),
      left: c.endsAt ? Math.max(0, c.endsAt - now) : null,
      result: room.phase === "reveal" ? c.result : null,
    } : null,
  };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!hasStore()) return res.status(500).json({ error: "no_store" });
  try {
    if (req.method === "GET") {
      const code = String(req.query.code || "").toUpperCase();
      const room = await getRoom(code);
      if (!room) return res.status(404).json({ error: "not_found" });
      return res.status(200).json(view(room, String(req.query.pid || ""), Date.now()));
    }
    if (req.method !== "POST") return res.status(405).json({ error: "method" });
    const b = req.body || {};

    if (b.action === "create") {
      const name = cleanName(b.name) || "Teacher";
      const s = b.settings || {};
      let code;
      for (let i = 0; i < 20; i++) {
        const c = newCode();
        if (await redis("SET", key(c), "{}", "NX", "EX", 60)) { code = c; break; }
      }
      if (!code) return res.status(503).json({ error: "busy" });
      const host = { id: newId(), name };
      const room = {
        code, v: 1, created: Date.now(), hostId: host.id,
        settings: { secs: SECS.includes(+s.secs) ? +s.secs : 90, hostPlays: s.hostPlays !== false },
        players: [host], scores: { [host.id]: 0 }, stats: {},
        phase: "lobby", subs: {}, order: [], seat: 0, cur: null, round: 1,
      };
      await putRoom(room);
      return res.status(200).json({ pid: host.id, ...view(room, host.id, Date.now()) });
    }

    const code = String(b.code || "").toUpperCase().trim();
    const pid = String(b.pid || "");

    if (b.action === "join") {
      const name = cleanName(b.name);
      if (!name) return res.status(400).json({ error: "no_name" });
      let pidOut;
      const r = await withRoom(code, (room) => {
        const same = room.players.find((p) => p.name.toLowerCase() === name.toLowerCase());
        if (same) { pidOut = same.id; return; }
        if (room.players.length >= 12) { pidOut = null; return; }
        const p = { id: newId(), name };
        room.players.push(p); room.scores[p.id] = 0; pidOut = p.id;
        return { changed: true };
      });
      if (r.notFound) return res.status(404).json({ error: "not_found" });
      if (!pidOut) return res.status(409).json({ error: "full" });
      return res.status(200).json({ pid: pidOut, ...view(r.room, pidOut, Date.now()) });
    }

    let err = null;
    const r = await withRoom(code, (room) => {
      const me = room.players.find((p) => p.id === pid);
      if (!me) { err = [403, "not_in_room"]; return; }
      const host = pid === room.hostId;
      const c = room.cur;
      switch (b.action) {
        case "startWriting":
          if (!host) { err = [403, "host_only"]; return; }
          if (room.phase !== "lobby") return;
          room.phase = "write";
          return { changed: true };
        case "submit": {
          if (!["lobby", "write"].includes(room.phase)) { err = [400, "too_late"]; return; }
          if (!plays(room, pid)) return;
          const s = (Array.isArray(b.s) ? b.s : []).slice(0, 3).map(cleanLine);
          const lie = +b.lie;
          if (s.length !== 3 || s.some((x) => x.length < 6)) { err = [400, "short"]; return; }
          if (![0, 1, 2].includes(lie)) { err = [400, "no_lie"]; return; }
          room.subs[pid] = { s, lie };
          return { changed: true };
        }
        case "unsubmit":
          if (room.phase !== "write" || !room.subs[pid]) return;
          delete room.subs[pid];
          return { changed: true };
        case "startReveal": {
          if (!host) { err = [403, "host_only"]; return; }
          if (room.phase !== "write") return;
          const ready = room.players.filter((p) => room.subs[p.id]).map((p) => p.id);
          const canVote = room.players.filter((p) => plays(room, p.id)).length;
          if (!ready.length) { err = [400, "nobody_ready"]; return; }
          if (canVote < 2) { err = [400, "need_players"]; return; }
          room.order = shuffle(ready); room.seat = 0;
          advance(room);
          return { changed: true };
        }
        case "vote": {
          if (room.phase !== "ask" || !c) return;
          if (!plays(room, pid) || pid === c.pid) return;
          const v = +b.choice;
          if (![0, 1, 2].includes(v)) return;
          c.votes[pid] = v;
          return { changed: true };
        }
        case "reveal":
          if (room.phase !== "ask" || !(host || pid === c.pid)) return;
          reveal(room);
          return { changed: true };
        case "next":
          if (room.phase !== "reveal" || !(host || pid === c.pid)) return;
          room.seat++; advance(room);
          return { changed: true };
        case "newRound":
          if (!host) { err = [403, "host_only"]; return; }
          room.subs = {}; room.order = []; room.seat = 0; room.cur = null; room.round++;
          room.phase = "write";
          return { changed: true };
        case "resetScores":
          if (!host) { err = [403, "host_only"]; return; }
          Object.keys(room.scores).forEach((k) => (room.scores[k] = 0)); room.stats = {};
          return { changed: true };
        case "score": {
          if (!host) { err = [403, "host_only"]; return; }
          const t = String(b.target || "");
          if (!(t in room.scores)) return;
          room.scores[t] = Math.max(0, room.scores[t] + (b.delta > 0 ? 1 : -1));
          return { changed: true };
        }
        case "remove": {
          if (!host) { err = [403, "host_only"]; return; }
          const i = room.players.findIndex((p) => p.id === b.target);
          if (i < 0 || b.target === room.hostId) return;
          room.players.splice(i, 1); delete room.scores[b.target]; delete room.subs[b.target];
          if (c) {
            delete c.votes[b.target];
            if (c.pid === b.target && ["ask", "reveal"].includes(room.phase)) { room.seat++; advance(room); }
          }
          return { changed: true };
        }
        case "settings": {
          if (!host) { err = [403, "host_only"]; return; }
          const s = b.settings || {};
          if (SECS.includes(+s.secs)) room.settings.secs = +s.secs;
          if (typeof s.hostPlays === "boolean" && room.phase === "lobby") room.settings.hostPlays = s.hostPlays;
          return { changed: true };
        }
        default:
          err = [400, "bad_action"];
      }
    });
    if (r.notFound) return res.status(404).json({ error: "not_found" });
    if (err) return res.status(err[0]).json({ error: err[1], ...view(r.room, pid, Date.now()) });
    return res.status(200).json(view(r.room, pid, Date.now()));
  } catch (e) {
    return res.status(e.message === "busy" ? 503 : 502).json({ error: "server", message: e.message });
  }
}
