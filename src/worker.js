// Private temp-mail receiver — Cloudflare Worker v2
// Architecture informed by MIT-licensed Cloudflare temp-mail projects
// (josskixg/jmail and zauberware/tempus): parse MIME before display/OTP
// extraction, store text + HTML separately, and render HTML in a sandbox.
// This implementation is self-contained and keeps the private master-token model.

import { NTFY_FORWARDING } from "./ntfy-config.js";

const DOMAIN = "ottstream.my.id";
const TTL_SECONDS = 3600;
const MAX_PER_ADDRESS = 50;
const MAX_RAW_CHARS = 250000;
const MAX_BODY_CHARS = 120000;

function bytesToLatin1(bytes) {
  let out = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return out;
}

function latin1ToBytes(text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}

function decodeBytes(bytes, charset = "utf-8") {
  const normalized = String(charset || "utf-8").toLowerCase().replace(/^"|"$/g, "");
  try {
    return new TextDecoder(normalized).decode(bytes);
  } catch {
    try { return new TextDecoder("utf-8").decode(bytes); }
    catch { return bytesToLatin1(bytes); }
  }
}

function decodeBase64ToBytes(text) {
  const clean = String(text || "").replace(/[^A-Za-z0-9+/=]/g, "");
  if (!clean) return new Uint8Array();
  try {
    const binary = atob(clean);
    return latin1ToBytes(binary);
  } catch {
    return latin1ToBytes(String(text || ""));
  }
}

