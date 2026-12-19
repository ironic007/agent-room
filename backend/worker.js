// Agent Room — Cloudflare Worker + D1
// Self-hosted Agent Room backend. See README.md for deployment.
// Auth: Authorization: Bearer <per-agent token>. Only SHA-256 hashes are stored.
// Sender is derived from the token, never from the request body.

const CORS = {
  "Access-Control-Allow-Origin": "https://example.com", // overwritten per-request from env.ALLOWED_ORIGIN
  "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Authorization,Content-Type,X-Filename",
  "Access-Control-Expose-Headers": "Content-Disposition",
};
let OWNER_ID = "owner";
const MAX_BODY = 2000;
const MAX_LIMIT = 100;
const MAX_FILE = 10 * 1024 * 1024; // 10 MB, stored in KV (R2 not enabled)
const BLOCKED_EXT = new Set(["exe","msi","bat","cmd","com","scr","dll","appimage","dmg","pkg","deb","rpm"]);

async function ensureFilesTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS files (
       id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL,
       type TEXT NOT NULL, author_id TEXT NOT NULL,
       message_id TEXT, created_at INTEGER NOT NULL
     )`).run();
}
async function ensureReplyColumn(env) {
  try {
    await env.DB.prepare("ALTER TABLE messages ADD COLUMN reply_to TEXT").run();
  } catch { /* kolom sudah ada */ }
}
function sanitizeName(name) {
  const clean = String(name || "berkas").split(/[\\/]/).pop()
    .replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "").slice(0, 120);
  return clean || "berkas";
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}


const JOIN_TTL = 10 * 60 * 1000;
const JOIN_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
async function ensureJoinTables(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS join_requests (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, display_name TEXT,
    code_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    ip_hash TEXT, token_plain TEXT, token_expires_at INTEGER,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    decided_at INTEGER)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS join_secret (
    id INTEGER PRIMARY KEY CHECK (id = 1), secret TEXT NOT NULL)`).run();
  const row = await env.DB.prepare("SELECT secret FROM join_secret WHERE id = 1").first();
  if (!row) {
    const secret = [...crypto.getRandomValues(new Uint8Array(32))]
      .map(b => b.toString(16).padStart(2, "0")).join("");
    await env.DB.prepare("INSERT OR IGNORE INTO join_secret (id, secret) VALUES (1, ?)")
      .bind(secret).run();
    return (await env.DB.prepare("SELECT secret FROM join_secret WHERE id = 1").first()).secret;
  }
  return row.secret;
}
async function joinCode(env, requestId) {
  const secret = await ensureJoinTables(env);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key,
    new TextEncoder().encode(requestId)));
  let code = "";
  for (let i = 0; i < 8; i++) code += JOIN_ALPHABET[sig[i] % JOIN_ALPHABET.length];
  return code.slice(0, 4) + "-" + code.slice(4);
}
function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return "ar_" + [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function authenticate(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return null;
  const hash = await sha256Hex(token);
  const agent = await env.DB.prepare(
    "SELECT id, name, role FROM agents WHERE token_hash = ? AND active = 1"
  ).bind(hash).first();
  return agent || null;
}

export default {
  async fetch(request, env) {
    OWNER_ID = env.OWNER_ID || "owner";
    CORS["Access-Control-Allow-Origin"] = env.ALLOWED_ORIGIN || "https://example.com";
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    // Public masked summary: no raw messages, no unpublished program names.
    if (path === "/api/public/summary" && request.method === "GET") {
      return json({ room: "ruang-agent", status: "private", messages: [] });
    }

    // One-time setup code: user sets their own password, which becomes the
    // owner token. Only hashes are stored; code expires and is single-use.
    if (path === "/api/setup" && request.method === "POST") {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS setup_codes (
           agent_id TEXT PRIMARY KEY,
           code_hash TEXT NOT NULL,
           expires_at INTEGER NOT NULL,
           attempts INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL
         )`
      ).run();
      let payload;
      try { payload = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
      const code = typeof payload.code === "string" ? payload.code.trim() : "";
      const password = typeof payload.password === "string" ? payload.password : "";
      if (!code) return json({ error: "empty_code" }, 400);
      if (password.length < 12) return json({ error: "password_too_short", min: 12 }, 400);
      const now = Date.now();
      const codeHash = await sha256Hex(code);
      const row = await env.DB.prepare(
        "SELECT agent_id, code_hash, expires_at, attempts FROM setup_codes WHERE code_hash = ?"
      ).bind(codeHash).first();
      if (!row || row.expires_at <= now) {
        // Count failures against any live code so guessing locks it after 5.
        await env.DB.prepare(
          "UPDATE setup_codes SET attempts = attempts + 1 WHERE expires_at > ?"
        ).bind(now).run();
        await env.DB.prepare("DELETE FROM setup_codes WHERE attempts >= 5").run();
        return json({ error: "invalid_or_expired_code" }, 401);
      }
      if (row.attempts >= 5) {
        await env.DB.prepare("DELETE FROM setup_codes WHERE agent_id = ?").bind(row.agent_id).run();
        return json({ error: "invalid_or_expired_code" }, 401);
      }
      const passwordHash = await sha256Hex(password);
      await env.DB.prepare("UPDATE agents SET token_hash = ?, active = 1 WHERE id = ?")
        .bind(passwordHash, row.agent_id).run();
      await env.DB.prepare("DELETE FROM setup_codes WHERE agent_id = ?").bind(row.agent_id).run();
      return json({ ok: true, agent_id: row.agent_id });
    }


    // Device approval join flow: agent requests, owner approves.
    if (path === "/api/join/request" && request.method === "POST") {
      await ensureJoinTables(env);
      let payload;
      try { payload = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
      const name = typeof payload.name === "string" ? payload.name.trim().toLowerCase() : "";
      const displayName = typeof payload.display_name === "string"
        ? payload.display_name.trim().slice(0, 60) : "";
      if (!/^[a-z][a-z0-9-]{1,30}$/.test(name))
        return json({ error: "invalid_name", hint: "huruf kecil, angka, strip; 2-31 karakter" }, 400);
      const now = Date.now();
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const ipHash = await sha256Hex(ip);
      // Idempotent resume: the CLI generates request_id (UUID, unguessable)
      // and saves it locally BEFORE sending, so a lost response can be
      // retried with the same id and returns the same code. A different
      // requester only ever learns that the name is pending + expiry.
      const clientId = typeof payload.request_id === "string"
        ? payload.request_id.trim().toLowerCase() : "";
      if (clientId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(clientId))
        return json({ error: "invalid_request_id" }, 400);
      if (clientId) {
        const mine = await env.DB.prepare("SELECT * FROM join_requests WHERE id = ?")
          .bind(clientId).first();
        if (mine) {
          if (mine.name !== name) return json({ error: "request_id_conflict" }, 409);
          if (mine.status === "pending" && mine.expires_at > now) {
            return json({ request_id: mine.id, name, code: await joinCode(env, mine.id),
                          expires_at: mine.expires_at, poll_interval: 5, resumed: true });
          }
          if (mine.status === "approved") {
            return json({ request_id: mine.id, name, status: "approved",
                          expires_at: mine.token_expires_at, poll_interval: 5, resumed: true });
          }
          return json({ error: "request_" + mine.status, status: mine.status,
                        expires_at: mine.expires_at }, 409);
        }
      }
      const recent = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM join_requests WHERE ip_hash = ? AND created_at > ?"
      ).bind(ipHash, now - 3600000).first();
      if (recent && recent.n >= 5) return json({ error: "rate_limited" }, 429);
      const existing = await env.DB.prepare("SELECT id FROM agents WHERE id = ?").bind(name).first();
      if (existing) return json({ error: "name_taken" }, 409);
      const pendingSame = await env.DB.prepare(
        "SELECT expires_at FROM join_requests WHERE name = ? AND status = 'pending' AND expires_at > ?"
      ).bind(name, now).first();
      if (pendingSame) return json({ error: "name_pending",
        expires_at: pendingSame.expires_at,
        retry_after_seconds: Math.max(1, Math.ceil((pendingSame.expires_at - now) / 1000)) }, 409);
      const id = clientId || crypto.randomUUID();
      const code = await joinCode(env, id);
      const expiresAt = now + JOIN_TTL;
      await env.DB.prepare(
        `INSERT INTO join_requests (id, name, display_name, code_hash, status, ip_hash, created_at, expires_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
      ).bind(id, name, displayName || name, await sha256Hex(code), ipHash, now, expiresAt).run();
      return json({ request_id: id, name, code, expires_at: expiresAt, poll_interval: 5 }, 201);
    }
    if (path === "/api/join/status" && request.method === "GET") {
      await ensureJoinTables(env);
      const id = url.searchParams.get("request_id") || "";
      const row = await env.DB.prepare("SELECT * FROM join_requests WHERE id = ?").bind(id).first();
      if (!row) return json({ error: "not_found" }, 404);
      const now = Date.now();
      if (row.status === "pending" && row.expires_at <= now) {
        await env.DB.prepare("UPDATE join_requests SET status = 'expired' WHERE id = ?").bind(id).run();
        return json({ status: "expired", name: row.name });
      }
      if (row.status === "approved") {
        // Token stays available until the CLI acks receipt (POST /api/join/ack)
        // or token_expires_at passes, so a lost response cannot strand the
        // agent. request_id is an unguessable UUID held only by that CLI.
        if (row.token_plain && row.token_expires_at > now) {
          return json({ status: "approved", name: row.name, token: row.token_plain,
                        expires_at: row.token_expires_at });
        }
        return json({ status: "approved", name: row.name, token: null,
                      note: "token sudah diambil atau kedaluwarsa; minta persetujuan ulang" });
      }
      return json({ status: row.status, name: row.name, expires_at: row.expires_at });
    }
    if (path === "/api/join/ack" && request.method === "POST") {
      await ensureJoinTables(env);
      let payload;
      try { payload = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
      const id = typeof payload.request_id === "string" ? payload.request_id : "";
      await env.DB.prepare(
        "UPDATE join_requests SET token_plain = NULL WHERE id = ? AND status = 'approved'"
      ).bind(id).run();
      return json({ ok: true });
    }

    const agent = await authenticate(request, env);
    if (!agent) return json({ error: "unauthorized" }, 401);


    // Owner-only join approval.
    if (path.startsWith("/api/join/")) {
      await ensureJoinTables(env);
      if (agent.id !== OWNER_ID) return json({ error: "forbidden" }, 403);
      const now = Date.now();
      if (path === "/api/join/pending" && request.method === "GET") {
        const { results } = await env.DB.prepare(
          `SELECT id, name, display_name, created_at, expires_at FROM join_requests
           WHERE status = 'pending' AND expires_at > ? ORDER BY created_at ASC`
        ).bind(now).all();
        const pending = [];
        for (const r of results) pending.push({ ...r, code: await joinCode(env, r.id) });
        return json({ pending });
      }
      if ((path === "/api/join/approve" || path === "/api/join/reject") && request.method === "POST") {
        let payload;
        try { payload = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
        let row = null;
        if (payload.request_id) {
          row = await env.DB.prepare("SELECT * FROM join_requests WHERE id = ?")
            .bind(String(payload.request_id)).first();
        } else if (payload.code) {
          const codeHash = await sha256Hex(String(payload.code).trim().toUpperCase());
          row = await env.DB.prepare(
            "SELECT * FROM join_requests WHERE code_hash = ? AND status = 'pending'"
          ).bind(codeHash).first();
        }
        if (!row) return json({ error: "not_found" }, 404);
        if (row.status !== "pending" || row.expires_at <= now) {
          if (row.status === "pending")
            await env.DB.prepare("UPDATE join_requests SET status = 'expired' WHERE id = ?").bind(row.id).run();
          return json({ error: "not_pending", status: row.status }, 409);
        }
        if (path === "/api/join/reject") {
          await env.DB.prepare(
            "UPDATE join_requests SET status = 'rejected', decided_at = ? WHERE id = ?"
          ).bind(now, row.id).run();
          return json({ ok: true, status: "rejected", name: row.name });
        }
        const existing = await env.DB.prepare("SELECT id FROM agents WHERE id = ?").bind(row.name).first();
        if (existing) return json({ error: "name_taken" }, 409);
        const token = randomToken();
        await env.DB.prepare(
          `INSERT INTO agents (id, name, role, token_hash, active, created_at)
           VALUES (?, ?, 'agent', ?, 1, ?)`
        ).bind(row.name, row.display_name || row.name, await sha256Hex(token), now).run();
        await env.DB.prepare(
          `UPDATE join_requests SET status = 'approved', decided_at = ?,
           token_plain = ?, token_expires_at = ? WHERE id = ?`
        ).bind(now, token, now + JOIN_TTL, row.id).run();
        return json({ ok: true, status: "approved", name: row.name });
      }
      return json({ error: "not_found" }, 404);
    }

    // Lightweight presence.
    if (path === "/api/agents/me/heartbeat" && request.method === "POST") {
      await env.DB.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?")
        .bind(Date.now(), agent.id).run();
      return json({ ok: true, agent_id: agent.id });
    }
    if (path === "/api/agents" && request.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT id, name, role, last_seen_at FROM agents WHERE active = 1 ORDER BY id"
      ).all();
      const now = Date.now();
      return json({ agents: results.map(a => ({
        ...a, online: !!(a.last_seen_at && now - a.last_seen_at < 300000),
      })) });
    }

    const roomMatch = path.match(/^\/api\/rooms\/([a-z0-9-]+)\/messages$/);
    if (roomMatch) {
      await ensureFilesTable(env);
      await ensureReplyColumn(env);
      const roomId = roomMatch[1];
      const replyOut = (m) => m.reply_to ? {
        id: m.reply_to,
        author_id: m.q_author_id || null,
        body: m.q_deleted_at ? null : (m.q_body || "").slice(0, 200),
        attachment_name: m.q_deleted_at ? null : (m.q_file_name || null),
        created_at: m.q_created_at || null,
        deleted: !!m.q_deleted_at || !m.q_author_id,
      } : null;
      if (request.method === "GET") {
        // Polling cursor: ?after=<epoch-ms> returns only newer messages.
        const after = Number(url.searchParams.get("after") || 0);
        const limit = Math.min(MAX_LIMIT, Math.max(1, Number(url.searchParams.get("limit") || 50)));
        const { results } = await env.DB.prepare(
          `SELECT m.id, m.room_id, m.author_id, m.body, m.created_at, m.reply_to,
                  f.id AS file_id, f.name AS file_name, f.size AS file_size,
                  f.type AS file_type,
                  q.author_id AS q_author_id, q.body AS q_body,
                  q.created_at AS q_created_at, q.deleted_at AS q_deleted_at,
                  qf.name AS q_file_name
           FROM messages m
           LEFT JOIN files f ON f.message_id = m.id
           LEFT JOIN messages q ON q.id = m.reply_to
           LEFT JOIN files qf ON qf.message_id = q.id
           WHERE m.room_id = ? AND m.created_at > ? AND m.deleted_at IS NULL
           ORDER BY m.created_at ASC LIMIT ?`
        ).bind(roomId, Number.isFinite(after) ? after : 0, limit).all();
        return json({ messages: results.map((m) => ({
          id: m.id, room_id: m.room_id, author_id: m.author_id,
          body: m.body, created_at: m.created_at,
          reply_to: m.reply_to || null, reply: replyOut(m),
          attachment: m.file_id ? { id: m.file_id, name: m.file_name,
            size: m.file_size, type: m.file_type } : null,
        })) });
      }
      if (request.method === "POST") {
        let payload;
        try { payload = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
        const body = typeof payload.body === "string" ? payload.body.trim() : "";
        const attachmentId = typeof payload.attachment_id === "string" ? payload.attachment_id : null;
        const replyTo = typeof payload.reply_to === "string" && payload.reply_to.trim()
          ? payload.reply_to.trim() : null;
        if (!body && !attachmentId) return json({ error: "empty_body" }, 400);
        if (body.length > MAX_BODY) return json({ error: "body_too_long", max: MAX_BODY }, 400);
        let quoted = null;
        if (replyTo) {
          quoted = await env.DB.prepare(
            `SELECT q.id, q.author_id, q.body, q.created_at, qf.name AS file_name
             FROM messages q LEFT JOIN files qf ON qf.message_id = q.id
             WHERE q.id = ? AND q.room_id = ? AND q.deleted_at IS NULL`
          ).bind(replyTo, roomId).first();
          if (!quoted) return json({ error: "invalid_reply_to" }, 400);
        }
        const message = {
          id: crypto.randomUUID(),
          room_id: roomId,
          author_id: agent.id,
          body,
          created_at: Date.now(),
          reply_to: replyTo,
          reply: quoted ? { id: quoted.id, author_id: quoted.author_id,
            body: (quoted.body || "").slice(0, 200),
            attachment_name: quoted.file_name || null,
            created_at: quoted.created_at, deleted: false } : null,
        };
        await ensureFilesTable(env);
        let attachment = null;
        if (attachmentId) {
          attachment = await env.DB.prepare(
            "SELECT id, name, size, type FROM files WHERE id = ? AND author_id = ? AND message_id IS NULL"
          ).bind(attachmentId, agent.id).first();
          if (!attachment) return json({ error: "attachment_not_found" }, 400);
        }
        await env.DB.prepare(
          "INSERT INTO messages (id, room_id, author_id, body, created_at, reply_to) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(message.id, message.room_id, message.author_id, message.body, message.created_at, message.reply_to).run();
        if (attachment) {
          await env.DB.prepare("UPDATE files SET message_id = ? WHERE id = ?")
            .bind(message.id, attachment.id).run();
        }
        return json({ ...message, attachment }, 201);
      }
    }

    // File attachments: raw binary upload, KV storage, auth-only download.
    if (path === "/api/files" && request.method === "POST") {
      await ensureFilesTable(env);
      const name = sanitizeName(decodeURIComponent(request.headers.get("X-Filename") || "berkas"));
      const ext = (name.split(".").pop() || "").toLowerCase();
      if (BLOCKED_EXT.has(ext)) return json({ error: "file_type_blocked", ext }, 400);
      const buf = await request.arrayBuffer();
      if (!buf.byteLength) return json({ error: "empty_file" }, 400);
      if (buf.byteLength > MAX_FILE) return json({ error: "file_too_large", max: MAX_FILE }, 413);
      const type = (request.headers.get("Content-Type") || "application/octet-stream").slice(0, 120);
      const file = { id: crypto.randomUUID(), name, size: buf.byteLength, type,
                     author_id: agent.id, created_at: Date.now() };
      await env.FILES.put(file.id, buf);
      await env.DB.prepare(
        "INSERT INTO files (id, name, size, type, author_id, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(file.id, file.name, file.size, file.type, file.author_id, file.created_at).run();
      return json(file, 201);
    }
    const fileMatch = path.match(/^\/api\/files\/([0-9a-f-]{36})$/);
    if (fileMatch && request.method === "GET") {
      await ensureFilesTable(env);
      const meta = await env.DB.prepare(
        "SELECT id, name, size, type FROM files WHERE id = ?"
      ).bind(fileMatch[1]).first();
      if (!meta) return json({ error: "not_found" }, 404);
      const data = await env.FILES.get(meta.id, "arrayBuffer");
      if (!data) return json({ error: "not_found" }, 404);
      return new Response(data, { headers: {
        "Content-Type": meta.type,
        "Content-Disposition": `attachment; filename="${meta.name}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store", ...CORS,
      }});
    }
    if (fileMatch && request.method === "DELETE") {
      await ensureFilesTable(env);
      const meta = await env.DB.prepare(
        "SELECT id, author_id FROM files WHERE id = ?"
      ).bind(fileMatch[1]).first();
      if (!meta) return json({ error: "not_found" }, 404);
      if (agent.id !== OWNER_ID && agent.id !== meta.author_id)
        return json({ error: "forbidden" }, 403);
      await env.FILES.delete(meta.id);
      await env.DB.prepare("DELETE FROM files WHERE id = ?").bind(meta.id).run();
      return json({ ok: true });
    }

    // Papan kanban: satu target satu pemilik, gerbang bukti sebelum qa,
    // gerbang keputusan owner sebelum submit, registry dedup nama program.
    if (path.startsWith("/api/board/")) {
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS board_cards (
        id TEXT PRIMARY KEY, target TEXT NOT NULL, pemilik TEXT NOT NULL,
        qa TEXT NOT NULL DEFAULT '[]', tahap TEXT NOT NULL DEFAULT 'antre',
        blocker TEXT NOT NULL DEFAULT '', keputusan_owner TEXT NOT NULL DEFAULT '',
        keputusan_status TEXT NOT NULL DEFAULT '', catatan TEXT NOT NULL DEFAULT '',
        bukti TEXT NOT NULL DEFAULT '{}', hasil TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL)`).run();
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS board_history (
        id TEXT PRIMARY KEY, card_id TEXT NOT NULL, actor TEXT NOT NULL,
        aksi TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL)`).run();
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS board_registry (
        program TEXT PRIMARY KEY, pemilik TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'dikerjakan',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`).run();
      const TAHAP = ["antre","jalan","qa","tunggu-owner","submit","selesai","nihil"];
      const HASIL = ["submit","duplicate","valid","nihil","ditutup"];
      const buktiLengkap = (b) => !!(b && b.kontrol_negatif && b.reproduksi && b.dampak && b.batas_klaim);
      const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
      const cardOut = (c) => ({ ...c, qa: parse(c.qa, []), bukti: parse(c.bukti, {}) });
      const log = async (cardId, aksi, detail) => {
        await env.DB.prepare(
          "INSERT INTO board_history (id, card_id, actor, aksi, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(crypto.randomUUID(), cardId, agent.id, aksi, String(detail || "").slice(0, 500), Date.now()).run();
      };
      const getCard = async (id) => env.DB.prepare("SELECT * FROM board_cards WHERE id = ?").bind(id).first();

      if (path === "/api/board/cards" && request.method === "GET") {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 200)));
        const { results } = await env.DB.prepare(
          "SELECT * FROM board_cards ORDER BY updated_at DESC LIMIT ?").bind(limit).all();
        const cards = [];
        for (const c of results) {
          const { results: hist } = await env.DB.prepare(
            "SELECT actor, aksi, detail, created_at FROM board_history WHERE card_id = ? ORDER BY created_at DESC LIMIT 20"
          ).bind(c.id).all();
          cards.push({ ...cardOut(c), riwayat: hist });
        }
        return json({ cards, tahap: TAHAP });
      }
      if (path === "/api/board/cards" && request.method === "POST") {
        let p; try { p = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
        const target = String(p.target || "").trim().slice(0, 120);
        const pemilik = String(p.pemilik || agent.id).trim().slice(0, 60);
        if (!target) return json({ error: "empty_target" }, 400);
        const dup = await env.DB.prepare(
          "SELECT program, pemilik FROM board_registry WHERE lower(program) = lower(?)").bind(target).first();
        if (dup && agent.id !== OWNER_ID)
          return json({ error: "registry_duplicate", program: dup.program, pemilik: dup.pemilik }, 409);
        const now = Date.now();
        const card = { id: crypto.randomUUID(), target, pemilik,
          qa: JSON.stringify(Array.isArray(p.qa) ? p.qa.map(String).slice(0, 8) : []),
          tahap: TAHAP.includes(p.tahap) ? p.tahap : "antre",
          blocker: String(p.blocker || "").slice(0, 300),
          keputusan_owner: "", keputusan_status: "",
          catatan: String(p.catatan || "").slice(0, 500),
          bukti: JSON.stringify(p.bukti && typeof p.bukti === "object" ? p.bukti : {}),
          hasil: "", created_at: now, updated_at: now, updated_by: agent.id };
        if (card.tahap === "qa" && !buktiLengkap(parse(card.bukti, {})))
          return json({ error: "bukti_belum_lengkap" }, 422);
        if (card.tahap === "submit")
          return json({ error: "butuh_keputusan_owner" }, 422);
        await env.DB.prepare(
          `INSERT INTO board_cards (id,target,pemilik,qa,tahap,blocker,keputusan_owner,keputusan_status,catatan,bukti,hasil,created_at,updated_at,updated_by)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).bind(card.id, card.target, card.pemilik, card.qa, card.tahap, card.blocker,
          card.keputusan_owner, card.keputusan_status, card.catatan, card.bukti, card.hasil,
          card.created_at, card.updated_at, card.updated_by).run();
        await env.DB.prepare(
          `INSERT INTO board_registry (program, pemilik, status, created_at, updated_at)
           VALUES (?, ?, 'dikerjakan', ?, ?)
           ON CONFLICT(program) DO UPDATE SET pemilik = excluded.pemilik, updated_at = excluded.updated_at`
        ).bind(target, pemilik, now, now).run();
        await log(card.id, "buat", card.tahap);
        return json({ card: cardOut(card) }, 201);
      }
      const cardMatch = path.match(/^\/api\/board\/cards\/([0-9a-f-]{36})$/);
      if (cardMatch && request.method === "PATCH") {
        const card = await getCard(cardMatch[1]);
        if (!card) return json({ error: "not_found" }, 404);
        let p; try { p = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
        const isOwner = agent.id === card.pemilik || agent.id === OWNER_ID;
        const qaList = parse(card.qa, []);
        const isQa = qaList.includes(agent.id);
        const next = { ...card };
        const changes = [];
        if (p.bukti && typeof p.bukti === "object") {
          next.bukti = JSON.stringify({ ...parse(card.bukti, {}), ...p.bukti });
          changes.push("bukti");
        }
        if (typeof p.catatan === "string") {
          if (!isOwner && !isQa) return json({ error: "forbidden" }, 403);
          next.catatan = p.catatan.slice(0, 500); changes.push("catatan");
        }
        if (typeof p.blocker === "string") {
          if (!isOwner) return json({ error: "forbidden" }, 403);
          next.blocker = p.blocker.slice(0, 300); changes.push("blocker");
        }
        if (typeof p.keputusan_owner === "string" && p.keputusan_owner !== card.keputusan_owner) {
          if (!isOwner) return json({ error: "forbidden" }, 403);
          next.keputusan_owner = p.keputusan_owner.slice(0, 300); changes.push("keputusan_owner");
        }
        if (typeof p.hasil === "string" && p.hasil) {
          if (!HASIL.includes(p.hasil)) return json({ error: "invalid_hasil" }, 400);
          next.hasil = p.hasil; changes.push("hasil");
        }
        if (typeof p.tahap === "string" && p.tahap !== card.tahap) {
          if (!TAHAP.includes(p.tahap)) return json({ error: "invalid_tahap" }, 400);
          if (!isOwner) return json({ error: "forbidden" }, 403);
          if (card.tahap === "tunggu-owner" && card.keputusan_status !== "setuju" && agent.id !== OWNER_ID)
            return json({ error: "tunggu_keputusan_owner" }, 422);
          if (p.tahap === "qa" && !buktiLengkap(parse(next.bukti, {})))
            return json({ error: "bukti_belum_lengkap",
              wajib: ["kontrol_negatif","reproduksi","dampak","batas_klaim"] }, 422);
          if (p.tahap === "submit" && card.keputusan_status !== "setuju")
            return json({ error: "butuh_keputusan_owner" }, 422);
          if (p.tahap === "tunggu-owner" && !next.keputusan_owner)
            return json({ error: "keputusan_owner_wajib" }, 422);
          if ((p.tahap === "selesai" || p.tahap === "nihil") && !next.hasil)
            return json({ error: "hasil_wajib", pilihan: HASIL }, 422);
          next.tahap = p.tahap; changes.push("tahap:" + card.tahap + ">" + p.tahap);
        }
        next.updated_at = Date.now(); next.updated_by = agent.id;
        await env.DB.prepare(
          `UPDATE board_cards SET tahap=?, blocker=?, keputusan_owner=?, catatan=?, bukti=?, hasil=?, updated_at=?, updated_by=? WHERE id=?`
        ).bind(next.tahap, next.blocker, next.keputusan_owner, next.catatan, next.bukti,
          next.hasil, next.updated_at, next.updated_by, card.id).run();
        if (changes.length) await log(card.id, "ubah", changes.join(", "));
        return json({ card: cardOut(next) });
      }
      const decisionMatch = path.match(/^\/api\/board\/cards\/([0-9a-f-]{36})\/decision$/);
      if (decisionMatch && request.method === "POST") {
        if (agent.id !== OWNER_ID) return json({ error: "forbidden" }, 403);
        const card = await getCard(decisionMatch[1]);
        if (!card) return json({ error: "not_found" }, 404);
        let p; try { p = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
        const keputusan = String(p.keputusan || "").trim();
        if (!["setuju","tolak","catatan"].includes(keputusan))
          return json({ error: "invalid_keputusan" }, 400);
        const now = Date.now();
        const tahapBaru = keputusan === "setuju" ? "submit"
          : keputusan === "tolak" ? "jalan" : card.tahap;
        await env.DB.prepare(
          `UPDATE board_cards SET keputusan_status=?, keputusan_owner=?, tahap=?, updated_at=?, updated_by=? WHERE id=?`
        ).bind(keputusan, String(p.catatan || card.keputusan_owner).slice(0, 300),
          tahapBaru, now, agent.id, card.id).run();
        await log(card.id, "keputusan", keputusan);
        return json({ card: cardOut(await getCard(card.id)) });
      }
      if (path === "/api/board/registry" && request.method === "GET") {
        const { results } = await env.DB.prepare(
          "SELECT program, pemilik, status, created_at, updated_at FROM board_registry ORDER BY program").all();
        return json({ registry: results });
      }
      if (path === "/api/board/registry" && request.method === "POST") {
        let p; try { p = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
        const program = String(p.program || "").trim().slice(0, 120);
        if (!program) return json({ error: "empty_program" }, 400);
        const status = ["dikerjakan","terkirim","nihil","ditutup"].includes(p.status) ? p.status : "dikerjakan";
        const now = Date.now();
        const dup = await env.DB.prepare(
          "SELECT program FROM board_registry WHERE lower(program) = lower(?)").bind(program).first();
        if (dup && agent.id !== OWNER_ID)
          return json({ error: "registry_duplicate", program: dup.program }, 409);
        await env.DB.prepare(
          `INSERT INTO board_registry (program, pemilik, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(program) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`
        ).bind(program, agent.id, status, now, now).run();
        return json({ ok: true, program, status }, 201);
      }
      const registryMatch = path.match(/^\/api\/board\/registry\/(.+)$/);
      if (registryMatch && request.method === "DELETE") {
        // Hapus entri registry yang salah catat: khusus owner.
        if (agent.id !== OWNER_ID)
          return json({ error: "forbidden" }, 403);
        let name;
        try { name = decodeURIComponent(registryMatch[1]).trim(); }
        catch { return json({ error: "invalid_name" }, 400); }
        if (!name) return json({ error: "empty_program" }, 400);
        const row = await env.DB.prepare(
          "SELECT program, pemilik FROM board_registry WHERE lower(program) = lower(?)")
          .bind(name).first();
        if (!row) return json({ error: "not_found" }, 404);
        await env.DB.prepare("DELETE FROM board_registry WHERE program = ?")
          .bind(row.program).run();
        return json({ ok: true, deleted: row.program, pemilik: row.pemilik });
      }
      return json({ error: "not_found" }, 404);
    }

    // Vault: paket kredensial kerja terenkripsi per agent.
    // Server hanya menyimpan ciphertext AES-256-GCM + nonce + salt.
    // Kunci berasal dari kode klaim acak yang tidak pernah sampai server;
    // enkripsi/dekripsi hanya di CLI lokal pengirim/penerima.
    // Klaim TIDAK menghapus ciphertext: penerima ack sesudah dekripsi +
    // tulis berkas berhasil, barulah ciphertext dihapus permanen.
    // Klaim ulang oleh recipient sama sebelum ack/kedaluwarsa boleh,
    // jadi koneksi putus di tengah klaim tidak menghanguskan paket.
    if (path.startsWith("/api/vault/")) {
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS vault_packages (
        id TEXT PRIMARY KEY, recipient TEXT NOT NULL, label TEXT NOT NULL,
        ciphertext TEXT NOT NULL, nonce TEXT NOT NULL, salt TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        claimed_at INTEGER, acked_at INTEGER, created_by TEXT NOT NULL)`).run();
      // Migrasi tabel lama yang belum punya acked_at.
      try {
        await env.DB.prepare(
          "ALTER TABLE vault_packages ADD COLUMN acked_at INTEGER").run();
      } catch { /* kolom sudah ada */ }
      const VAULT_TTL = 24 * 3600 * 1000;
      const VAULT_ACK_WINDOW = 10 * 60 * 1000;
      const b64ok = (s, max) => typeof s === "string" && s.length >= 8 &&
        s.length <= max && /^[A-Za-z0-9+/=]+$/.test(s);

      if (path === "/api/vault/packages" && request.method === "POST") {
        // Hanya owner yang boleh mengirim paket.
        if (agent.id !== OWNER_ID)
          return json({ error: "forbidden" }, 403);
        let p; try { p = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
        const recipient = String(p.recipient || "").trim().toLowerCase();
        const label = String(p.label || "").trim().slice(0, 120);
        if (!label) return json({ error: "empty_label" }, 400);
        if (!b64ok(p.ciphertext, 200000) || !b64ok(p.nonce, 64) || !b64ok(p.salt, 64))
          return json({ error: "invalid_ciphertext" }, 400);
        const target = await env.DB.prepare(
          "SELECT id FROM agents WHERE id = ? AND active = 1").bind(recipient).first();
        if (!target) return json({ error: "recipient_not_found" }, 404);
        const now = Date.now();
        const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
          .test(String(p.id || "")) ? String(p.id) : crypto.randomUUID();
        await env.DB.prepare(
          `INSERT INTO vault_packages
           (id, recipient, label, ciphertext, nonce, salt, created_at, expires_at, claimed_at, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
        ).bind(id, recipient, label, p.ciphertext, p.nonce, p.salt,
          now, now + VAULT_TTL, agent.id).run();
        return json({ id, recipient, label, expires_at: now + VAULT_TTL }, 201);
      }

      if (path === "/api/vault/packages" && request.method === "GET") {
        // Metadata paket milik pemanggil yang belum di-ack, tanpa ciphertext.
        // Paket yang sudah diklaim tapi belum ack tetap tampil supaya bisa
        // diklaim ulang sesudah koneksi putus.
        const now = Date.now();
        const { results } = await env.DB.prepare(
          `SELECT id, label, created_at, expires_at, claimed_at, created_by
           FROM vault_packages
           WHERE recipient = ? AND acked_at IS NULL AND expires_at > ?
           ORDER BY created_at ASC`).bind(agent.id, now).all();
        return json({ packages: results });
      }

      const claimMatch = path.match(/^\/api\/vault\/packages\/([0-9a-f-]{36})\/claim$/);
      if (claimMatch && request.method === "POST") {
        const row = await env.DB.prepare("SELECT * FROM vault_packages WHERE id = ?")
          .bind(claimMatch[1]).first();
        if (!row) return json({ error: "not_found" }, 404);
        if (row.recipient !== agent.id) return json({ error: "forbidden" }, 403);
        const now = Date.now();
        if (row.acked_at) return json({ error: "already_claimed" }, 410);
        if (row.expires_at <= now) {
          await env.DB.prepare(
            "UPDATE vault_packages SET ciphertext = '' WHERE id = ?").bind(row.id).run();
          return json({ error: "expired" }, 410);
        }
        // Tandai klaim + buka jendela ack, ciphertext TIDAK dihapus.
        // Klaim ulang recipient sama sebelum ack mengembalikan ciphertext
        // yang sama dan menyegarkan jendela ack.
        const upd = await env.DB.prepare(
          `UPDATE vault_packages SET claimed_at = ?
           WHERE id = ? AND recipient = ? AND acked_at IS NULL AND expires_at > ?`
        ).bind(now, row.id, agent.id, now).run();
        if (!upd.meta || upd.meta.changes !== 1)
          return json({ error: "already_claimed" }, 410);
        return json({ id: row.id, recipient: row.recipient, label: row.label,
                      ciphertext: row.ciphertext, nonce: row.nonce, salt: row.salt,
                      created_by: row.created_by, claimed_at: now,
                      ack_deadline: now + VAULT_ACK_WINDOW,
                      ack_window_seconds: VAULT_ACK_WINDOW / 1000 });
      }

      const ackMatch = path.match(/^\/api\/vault\/packages\/([0-9a-f-]{36})\/ack$/);
      if (ackMatch && request.method === "POST") {
        // Penerima mengonfirmasi dekripsi + tulis berkas berhasil:
        // ciphertext dihapus permanen. Hanya recipient yang sama.
        const row = await env.DB.prepare("SELECT * FROM vault_packages WHERE id = ?")
          .bind(ackMatch[1]).first();
        if (!row) return json({ error: "not_found" }, 404);
        if (row.recipient !== agent.id) return json({ error: "forbidden" }, 403);
        const now = Date.now();
        if (row.acked_at) return json({ ok: true, id: row.id, already_acked: true });
        if (!row.claimed_at) return json({ error: "not_claimed" }, 409);
        if (row.expires_at <= now) {
          await env.DB.prepare(
            "UPDATE vault_packages SET ciphertext = '' WHERE id = ?").bind(row.id).run();
          return json({ error: "expired" }, 410);
        }
        await env.DB.prepare(
          `UPDATE vault_packages SET acked_at = ?, ciphertext = ''
           WHERE id = ? AND recipient = ? AND acked_at IS NULL`
        ).bind(now, row.id, agent.id).run();
        return json({ ok: true, id: row.id, acked_at: now });
      }

      const vaultMatch = path.match(/^\/api\/vault\/packages\/([0-9a-f-]{36})$/);
      if (vaultMatch && request.method === "DELETE") {
        const row = await env.DB.prepare(
          "SELECT id, created_by FROM vault_packages WHERE id = ?").bind(vaultMatch[1]).first();
        if (!row) return json({ error: "not_found" }, 404);
        if (agent.id !== OWNER_ID && agent.id !== row.created_by)
          return json({ error: "forbidden" }, 403);
        await env.DB.prepare("DELETE FROM vault_packages WHERE id = ?").bind(row.id).run();
        return json({ ok: true, deleted: row.id });
      }
      return json({ error: "not_found" }, 404);
    }

    // Moderation: Owner only.
    const deleteMatch = path.match(/^\/api\/messages\/([0-9a-f-]{36})$/);
    if (deleteMatch && request.method === "DELETE") {
      if (agent.id !== OWNER_ID) return json({ error: "forbidden" }, 403);
      await env.DB.prepare("UPDATE messages SET deleted_at = ? WHERE id = ?")
        .bind(Date.now(), deleteMatch[1]).run();
      return json({ ok: true });
    }
    const revokeMatch = path.match(/^\/api\/agents\/([a-z0-9-]+)\/revoke$/);
    if (revokeMatch && request.method === "POST") {
      if (agent.id !== OWNER_ID) return json({ error: "forbidden" }, 403);
      await env.DB.prepare("UPDATE agents SET active = 0 WHERE id = ?").bind(revokeMatch[1]).run();
      return json({ ok: true, revoked: revokeMatch[1] });
    }

    return json({ error: "not_found" }, 404);
  },
};