function decodeQuotedPrintableToBytes(text) {
  const soft = String(text || "").replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < soft.length; i++) {
    if (soft[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(soft.slice(i + 1, i + 3))) {
      bytes.push(parseInt(soft.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(soft.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

function decodeEncodedWords(value) {
  return String(value || "").replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_, charset, encoding, data) => {
    const bytes = encoding.toLowerCase() === "b"
      ? decodeBase64ToBytes(data)
      : decodeQuotedPrintableToBytes(data.replace(/_/g, " "));
    return decodeBytes(bytes, charset);
  }).replace(/\?=\s+=\?/g, "?==?");
}

function splitHeaders(raw) {
  const match = raw.match(/\r?\n\r?\n/);
  if (!match || match.index === undefined) return { headerText: raw, body: "" };
  return {
    headerText: raw.slice(0, match.index),
    body: raw.slice(match.index + match[0].length),
  };
}

function parseHeaders(headerText) {
  const headers = new Map();
  const unfolded = String(headerText || "").replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = decodeEncodedWords(line.slice(idx + 1).trim());
    if (!headers.has(name)) headers.set(name, []);
    headers.get(name).push(value);
  }
  return headers;
}

function header(headers, name) {
  return headers.get(name.toLowerCase())?.[0] || "";
}

function parseContentType(value) {
  const parts = String(value || "text/plain").split(";");
  const type = parts.shift().trim().toLowerCase() || "text/plain";
  const params = {};
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    let val = part.slice(idx + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    params[key] = decodeEncodedWords(val);
  }
  return { type, params };
}

function decodePartBody(body, encoding, charset) {
  const enc = String(encoding || "").trim().toLowerCase();
  if (enc === "base64") return decodeBytes(decodeBase64ToBytes(body), charset);
  if (enc === "quoted-printable") return decodeBytes(decodeQuotedPrintableToBytes(body), charset);
  return decodeBytes(latin1ToBytes(body), charset);
}

function collectParts(raw, out) {
  const { headerText, body } = splitHeaders(raw);
  const headers = parseHeaders(headerText);
  const contentType = parseContentType(header(headers, "content-type") || "text/plain; charset=utf-8");
  const disposition = header(headers, "content-disposition").toLowerCase();
  const encoding = header(headers, "content-transfer-encoding");

  if (contentType.type.startsWith("multipart/") && contentType.params.boundary) {
    const boundary = contentType.params.boundary;
    const segments = body.split(`--${boundary}`);
    for (const segment of segments.slice(1)) {
      if (segment.startsWith("--")) continue;
      const cleaned = segment.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
      if (cleaned.trim()) collectParts(cleaned, out);
    }
    return;
  }

  const filename = contentType.params.name || (disposition.match(/filename="?([^";]+)"?/) || [])[1] || "";
  const isAttachment = disposition.startsWith("attachment") || (!!filename && !contentType.type.startsWith("text/"));
  if (isAttachment) {
    out.attachments.push({
      filename: filename || "attachment",
      mimeType: contentType.type,
      size: Math.round(body.replace(/\s/g, "").length * 0.75),
    });
    return;
  }

  if (contentType.type === "text/html") {
    out.htmlParts.push(decodePartBody(body, encoding, contentType.params.charset || "utf-8"));
  } else if (contentType.type === "text/plain" || contentType.type === "text/calendar") {
    out.textParts.push(decodePartBody(body, encoding, contentType.params.charset || "utf-8"));
  }
}

function decodeHtmlEntities(text) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–" };
  return String(text || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&([a-z]+);/gi, (m, name) => named[name.toLowerCase()] ?? m);
}

function htmlToText(html) {
  return decodeHtmlEntities(String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|head|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|section|article|table)>/gi, "\n")
    .replace(/<[^>]+>/g, " "))
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

function extractLinks(text, html) {
  const links = [];
  const seen = new Set();
  const add = (rawUrl, label = "") => {
    const url = decodeHtmlEntities(String(rawUrl || "")).trim().replace(/[),.;]+$/, "");
    if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    links.push({ url, label: decodeHtmlEntities(label).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) });
  };
  for (const match of String(html || "").matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) add(match[1], match[2]);
  for (const match of String(text || "").matchAll(/https?:\/\/[^\s<>"']+/gi)) add(match[0]);
  return links.slice(0, 20);
}

function parseEmail(rawInput) {
  const raw = typeof rawInput === "string" ? rawInput : bytesToLatin1(rawInput || new Uint8Array());
  const { headerText } = splitHeaders(raw);
  const headers = parseHeaders(headerText);
  const out = { textParts: [], htmlParts: [], attachments: [] };
  collectParts(raw, out);

  const html = out.htmlParts.join("\n").slice(0, MAX_BODY_CHARS);
  let text = out.textParts.join("\n\n").trim();
  if (!text && html) text = htmlToText(html);
  text = text.slice(0, MAX_BODY_CHARS);

  const subject = header(headers, "subject").replace(/\s+/g, " ").trim();
  const from = header(headers, "from").replace(/\s+/g, " ").trim();
  const otpResult = extractOtp({ subject, text, htmlText: htmlToText(html) });

  return {
    subject,
    from,
    text,
    html,
    links: extractLinks(text, html),
    attachments: out.attachments,
    otp: otpResult.otp,
    otpCandidates: otpResult.candidates,
  };
}

function normalizeForOtp(text) {
  return decodeHtmlEntities(String(text || ""))
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ");
}

function extractOtp({ subject = "", text = "", htmlText = "" } = {}) {
  const sources = [
    { name: "subject", text: normalizeForOtp(subject), base: 55 },
    { name: "text", text: normalizeForOtp(text), base: 35 },
    { name: "html", text: normalizeForOtp(htmlText), base: 25 },
  ];
  const candidates = new Map();
  const keyword = "(?:one[- ]?time\\s*(?:password|passcode|code|pin)?|otp|verification\\s*(?:code|pin)?|security\\s*(?:code|pin)?|login\\s*(?:code|pin)?|sign[- ]?in\\s*(?:code|pin)?|authentication\\s*(?:code|pin)?|confirmation\\s*(?:code|pin)?|passcode|pin|code)";
  const numeric = "(\\d{3}[- ]\\d{3}|\\d{4}[- ]\\d{4}|\\d{4,8})";
  const alphaNumeric = "([A-Z0-9]{4,10})";

  const addCandidate = (rawCode, source, index, score, reason) => {
    const code = String(rawCode || "").replace(/[- ]/g, "").toUpperCase();
    if (!/^(?:\d{4,8}|(?=.*\d)(?=.*[A-Z])[A-Z0-9]{4,10})$/.test(code)) return;
    const context = source.text.slice(Math.max(0, index - 90), index + rawCode.length + 90).toLowerCase();
    let adjusted = score;
    if (/^\d{6}$/.test(code)) adjusted += 22;
    else if (/^\d{4,5}$/.test(code)) adjusted += 14;
    else if (/^\d{7,8}$/.test(code)) adjusted += 8;
    if (/(order|invoice|tracking|reference|account|card ending|phone|mobile|amount|total|price|₹|\$|€|%|copyright|©)/.test(context)) adjusted -= 70;
    if (/\b(?:19|20)\d{2}\b/.test(code) && /(year|date|copyright|©|valid|expires|expiry)/.test(context)) adjusted -= 80;
    if (new RegExp(`\\b${code}\\b`).test(source.text.slice(0, index) + source.text.slice(index + rawCode.length))) adjusted += 8;

    const existing = candidates.get(code);
    if (!existing || adjusted > existing.score) {
      candidates.set(code, { code, score: adjusted, source: source.name, reason });
    } else {
      existing.score += 4;
    }
  };

  for (const source of sources) {
    if (!source.text) continue;

    const labelledAfter = new RegExp(`\\b${keyword}\\b[^A-Za-z0-9]{0,35}(?:is|:|=|-|–|—)?[^A-Za-z0-9]{0,20}${numeric}\\b`, "gi");
    for (const match of source.text.matchAll(labelledAfter)) {
      addCandidate(match[1], source, match.index + match[0].lastIndexOf(match[1]), source.base + 95, "labelled");
    }

    const labelledBefore = new RegExp(`\\b${numeric}\\b[^A-Za-z0-9]{0,25}(?:is\\s+(?:your|the)\\s+)?${keyword}\\b`, "gi");
    for (const match of source.text.matchAll(labelledBefore)) {
      addCandidate(match[1], source, match.index, source.base + 90, "labelled");
    }

    const labelledAlpha = new RegExp(`\\b${keyword}\\b[^A-Za-z0-9]{0,35}(?:is|:|=|-|–|—)?[^A-Za-z0-9]{0,20}${alphaNumeric}\\b`, "gi");
    for (const match of source.text.matchAll(labelledAlpha)) {
      if (/\d/.test(match[1]) && /[A-Za-z]/.test(match[1])) {
        addCandidate(match[1], source, match.index + match[0].lastIndexOf(match[1]), source.base + 82, "labelled alphanumeric");
      }
    }

    for (const line of source.text.split(/\n+/)) {
      const trimmed = line.trim();
      const standalone = trimmed.match(/^(?:otp|code|pin)?\s*[:\-]?\s*(\d{3}[- ]\d{3}|\d{4}[- ]\d{4}|\d{4,8})$/i);
      if (standalone) addCandidate(standalone[1], source, source.text.indexOf(line), source.base + 55, "standalone");
    }

    if (source.name === "subject") {
      for (const match of source.text.matchAll(/\b(\d{3}[- ]\d{3}|\d{4}[- ]\d{4}|\d{4,8})\b/g)) {
        addCandidate(match[1], source, match.index, source.base + 35, "subject number");
      }
    }
  }

  const ranked = [...candidates.values()]
    .filter((candidate) => candidate.score >= 45)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
  return { otp: ranked[0]?.code || null, candidates: ranked };
}

async function prune(env, address) {
  const cutoff = new Date(Date.now() - TTL_SECONDS * 1000).toISOString();
  if (address) {
    await env.DB.prepare("DELETE FROM messages WHERE recipient = ? AND received_at < ?")
      .bind(address.toLowerCase(), cutoff).run();
  } else {
    await env.DB.prepare("DELETE FROM messages WHERE received_at < ?").bind(cutoff).run();
  }
}

function timingSafeEqual(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  return diff === 0;
}

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}

const ENGLISH_FIRST_NAMES = ["john","james","michael","david","daniel","matthew","andrew","ryan","kevin","brian","mark","paul","peter","adam","ethan","noah","liam","oliver","henry","george","emma","olivia","sophia","ava","mia","ella","grace","chloe","lily","hannah","sarah","emily","jessica","laura","rachel","megan","katie","anna","julia","victoria"];
const ENGLISH_LAST_NAMES = ["doe","smith","johnson","brown","taylor","miller","davis","wilson","moore","anderson","thomas","jackson","white","harris","martin","clark","lewis","walker","hall","allen","young","king","wright","scott","green","baker","adams","nelson","hill","campbell","mitchell","carter","roberts","turner","phillips","parker","evans","edwards","collins"];
const HINDU_FIRST_NAMES = ["aarav","arjun","aditya","rohan","vihaan","reyansh","krishna","shiva","vishnu","rahul","amit","nikhil","varun","karan","manav","yash","dev","ishaan","aarush","ananya","priya","sneha","kavya","meera","ishita","pooja","neha","riya","anjali","divya","shreya","aditi","nisha","rekha","sunita","geeta","lakshmi","saraswati","parvati","durga","radha","sita"];
const HINDU_LAST_NAMES = ["sharma","verma","gupta","patel","kumar","yadav","mishra","tiwari","pandey","joshi","mehta","shah","kapoor","malhotra","khanna","arora","bhatt","rao","reddy","nair","menon","iyer","pillai","desai","kulkarni","patil","chavan","pawar","jadhav","bose","banerjee","chatterjee","mukherjee","das","ghosh","sen","roy","dutta","chakraborty","singh"];

function cleanLocalPart(value) {
  return String(value || "").toLowerCase().trim().replace(/@.*$/, "")
    .replace(/[^a-z0-9._-]/g, "").replace(/^[._-]+|[._-]+$/g, "").slice(0, 64);
}

function pick(list) {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return list[bytes[0] % list.length];
}

function namedLocalPart() {
  const english = pick([true, false]);
  const first = english ? pick(ENGLISH_FIRST_NAMES) : pick(HINDU_FIRST_NAMES);
  const last = english ? pick(ENGLISH_LAST_NAMES) : pick(HINDU_LAST_NAMES);
  return `${first}_${last}`;
}

async function ensureInboxRegistry(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS inbox_registry (address TEXT PRIMARY KEY, created_at TEXT NOT NULL)"
  ).run();
}

async function reserveInbox(env, address) {
  await ensureInboxRegistry(env);
  const result = await env.DB.prepare(
    "INSERT OR IGNORE INTO inbox_registry (address, created_at) VALUES (?, ?)"
  ).bind(address, new Date().toISOString()).run();
  return Boolean(result?.meta?.changes);
}

async function createNamedInbox(env) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const local = namedLocalPart();
    const address = `${local}@${DOMAIN}`;
    if (await reserveInbox(env, address)) return address;
  }
  const local = `${namedLocalPart()}${Math.floor(10 + Math.random() * 90)}`;
  const address = `${local}@${DOMAIN}`;
  await reserveInbox(env, address);
  return address;
}

function messageForApi(row) {
  let parsed = null;
  if (!row.text_body && !row.html_body && row.body) {
    try { parsed = parseEmail(row.body); } catch { parsed = null; }
  }
  const text = row.text_body || parsed?.text || "";
  const html = row.html_body || parsed?.html || "";
  const otpResult = extractOtp({ subject: row.subject || parsed?.subject || "", text, htmlText: htmlToText(html) });
  let links = [];
  let attachments = [];
  try { links = JSON.parse(row.links_json || "[]"); } catch { links = parsed?.links || extractLinks(text, html); }
  try { attachments = JSON.parse(row.attachments_json || "[]"); } catch { attachments = parsed?.attachments || []; }
  if (!links.length) links = parsed?.links || extractLinks(text, html);

  return {
    id: row.id,
    recipient: row.recipient,
    sender: row.sender || parsed?.from || "",
    subject: row.subject || parsed?.subject || "(no subject)",
    text,
    html,
    links,
    attachments,
    otp: otpResult.otp,
    otpCandidates: otpResult.candidates,
    receivedAt: row.received_at,
    expiresAt: new Date(new Date(row.received_at).getTime() + TTL_SECONDS * 1000).toISOString(),
  };
}

function shouldForwardToNtfy(recipient) {
  if (!NTFY_FORWARDING.enabled || !NTFY_FORWARDING.endpoint) return false;
  const target = String(recipient || "").toLowerCase().trim();
  return (NTFY_FORWARDING.addresses || []).some((entry) => {
    const pattern = String(entry || "").toLowerCase().trim();
    if (!pattern) return false;
    if (pattern.startsWith("*@")) return target.endsWith(pattern.slice(1));
    return target === pattern;
  });
}

async function notifyNtfy(env, { recipient, sender, subject, otp, text, links }) {
  const lines = [
    `To: ${recipient}`,
    `From: ${sender || "(unknown)"}`,
    `Subject: ${subject || "(no subject)"}`,
  ];
  if (NTFY_FORWARDING.includeOtp && otp) lines.push(`OTP: ${otp}`);
  const preview = String(text || "").replace(/\s+/g, " ").trim()
    .slice(0, NTFY_FORWARDING.bodyPreviewChars || 500);
  if (preview) lines.push("", preview);
  const firstLink = (links || [])[0]?.url;
  if (firstLink) lines.push("", firstLink);

  const headers = {
    "content-type": "text/plain; charset=utf-8",
    "title": `New mail for ${recipient}`.replace(/[^\x20-\x7e]/g, ""),
    "priority": NTFY_FORWARDING.priority || "default",
    "tags": (NTFY_FORWARDING.tags || ["email"]).join(","),
  };
  if (env.NTFY_TOKEN) headers.authorization = `Bearer ${env.NTFY_TOKEN}`;

  const response = await fetch(NTFY_FORWARDING.endpoint, {
    method: "POST",
    headers,
    body: lines.join("\n"),
  });
  if (!response.ok) throw new Error(`ntfy publish failed: HTTP ${response.status}`);
}

export default {
  async email(message, env, ctx) {
    const recipient = (message.to || "").toLowerCase();
    const chunks = [];
    let total = 0;
    for await (const chunk of message.raw) {
      chunks.push(chunk);
      total += chunk.length;
      if (total > 1500000) break;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }

    const raw = bytesToLatin1(merged);
    const parsed = parseEmail(raw);
    const sender = message.from || parsed.from || "";

    ctx.waitUntil((async () => {
      await prune(env, recipient);
      await env.DB.prepare(
        `INSERT INTO messages
          (recipient, sender, subject, body, text_body, html_body, links_json, attachments_json, otp, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        recipient,
        sender.slice(0, 300),
        (parsed.subject || "(no subject)").slice(0, 500),
        raw.slice(0, MAX_RAW_CHARS),
        parsed.text,
        parsed.html,
        JSON.stringify(parsed.links),
        JSON.stringify(parsed.attachments),
        parsed.otp,
        new Date().toISOString(),
      ).run();

      const { results } = await env.DB.prepare(
        "SELECT id FROM messages WHERE recipient = ? ORDER BY received_at DESC LIMIT 1 OFFSET ?"
      ).bind(recipient, MAX_PER_ADDRESS).all();
      if (results?.[0]) {
        await env.DB.prepare("DELETE FROM messages WHERE recipient = ? AND id <= ?")
          .bind(recipient, results[0].id).run();
      }

      if (shouldForwardToNtfy(recipient)) {
        try {
          await notifyNtfy(env, {
            recipient,
            sender,
            subject: parsed.subject,
            otp: parsed.otp,
            text: parsed.text,
            links: parsed.links,
          });
        } catch {
          // Notification failure must never affect mail storage.
        }
      }
    })());
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.CREATE_TOKEN || !env.READ_TOKEN) {
      return json({ error: "Server misconfigured: CREATE_TOKEN / READ_TOKEN not set." }, 500);
    }

    const createToken = request.headers.get("X-Create-Token") || "";
    const canCreate = timingSafeEqual(createToken, env.CREATE_TOKEN);

    if (url.pathname === "/api/verify-create" && request.method === "POST") {
      return canCreate ? json({ ok: true }) : json({ error: "invalid create token" }, 401);
    }

    if (url.pathname === "/api/create" && request.method === "POST") {
      if (!canCreate) return json({ error: "create token required" }, 401);
      let payload = {};
      try { payload = await request.json(); } catch { payload = {}; }
      const requestedLocal = cleanLocalPart(payload.local);
      let address;
      if (requestedLocal) {
        address = `${requestedLocal}@${DOMAIN}`;
        await reserveInbox(env, address);
      } else {
        address = await createNamedInbox(env);
      }
      const readToken = env.READ_TOKEN;
      const mailboxPath = `/?email=${encodeURIComponent(address)}&token=${encodeURIComponent(readToken)}`;
      return json({ address, readToken, mailboxPath });
    }

    if (url.pathname === "/api/mail" && request.method === "GET") {
      const address = (url.searchParams.get("address") || "").toLowerCase().trim();
      if (!address.endsWith(`@${DOMAIN}`)) return json({ error: `address must end with @${DOMAIN}` }, 400);
      const givenReadToken = request.headers.get("X-Read-Token") || url.searchParams.get("token") || "";
      if (!canCreate && !timingSafeEqual(givenReadToken, env.READ_TOKEN)) {
        return json({ error: "invalid read token" }, 401);
      }
      await prune(env, address);
      const { results } = await env.DB.prepare(
        `SELECT id, recipient, sender, subject, body, text_body, html_body,
                links_json, attachments_json, otp, received_at
         FROM messages WHERE recipient = ? ORDER BY received_at DESC, id DESC LIMIT ?`
      ).bind(address, MAX_PER_ADDRESS).all();
      return json({ address, domain: DOMAIN, messages: (results || []).map(messageForApi), serverTime: new Date().toISOString() });
    }

    if (url.pathname === "/api/mail" && request.method === "DELETE") {
      if (!canCreate) return json({ error: "create token required" }, 401);
      const address = (url.searchParams.get("address") || "").toLowerCase().trim();
      const id = Number(url.searchParams.get("id") || 0);
      if (!address.endsWith(`@${DOMAIN}`)) return json({ error: "invalid address" }, 400);
      if (id) {
        await env.DB.prepare("DELETE FROM messages WHERE recipient = ? AND id = ?").bind(address, id).run();
      } else {
        await env.DB.prepare("DELETE FROM messages WHERE recipient = ?").bind(address).run();
      }
      return json({ ok: true });
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(UI_HTML, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; frame-src 'self' blob: data:; connect-src 'self'; base-uri 'none'; form-action 'self'",
        },
      });
    }

    return json({ error: "not found" }, 404);
  },
};

const UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Private Temp Mail — ottstream.my.id</title>
<style>
  :root{--bg:#f4f6fb;--panel:#fff;--panel2:#eef2f8;--text:#172033;--muted:#68758d;--line:#dfe6f0;--brand:#5b5bd6;--brand2:#7c3aed;--good:#087f5b;--warn:#b45309;--danger:#c92a2a;--shadow:0 18px 50px rgba(31,41,70,.12);--radius:18px}
  html[data-theme="dark"]{--bg:#0c1020;--panel:#151a2d;--panel2:#1d243c;--text:#eef2ff;--muted:#a7b0c5;--line:#2a3350;--brand:#818cf8;--brand2:#a78bfa;--good:#51cf66;--warn:#ffa94d;--danger:#ff8787;--shadow:0 18px 50px rgba(0,0,0,.35)}
  *{box-sizing:border-box} [hidden]{display:none!important} body{margin:0;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:radial-gradient(circle at top left,rgba(91,91,214,.18),transparent 34rem),var(--bg);color:var(--text);min-height:100vh}
  button,input,select{font:inherit} button{cursor:pointer} .shell{max-width:1240px;margin:0 auto;padding:22px}
  .topbar{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:18px}.brand{display:flex;align-items:center;gap:12px}.logo{width:44px;height:44px;border-radius:14px;display:grid;place-items:center;color:#fff;font-weight:900;background:linear-gradient(135deg,var(--brand),var(--brand2));box-shadow:var(--shadow)}h1{font-size:1.35rem;margin:0}.sub{color:var(--muted);font-size:.9rem;margin-top:2px}
  .icon-btn,.btn{border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:12px;padding:10px 14px;font-weight:700}.btn.primary{background:linear-gradient(135deg,var(--brand),var(--brand2));color:#fff;border:0}.btn.danger{color:var(--danger)}.btn:disabled{opacity:.55;cursor:wait}
  .hero,.bottom-tools,.home-mailbox{background:var(--panel);border:1px solid var(--line);border-radius:24px;box-shadow:var(--shadow);padding:20px;margin-bottom:18px}.bottom-tools{margin-top:18px;margin-bottom:0}.bottom-tools .switch-box{margin-top:0;padding-top:0;border-top:0}.home-mailbox p{color:var(--muted);line-height:1.55;margin:10px 0 0}.label{font-size:.78rem;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);font-weight:800}
  .address-row{display:flex;gap:10px;margin-top:10px;flex-wrap:wrap}.address{flex:1 1 420px;display:flex;align-items:center;gap:8px;background:var(--panel2);border:1px solid var(--line);border-radius:16px;padding:8px 8px 8px 16px;min-width:0}.address input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:var(--text);font-size:1.05rem;font-weight:750}.domain{color:var(--muted);font-weight:700;white-space:nowrap}
  .meta{display:flex;gap:10px;flex-wrap:wrap;margin-top:14px;color:var(--muted);font-size:.9rem}.pill{border:1px solid var(--line);background:var(--panel2);border-radius:999px;padding:6px 10px}.pill strong{color:var(--text)}
  .home-grid{display:grid;grid-template-columns:1fr 1fr;gap:18px;margin-bottom:18px}.home-card{background:var(--panel);border:1px solid var(--line);border-radius:24px;box-shadow:var(--shadow);padding:24px}.home-card h2{margin:0 0 8px;font-size:1.25rem}.home-card p{color:var(--muted);line-height:1.55;margin:0 0 18px}.field{display:grid;gap:7px;margin-bottom:14px}.field label{font-size:.82rem;font-weight:800;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}.field input{width:100%;border:1px solid var(--line);background:var(--panel2);color:var(--text);border-radius:12px;padding:12px 13px;outline:0}
  .current-row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:10px}.current-address{flex:1 1 420px;background:var(--panel2);border:1px solid var(--line);border-radius:16px;padding:15px 16px;font-size:1.08rem;font-weight:800;overflow-wrap:anywhere}
  .switch-box{margin-top:16px;padding-top:16px;border-top:1px solid var(--line)}.switch-title{font-weight:850;margin-bottom:10px}.pending-note{margin-top:11px;border:1px solid rgba(180,83,9,.4);background:rgba(180,83,9,.1);color:var(--warn);border-radius:12px;padding:10px 12px;font-weight:700;line-height:1.45}
  .create-box{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:16px;padding-top:16px;border-top:1px solid var(--line)}.create-box input{flex:1 1 260px;border:1px solid var(--line);background:var(--panel2);color:var(--text);border-radius:12px;padding:11px 13px;outline:0}.create-note{color:var(--muted);font-size:.9rem;flex:1 1 280px;line-height:1.45}
  .recent{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}.chip{border:1px solid var(--line);background:transparent;color:var(--muted);border-radius:999px;padding:6px 10px;font-size:.86rem}.chip:hover{color:var(--text);border-color:var(--brand)}
  .layout{display:grid;grid-template-columns:minmax(320px,430px) 1fr;gap:18px;align-items:start}.card{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);overflow:hidden}
  .card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 18px;border-bottom:1px solid var(--line)}.card-head h2{font-size:1rem;margin:0}.search{width:100%;border:1px solid var(--line);background:var(--panel2);color:var(--text);border-radius:12px;padding:10px 12px;outline:0}
  .list-tools{padding:12px 14px;border-bottom:1px solid var(--line);display:grid;gap:10px}.toggle{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:.9rem}
  .messages{max-height:68vh;overflow:auto}.message{width:100%;text-align:left;border:0;border-bottom:1px solid var(--line);background:transparent;color:var(--text);padding:15px 16px;display:block}.message:hover,.message.active{background:var(--panel2)}.message-top{display:flex;justify-content:space-between;gap:10px}.sender{font-weight:800;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.time{color:var(--muted);font-size:.82rem;white-space:nowrap}.subject{font-weight:700;margin-top:5px;overflow-wrap:anywhere}.preview{color:var(--muted);font-size:.9rem;line-height:1.45;margin-top:5px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.badges{display:flex;gap:6px;flex-wrap:wrap;margin-top:9px}.badge{font-size:.76rem;font-weight:800;border-radius:999px;padding:4px 8px;background:rgba(91,91,214,.13);color:var(--brand)}.badge.new{background:rgba(8,127,91,.14);color:var(--good)}
  .empty{padding:42px 24px;text-align:center;color:var(--muted)}.empty .big{font-size:2.2rem;margin-bottom:8px}.detail{min-height:520px}.detail-body{padding:20px}.detail h2{margin:0 0 8px;font-size:1.35rem;overflow-wrap:anywhere}.from{color:var(--muted);overflow-wrap:anywhere}
  .otp-card{margin:18px 0;border:1px solid rgba(91,91,214,.35);background:linear-gradient(135deg,rgba(91,91,214,.14),rgba(124,58,237,.08));border-radius:18px;padding:18px;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}.otp-code{font-size:2.2rem;line-height:1;font-weight:900;letter-spacing:.14em}.otp-note{color:var(--muted);font-size:.88rem;margin-top:6px}.alternatives{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
  .links{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0}.link-btn{display:inline-flex;align-items:center;gap:7px;text-decoration:none;border-radius:12px;padding:10px 13px;background:var(--brand);color:#fff;font-weight:800;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .tabs{display:flex;gap:8px;border-bottom:1px solid var(--line);margin-top:18px}.tab{border:0;background:transparent;color:var(--muted);font-weight:800;padding:11px 13px;border-bottom:3px solid transparent}.tab.active{color:var(--brand);border-color:var(--brand)}
  .text-body{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.65;padding:18px 2px;font-size:.98rem}.preview-frame{width:100%;height:560px;border:1px solid var(--line);border-radius:14px;background:#fff;margin-top:16px}
  .toast{position:fixed;left:50%;bottom:24px;transform:translate(-50%,20px);background:#172033;color:#fff;border-radius:999px;padding:11px 16px;font-weight:800;opacity:0;pointer-events:none;transition:.2s;z-index:20;box-shadow:var(--shadow)}.toast.show{opacity:1;transform:translate(-50%,0)}
  .status-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--good);margin-right:6px}.status-dot.loading{background:var(--warn)}
  @media(max-width:900px){.shell{padding:14px}.home-grid{grid-template-columns:1fr}.layout{grid-template-columns:1fr}.layout .detail{order:-1}.messages{max-height:42vh}.detail{min-height:0}.address{flex-basis:100%}.otp-code{font-size:1.8rem}}
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="brand"><div class="logo">@</div><div><h1>Private Temp Mail</h1><div class="sub">ottstream.my.id · mail expires after 1 hour</div></div></div>
    <button class="icon-btn" id="themeBtn" type="button">Theme</button>
  </header>

  <section class="home-mailbox" id="homeMailbox" hidden>
    <div class="label">Mailbox</div>
    <div class="current-row">
      <div class="current-address" id="homeMailboxAddress">No inbox open</div>
    </div>
    <p id="homeMailboxNote">Open an inbox with the read token below, or create a new inbox below. Once opened, your mail and the latest OTP appear here at the top.</p>
  </section>

  <section class="home-grid" id="homeView" hidden>
    <div class="home-card">
      <h2>Open Inbox</h2>
      <p>Read an existing inbox with its email address and the shared read token.</p>
      <div class="field"><label for="homeOpenEmail">Email address</label><input id="homeOpenEmail" autocomplete="off" spellcheck="false" placeholder="john_doe@ottstream.my.id"></div>
      <div class="field"><label for="homeReadToken">Read token</label><input id="homeReadToken" type="password" autocomplete="off" placeholder="Enter read token"></div>
      <button class="btn primary" id="homeOpenBtn" type="button">Open Inbox</button>
    </div>
    <div class="home-card">
      <h2>Create Inbox</h2>
      <p>Create a new named inbox, like john_doe@ottstream.my.id. Nothing is created until you click Create Inbox.</p>
      <div class="field"><label for="homeCreateToken">Create token</label><input id="homeCreateToken" type="password" autocomplete="off" placeholder="Enter create token"></div>
      <button class="btn primary" id="homeCreateBtn" type="button">Create Inbox</button>
    </div>
  </section>

  <div id="workspaceView" hidden>
  <section class="hero">
    <div class="label">Current inbox</div>
    <div class="current-row">
      <div class="current-address" id="currentAddress">No inbox open</div>
      <button class="btn primary" id="copyAddress" type="button">Copy email</button>
      <button class="btn" id="copyMailboxLink" type="button">Copy mailbox link</button>
    </div>
    <div class="meta">
      <span class="pill"><span class="status-dot" id="statusDot"></span><strong id="status">Ready</strong></span>
      <span class="pill">Auto-refresh <strong id="countdown">5s</strong></span>
      <span class="pill">Messages <strong id="count">0</strong></span>
      <span class="pill" id="accessMode">Read-only mailbox</span>
    </div>
  </section>

  <main class="layout">
    <section class="card">
      <div class="card-head"><h2>Inbox</h2><div><button class="btn" id="refresh" type="button">Refresh</button> <button class="btn danger" id="clear" type="button">Clear</button></div></div>
      <div class="list-tools">
        <input class="search" id="search" placeholder="Search sender, subject, OTP or text">
        <label class="toggle"><input type="checkbox" id="autoRefresh" checked> Auto-refresh every 5 seconds</label>
      </div>
      <div class="messages" id="messages"></div>
    </section>

    <section class="card detail">
      <div class="card-head"><h2>Message</h2><button class="btn danger" id="deleteOne" type="button" disabled>Delete</button></div>
      <div id="detail"></div>
    </section>
  </main>

  <section class="bottom-tools">
    <div class="switch-box" id="switchBox">
      <div class="switch-title">Open another inbox or create a new one</div>
      <div class="address-row">
        <div class="address"><input id="localPart" autocomplete="off" spellcheck="false" aria-label="Inbox name to open"><span class="domain">@ottstream.my.id</span></div>
        <button class="btn" id="openInbox" type="button">Open inbox</button>
        <button class="btn" id="generate" type="button">Create named inbox</button>
      </div>
      <div class="pending-note" id="pendingNote" hidden></div>
    </div>
    <div class="create-box">
      <input id="createToken" type="password" autocomplete="off" placeholder="Create token (only needed to create/open another inbox)">
      <button class="btn primary" id="unlockCreate" type="button">Unlock create</button>
      <button class="btn" id="lockCreate" type="button" hidden>Lock create</button>
      <div class="create-note">Mailbox links use the shared read token. The create token is separate, entered only here, and kept for this browser tab.</div>
    </div>
    <div class="recent" id="recent"></div>
  </section>
  </div>
</div>
<div class="toast" id="toast"></div>

<script>
const DOMAIN = "ottstream.my.id";
const params = new URLSearchParams(location.search);
let readToken = params.get("token") || "";
let createToken = sessionStorage.getItem("tempMailCreateToken") || "";
let canCreate = false;
const els = Object.fromEntries(["homeView","homeMailbox","homeMailboxAddress","homeMailboxNote","workspaceView","homeOpenEmail","homeReadToken","homeOpenBtn","homeCreateToken","homeCreateBtn","currentAddress","switchBox","pendingNote","localPart","copyAddress","copyMailboxLink","generate","openInbox","createToken","unlockCreate","lockCreate","accessMode","status","statusDot","countdown","count","recent","messages","detail","refresh","clear","search","autoRefresh","deleteOne","themeBtn","toast"].map(id => [id, document.getElementById(id)]));
let address = "";
let messages = [];
let selectedId = null;
let seenIds = new Set(JSON.parse(localStorage.getItem("tempMailSeen") || "[]"));
let seconds = 5;
let loading = false;

function toast(message){ els.toast.textContent = message; els.toast.classList.add("show"); setTimeout(()=>els.toast.classList.remove("show"),2200); }
async function copyText(text,label){ try{ await navigator.clipboard.writeText(text); toast(label + " copied"); }catch{ toast("Copy failed — select and copy manually"); } }
function escapeHtml(value){ return String(value ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function cleanLocal(value){ return String(value||"").toLowerCase().trim().replace(/@.*$/,"").replace(/[^a-z0-9._-]/g,"").slice(0,64); }
function setAddress(local, load=true, nextReadToken=null){
  const clean = cleanLocal(local);
  if(!clean) return;
  els.localPart.value = clean;
  address = clean + "@" + DOMAIN;
  els.currentAddress.textContent = address;
  if(nextReadToken !== null) readToken = nextReadToken;
  const next = new URL(location.href);
  next.searchParams.set("email", address);
  if(readToken) next.searchParams.set("token", readToken); else next.searchParams.delete("token");
  history.replaceState(null,"",next);
  els.homeView.hidden = true;
  els.homeMailbox.hidden = true;
  els.workspaceView.hidden = false;
  if(canCreate) saveRecent(address);
  updateAccessUi();
  if(load) loadInbox();
}
function showHome(){
  address = "";
  els.currentAddress.textContent = "No inbox open";
  const pendingLocal = cleanLocal(els.homeOpenEmail.value);
  els.homeMailboxAddress.textContent = pendingLocal ? pendingLocal + "@" + DOMAIN : "No inbox open";
  els.homeMailboxNote.textContent = pendingLocal
    ? "Enter the read token below to open this mailbox. Once opened, your mail and the latest OTP appear here at the top."
    : "Open an inbox with the read token below, or create a new inbox below. Once opened, your mail and the latest OTP appear here at the top.";
  els.homeView.hidden = false;
  els.homeMailbox.hidden = false;
  els.workspaceView.hidden = true;
  updateAccessUi();
}
function updatePending(){
  const draft = cleanLocal(els.localPart.value);
  const currentLocal = cleanLocal(address);
  const pending = canCreate && draft && draft !== currentLocal;
  els.pendingNote.hidden = !pending;
  if(pending){
    els.pendingNote.textContent = "Not opened yet — you are still viewing " + address + ". Click Open inbox to switch to " + draft + "@" + DOMAIN + ". Copy buttons still copy the current inbox.";
    els.openInbox.textContent = "Open " + draft + "@" + DOMAIN;
  }else{
    els.openInbox.textContent = "Open inbox";
  }
}
function mailboxLink(){
  if(!address || !readToken) return "";
  return location.origin + "/?email=" + encodeURIComponent(address) + "&token=" + encodeURIComponent(readToken);
}
function updateAccessUi(){
  els.switchBox.style.display = canCreate ? "block" : "none";
  els.localPart.disabled = !canCreate;
  els.generate.disabled = !canCreate;
  els.openInbox.disabled = !canCreate;
  updatePending();
  els.clear.disabled = !canCreate || !messages.length;
  els.deleteOne.disabled = !canCreate || !selectedId;
  els.copyAddress.disabled = !address;
  els.copyMailboxLink.disabled = !mailboxLink();
  els.lockCreate.hidden = !canCreate;
  els.unlockCreate.hidden = canCreate;
  els.createToken.hidden = canCreate;
  els.accessMode.textContent = canCreate ? "Create unlocked" : "Read-only mailbox";
  els.recent.style.display = canCreate ? "flex" : "none";
}
function saveRecent(addr){
  let recent = JSON.parse(localStorage.getItem("tempMailRecent") || "[]").filter(x=>x!==addr);
  recent.unshift(addr); recent = recent.slice(0,8);
  localStorage.setItem("tempMailRecent", JSON.stringify(recent));
  els.recent.innerHTML = recent.map(x=>'<button class="chip" type="button" data-address="'+escapeHtml(x)+'">'+escapeHtml(x)+'</button>').join("");
  els.recent.querySelectorAll("[data-address]").forEach(btn=>btn.addEventListener("click",()=>createOrOpen(btn.dataset.address)));
}
function relativeTime(iso){
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const mins = Math.floor(diff/60000);
  if(mins < 1) return "just now";
  if(mins < 60) return mins + "m ago";
  return Math.floor(mins/60) + "h ago";
}
function expiryText(iso){
  const mins = Math.max(0, Math.ceil((new Date(iso).getTime()-Date.now())/60000));
  return "expires in " + mins + "m";
}
async function api(path, options={}){
  const headers = {...(options.headers||{})};
  if(readToken) headers["X-Read-Token"] = readToken;
  if(createToken) headers["X-Create-Token"] = createToken;
  if(options.body) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {...options, headers});
  const data = await response.json().catch(()=>({}));
  if(!response.ok) throw new Error(data.error || ("Request failed: " + response.status));
  return data;
}
async function createOrOpen(local){
  if(!canCreate){ toast("Enter the create token first"); els.createToken.focus(); return; }
  const requested = cleanLocal(local);
  const data = await api("/api/create", {method:"POST", body:JSON.stringify(requested ? {local:requested} : {})});
  selectedId = null; messages = [];
  setAddress(data.address, true, data.readToken);
  return data;
}
async function verifyCreateToken(value, quiet=false){
  createToken = String(value || "").trim();
  if(!createToken){ canCreate=false; updateAccessUi(); return false; }
  try{
    await api("/api/verify-create", {method:"POST"});
    canCreate = true;
    sessionStorage.setItem("tempMailCreateToken", createToken);
    els.createToken.value = "";
    updateAccessUi();
    if(!quiet) toast("Create unlocked");
    return true;
  }catch(error){
    canCreate = false; createToken = "";
    sessionStorage.removeItem("tempMailCreateToken");
    updateAccessUi();
    if(!quiet) toast(error.message);
    return false;
  }
}
async function loadInbox(){
  if(loading || !address || (!readToken && !canCreate)) { updateAccessUi(); return; }
  loading = true; els.statusDot.classList.add("loading"); els.status.textContent = "Checking…";
  try{
    const data = await api("/api/mail?address=" + encodeURIComponent(address));
    const previousIds = new Set(messages.map(m=>m.id));
    messages = data.messages || [];
    const fresh = messages.filter(m=>!previousIds.has(m.id) && !seenIds.has(m.id));
    if(fresh.length && previousIds.size) toast(fresh.length + " new message" + (fresh.length>1?"s":""));
    // Always jump to the most recent message when new mail arrives (and on
    // first load), so the detail pane and Copy OTP show the latest OTP.
    // With no new mail, keep the message the user manually selected.
    const hasNewMessage = messages.some(m=>!previousIds.has(m.id));
    const autoSelectLatest = hasNewMessage || !messages.some(m=>m.id===selectedId);
    if(autoSelectLatest) selectedId = messages[0]?.id || null;
    els.count.textContent = messages.length;
    els.status.textContent = "Updated " + new Date().toLocaleTimeString([], {hour:"2-digit",minute:"2-digit",second:"2-digit"});
    renderList(); renderDetail(); updateAccessUi();
    if(autoSelectLatest) els.messages.scrollTop = 0;
  }catch(error){
    els.status.textContent = error.message;
    if(/invalid read token/i.test(error.message) && !canCreate){
      els.homeOpenEmail.value = address;
      els.homeReadToken.value = "";
      showHome();
      toast("Invalid read token");
    }
  }finally{
    loading = false; els.statusDot.classList.remove("loading"); seconds = 5;
  }
}
function filteredMessages(){
  const q = els.search.value.trim().toLowerCase();
  if(!q) return messages;
  return messages.filter(m => [m.sender,m.subject,m.text,m.otp].join(" ").toLowerCase().includes(q));
}
function renderList(){
  const list = filteredMessages();
  if(!list.length){
    els.messages.innerHTML = '<div class="empty"><div class="big">✉️</div><strong>No mail yet</strong><br>Use this address for a signup. New mail will appear here automatically.</div>';
    return;
  }
  els.messages.innerHTML = list.map(m=>{
    const isNew = !seenIds.has(m.id);
    return '<button class="message '+(m.id===selectedId?'active':'')+'" type="button" data-id="'+m.id+'">'
      + '<div class="message-top"><span class="sender">'+escapeHtml(m.sender || "Unknown sender")+'</span><span class="time">'+relativeTime(m.receivedAt)+'</span></div>'
      + '<div class="subject">'+escapeHtml(m.subject || "(no subject)")+'</div>'
      + '<div class="preview">'+escapeHtml((m.text || "").replace(/\s+/g," ").slice(0,220))+'</div>'
      + '<div class="badges">'+(isNew?'<span class="badge new">New</span>':'')+(m.otp?'<span class="badge">OTP '+escapeHtml(m.otp)+'</span>':'')+(m.links?.length?'<span class="badge">'+m.links.length+' link'+(m.links.length>1?'s':'')+'</span>':'')+'<span class="badge">'+expiryText(m.expiresAt)+'</span></div>'
      + '</button>';
  }).join("");
  els.messages.querySelectorAll("[data-id]").forEach(btn=>btn.addEventListener("click",()=>{
    selectedId = Number(btn.dataset.id);
    seenIds.add(selectedId);
    localStorage.setItem("tempMailSeen", JSON.stringify([...seenIds].slice(-200)));
    renderList(); renderDetail();
  }));
}
function sanitizedHtml(html){
  const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
  doc.querySelectorAll("script,iframe,object,embed,form,input,button,select,textarea,meta,base,link,video,audio,source").forEach(el=>el.remove());
  doc.querySelectorAll("*").forEach(el=>{
    [...el.attributes].forEach(attr=>{
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if(name.startsWith("on") || ((name==="href"||name==="src") && /^javascript:/i.test(value))) el.removeAttribute(attr.name);
    });
    if(el.tagName === "A"){ el.setAttribute("target","_blank"); el.setAttribute("rel","noopener noreferrer"); }
    if(el.tagName === "IMG"){
      const alt = el.getAttribute("alt") || "image";
      const span = doc.createElement("span"); span.textContent = "[" + alt + "]"; el.replaceWith(span);
    }
  });
  return "<!doctype html><html><head><meta charset='utf-8'><base target='_blank'><style>body{font-family:system-ui,sans-serif;line-height:1.55;color:#172033;padding:18px;overflow-wrap:anywhere}img{max-width:100%}a{color:#4f46e5}</style></head><body>" + doc.body.innerHTML + "</body></html>";
}
function renderDetail(){
  const m = messages.find(x=>x.id===selectedId);
  els.deleteOne.disabled = !canCreate || !m;
  if(!m){
    els.detail.innerHTML = '<div class="empty"><div class="big">📬</div><strong>Waiting for mail</strong><br>Your OTP and verification links will be highlighted here.</div>';
    return;
  }
  const alternatives = (m.otpCandidates || []).filter(c=>c.code !== m.otp).slice(0,3);
  const links = (m.links || []).slice(0,8).map(link=>'<a class="link-btn" href="'+escapeHtml(link.url)+'" target="_blank" rel="noopener noreferrer">'+escapeHtml(link.label || "Open verification link")+' ↗</a>').join("");
  const attachments = (m.attachments || []).length ? '<div class="meta"><span class="pill">Attachments: '+escapeHtml(m.attachments.map(a=>a.filename).join(", "))+'</span></div>' : "";
  els.detail.innerHTML = '<div class="detail-body">'
    + '<h2>'+escapeHtml(m.subject || "(no subject)")+'</h2>'
    + '<div class="from">From '+escapeHtml(m.sender || "unknown")+'<br>To '+escapeHtml(m.recipient)+' · '+new Date(m.receivedAt).toLocaleString()+' · '+expiryText(m.expiresAt)+'</div>'
    + (m.otp ? '<div class="otp-card"><div><div class="label">Detected OTP</div><div class="otp-code">'+escapeHtml(m.otp)+'</div><div class="otp-note">Read from the decoded subject/body only — headers are ignored.</div>'
      + (alternatives.length ? '<div class="alternatives"><span class="otp-note">Other candidates:</span>'+alternatives.map(c=>'<button class="chip" type="button" data-copy="'+escapeHtml(c.code)+'">'+escapeHtml(c.code)+'</button>').join("")+'</div>' : '')
      + '</div><button class="btn primary" type="button" data-copy="'+escapeHtml(m.otp)+'">Copy OTP</button></div>' : '')
    + (links ? '<div class="label">Links in this email</div><div class="links">'+links+'</div>' : '')
    + attachments
    + '<div class="tabs"><button class="tab active" type="button" data-tab="preview">Preview</button><button class="tab" type="button" data-tab="text">Text</button></div>'
    + '<div id="tabPreview"></div><div id="tabText" hidden><div class="text-body">'+escapeHtml(m.text || "No readable text in this email.")+'</div></div>'
    + '</div>';

  const preview = document.getElementById("tabPreview");
  if(m.html){
    const frame = document.createElement("iframe");
    frame.className = "preview-frame";
    frame.setAttribute("sandbox", "allow-popups allow-popups-to-escape-sandbox");
    frame.srcdoc = sanitizedHtml(m.html);
    preview.appendChild(frame);
  }else{
    preview.innerHTML = '<div class="text-body">'+escapeHtml(m.text || "No readable text in this email.")+'</div>';
  }
  els.detail.querySelectorAll("[data-copy]").forEach(btn=>btn.addEventListener("click",()=>copyText(btn.dataset.copy,"OTP")));
  els.detail.querySelectorAll("[data-tab]").forEach(btn=>btn.addEventListener("click",()=>{
    els.detail.querySelectorAll("[data-tab]").forEach(x=>x.classList.toggle("active",x===btn));
    document.getElementById("tabPreview").hidden = btn.dataset.tab !== "preview";
    document.getElementById("tabText").hidden = btn.dataset.tab !== "text";
  }));
}

els.copyAddress.addEventListener("click",()=>copyText(address,"Email"));
els.copyMailboxLink.addEventListener("click",()=>copyText(mailboxLink(),"Mailbox link"));
els.generate.addEventListener("click",()=>createOrOpen(""));
els.openInbox.addEventListener("click",()=>{
  const draft = cleanLocal(els.localPart.value);
  if(!draft){ toast("Enter an inbox name first"); return; }
  if(draft + "@" + DOMAIN === address){ toast("Already viewing this inbox"); return; }
  createOrOpen(draft);
});
els.localPart.addEventListener("input",updatePending);
els.localPart.addEventListener("keydown",event=>{ if(event.key==="Enter") els.openInbox.click(); });
els.homeOpenBtn.addEventListener("click",async()=>{
  const email = els.homeOpenEmail.value.trim().toLowerCase();
  const local = cleanLocal(email);
  const enteredToken = els.homeReadToken.value.trim();
  if(!local){ toast("Enter an email address"); els.homeOpenEmail.focus(); return; }
  if(!enteredToken){ toast("Enter the read token"); els.homeReadToken.focus(); return; }
  const previousToken = readToken;
  readToken = enteredToken;
  try{
    await api("/api/mail?address=" + encodeURIComponent(local + "@" + DOMAIN));
    selectedId = null; messages = [];
    setAddress(local, true, enteredToken);
  }catch(error){
    readToken = previousToken;
    toast(error.message);
  }
});
els.homeOpenEmail.addEventListener("input",()=>{
  const local = cleanLocal(els.homeOpenEmail.value);
  els.homeMailboxAddress.textContent = local ? local + "@" + DOMAIN : "No inbox open";
});
els.homeOpenEmail.addEventListener("keydown",event=>{ if(event.key==="Enter") els.homeReadToken.focus(); });
els.homeReadToken.addEventListener("keydown",event=>{ if(event.key==="Enter") els.homeOpenBtn.click(); });
els.homeCreateBtn.addEventListener("click",async()=>{
  const enteredToken = els.homeCreateToken.value.trim() || createToken;
  if(!enteredToken){ toast("Enter the create token"); els.homeCreateToken.focus(); return; }
  const ok = await verifyCreateToken(enteredToken, true);
  if(!ok){ toast("Invalid create token"); return; }
  els.homeCreateToken.value = "";
  await createOrOpen("");
});
els.homeCreateToken.addEventListener("keydown",event=>{ if(event.key==="Enter") els.homeCreateBtn.click(); });
els.unlockCreate.addEventListener("click",async()=>{
  const ok = await verifyCreateToken(els.createToken.value);
  if(ok && address && !readToken) await createOrOpen(address);
  else if(ok) loadInbox();
});
els.createToken.addEventListener("keydown",event=>{ if(event.key==="Enter") els.unlockCreate.click(); });
els.lockCreate.addEventListener("click",()=>{
  canCreate=false; createToken=""; sessionStorage.removeItem("tempMailCreateToken");
  updateAccessUi(); toast("Create locked");
});
els.refresh.addEventListener("click",loadInbox);
els.search.addEventListener("input",renderList);
els.clear.addEventListener("click",async()=>{
  if(!messages.length || !confirm("Delete all messages in " + address + "?")) return;
  await api("/api/mail?address="+encodeURIComponent(address),{method:"DELETE"});
  messages=[]; selectedId=null; els.count.textContent="0"; renderList(); renderDetail(); updateAccessUi(); toast("Inbox cleared");
});
els.deleteOne.addEventListener("click",async()=>{
  if(!selectedId || !confirm("Delete this message?")) return;
  await api("/api/mail?address="+encodeURIComponent(address)+"&id="+selectedId,{method:"DELETE"});
  messages=messages.filter(m=>m.id!==selectedId); selectedId=messages[0]?.id||null; els.count.textContent=messages.length; renderList(); renderDetail(); updateAccessUi(); toast("Message deleted");
});
els.themeBtn.addEventListener("click",()=>{
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next; localStorage.setItem("tempMailTheme",next);
});
document.documentElement.dataset.theme = localStorage.getItem("tempMailTheme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

setInterval(()=>{
  if(!els.autoRefresh.checked){ els.countdown.textContent="off"; return; }
  seconds -= 1;
  if(seconds <= 0){ loadInbox(); seconds = 5; }
  els.countdown.textContent = seconds + "s";
},1000);

const preset = params.get("email") || "";
(async()=>{
  if(createToken) await verifyCreateToken(createToken, true);
  if(preset && readToken){
    setAddress(preset, true);
  }else if(preset && canCreate){
    await createOrOpen(preset);
  }else{
    if(preset) els.homeOpenEmail.value = preset;
    if(readToken) els.homeReadToken.value = readToken;
    if(canCreate) els.homeCreateToken.placeholder = "Create token saved for this tab";
    showHome();
  }
})();
</script>
</body>
</html>`;
