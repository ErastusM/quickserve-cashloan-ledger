// QuickServe Cashloan — application service (Cloudflare Worker), v2.
//
// Public (website, protected by Turnstile + per-IP limits)
//   POST   /v2/applications                      create a draft (JSON) → { reference, uploadToken }
//   PUT    /v2/applications/:id                  change a draft's details          X-Upload-Token
//   PUT    /v2/applications/:id/files/:kind      upload one file (raw body)       X-Upload-Token
//   DELETE /v2/applications/:id/files/:fileId    remove a file from a draft       X-Upload-Token
//   POST   /v2/applications/:id/submit           hand in → { trackToken }         X-Upload-Token
//   POST   /v2/track                             { reference, phone } or { trackToken } → status
//   PUT    /v2/track/:id/files/:kind             upload a requested document      X-Track-Token
//   GET    /v2/letters                           a letter (demand or arrangement) X-Letter-Token
//   POST   /v2/letters/sign                      { name, agree, signature, plan? } X-Letter-Token
//                                                 plan: the client's own dates, for a proposed arrangement
//   GET    /v2/track/:id/statement               the Pre-Agreement Statement      X-Track-Token
//   POST   /v2/track/:id/accept                  { name } accept the statement    X-Track-Token
//   PUT    /v2/track/:id/bank                    bank details and address         X-Track-Token
//   GET    /v2/track/:id/agreement               the loan agreement (signed copy once signed)
//   POST   /v2/track/:id/agreement/sign          { name, signature, agree }       X-Track-Token
//
// Staff (Authorization: Bearer <Supabase access token from the admin console>,
//        or the OWNER_TOKEN secret as a fallback)
//   GET    /v2/admin/me
//   GET    /v2/admin/applications[?status=&q=]
//   GET    /v2/admin/applications/:id
//   GET    /v2/admin/applications/:id/files/:fileId
//   POST   /v2/admin/applications/:id/status        { status, note, applicantMessage }
//   PUT    /v2/admin/applications/:id/affordability { ...worksheet }
//   GET    /v2/admin/audit[?from=&to=&actor=&type=&q=&before=&format=csv]   owners only
//   POST   /v2/admin/push/subscribe                 { subscription, device }   this device gets notifications
//   POST   /v2/admin/push/unsubscribe               { endpoint }
//   POST   /v2/admin/push/test                      sends a test to your devices
//   POST   /v2/admin/applications/:id/whatsapp-sent  staff confirm the applicant was told
//   POST   /v2/admin/letters                        { html, loanRef, clientName, amount, payBy } → { link }  letter of demand
//   GET    /v2/admin/letters[?loanRef=]             letters sent, and when each was opened
//   POST   /v2/admin/letters/:id/decision           { decision: accept|decline, note, lenderHtml } a proposed arrangement
//   POST   /v2/admin/applications/:id/statement     { html, total, due, validUntil } → { link }  issue the Pre-Agreement Statement
//   PUT    /v2/admin/applications/:id/bank          staff enter or correct the bank details
//   POST   /v2/admin/applications/:id/agreement     { html, total, due } → { link }  send the agreement for signing
//   GET    /v2/admin/applications/:id/agreement     the agreement as sent, or signed
//   POST   /v2/admin/applications/:id/recommend     { recommendation: approve|decline, note }
//   POST   /v2/admin/applications/:id/converted     { clientId, loanId, clientRef, loanRef }   owners only
//
// Roles come from the Supabase `staff` table (supabase/migrations/020):
// owners do everything; credit analysts approve up to their approval limit
// and recommend above it; only owners turn an application into a loan.
//
// Kept for the current admin console's Applications tab:
//   GET    /applications                          staff list in the v1 shape
//
// Bindings: DB (D1), DOCS (R2). Secrets: OWNER_TOKEN, TURNSTILE_SECRET.
// Vars: ALLOWED_ORIGINS, SUPABASE_URL, SUPABASE_KEY, MIN_AMOUNT, MAX_AMOUNT,
//       INTEREST_RATE_BP, RETENTION_DAYS.

import {
  HttpError, json, corsHeaders, formatReference, yymm, REF_PATTERN, makeToken, makeId, sha256Hex, safeEqual,
  validateApplication, normalisePhone, sniffMime, applicantStage, missingKinds, makeTrackSession, readTrackSession,
  MAX_FILE_BYTES, MAX_FILES, FILE_KINDS, STAFF_STATUSES, CONSENT_VERSION
} from "./lib.js";
import { sendPush } from "./webpush.js";

const now = () => new Date().toISOString();

export default {
  async fetch(request, env, ctx) {
    // The site and portal only call us over https; refuse plain http so no
    // application data ever travels unencrypted (no redirect: a redirected
    // POST could re-send the data in the clear).
    if (new URL(request.url).protocol === "http:") return new Response("Use https.", { status: 400, headers: { "Content-Type": "text/plain" } });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    try {
      return await route(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) return json(request, env, err.body, err.status);
      console.error(err && err.stack || err);
      return json(request, env, { error: "Something went wrong on our side. Please try again." }, 500);
    }
  },

  // Daily clean-up: unsent drafts after 7 days; documents of declined or
  // withdrawn applications after RETENTION_DAYS.
  async scheduled(_event, env) {
    await cleanUp(env);
  }
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const m = request.method;
  let p;

  if (path === "/" && m === "GET") return json(request, env, { service: "quickserve-applications", ok: true });

  // ---- public
  if (path === "/v2/applications" && m === "POST") return createDraft(request, env);
  if ((p = path.match(/^\/v2\/applications\/(QSA-\d{4}-\d{4,5})$/)) && m === "PUT") return updateDraft(request, env, p[1]);
  if ((p = path.match(/^\/v2\/applications\/(QSA-\d{4}-\d{4,5})\/files\/([a-z]+)$/)) && m === "PUT") return uploadDraftFile(request, env, p[1], p[2]);
  if ((p = path.match(/^\/v2\/applications\/(QSA-\d{4}-\d{4,5})\/files\/([0-9a-f-]{36})$/)) && m === "DELETE") return deleteDraftFile(request, env, p[1], p[2]);
  if ((p = path.match(/^\/v2\/applications\/(QSA-\d{4}-\d{4,5})\/submit$/)) && m === "POST") return submit(request, env, p[1], ctx);
  if (path === "/v2/track" && m === "POST") return track(request, env);
  if ((p = path.match(/^\/v2\/track\/(QSA-\d{4}-\d{4,5})\/files\/([a-z]+)$/)) && m === "PUT") return uploadRequestedFile(request, env, p[1], p[2], ctx);
  if ((p = path.match(/^\/v2\/track\/(QSA-\d{4}-\d{4,5})\/statement$/)) && m === "GET") return readStatement(request, env, p[1]);
  if (path === "/v2/letters" && m === "GET") return readLetter(request, env);
  if (path === "/v2/letters/sign" && m === "POST") return signLetter(request, env, ctx);
  if ((p = path.match(/^\/v2\/track\/(QSA-\d{4}-\d{4,5})\/accept$/)) && m === "POST") return acceptStatement(request, env, p[1], ctx);
  if ((p = path.match(/^\/v2\/track\/(QSA-\d{4}-\d{4,5})\/bank$/)) && m === "PUT") return saveBankApplicant(request, env, p[1], ctx);
  if ((p = path.match(/^\/v2\/track\/(QSA-\d{4}-\d{4,5})\/agreement$/)) && m === "GET") return readAgreementApplicant(request, env, p[1]);
  if ((p = path.match(/^\/v2\/track\/(QSA-\d{4}-\d{4,5})\/agreement\/sign$/)) && m === "POST") return signAgreement(request, env, p[1], ctx);

  // ---- staff
  if (path.startsWith("/v2/admin/") || path === "/applications") {
    const staff = await requireStaff(request, env);
    if (path === "/v2/admin/audit" && m === "GET") return auditLog(request, env, staff);
    if (path === "/v2/admin/push/subscribe" && m === "POST") return pushSubscribe(request, env, staff);
    if (path === "/v2/admin/push/unsubscribe" && m === "POST") return pushUnsubscribe(request, env, staff);
    if (path === "/v2/admin/push/test" && m === "POST") return pushTest(request, env, staff);
    if (path === "/v2/admin/me" && m === "GET") return json(request, env, { email: staff.email, role: staff.role, approvalLimit: staff.limitCents == null ? null : staff.limitCents / 100 });
    if ((path === "/v2/admin/applications" || path === "/applications") && m === "GET") return listApplications(request, env, path === "/applications");
    if ((p = path.match(/^\/v2\/admin\/applications\/(QSA-\d{4}-\d{4,5})$/)) && m === "GET") return getApplication(request, env, staff, p[1]);
    if ((p = path.match(/^\/v2\/admin\/applications\/(QSA-\d{4}-\d{4,5})\/files\/([0-9a-f-]{36})$/)) && m === "GET") return streamFile(request, env, staff, p[1], p[2]);
    if ((p = path.match(/^\/v2\/admin\/applications\/(QSA-\d{4}-\d{4,5})\/status$/)) && m === "POST") return setStatus(request, env, staff, p[1]);
    if ((p = path.match(/^\/v2\/admin\/applications\/(QSA-\d{4}-\d{4,5})\/affordability$/)) && m === "PUT") return saveAffordability(request, env, staff, p[1]);
    if ((p = path.match(/^\/v2\/admin\/applications\/(QSA-\d{4}-\d{4,5})\/whatsapp-sent$/)) && m === "POST") return whatsappSent(request, env, staff, p[1]);
    if ((p = path.match(/^\/v2\/admin\/applications\/(QSA-\d{4}-\d{4,5})\/statement$/)) && m === "POST") return issueStatement(request, env, staff, p[1]);
    if (path === "/v2/admin/letters" && m === "POST") return issueLetter(request, env, staff);
    if (path === "/v2/admin/letters" && m === "GET") return listLetters(request, env, staff);
    if ((p = path.match(/^\/v2\/admin\/letters\/([0-9a-f-]{36})\/decision$/)) && m === "POST") return decideArrangement(request, env, staff, p[1], ctx);
    if ((p = path.match(/^\/v2\/admin\/applications\/(QSA-\d{4}-\d{4,5})\/bank$/)) && m === "PUT") return saveBankStaff(request, env, staff, p[1]);
    if ((p = path.match(/^\/v2\/admin\/applications\/(QSA-\d{4}-\d{4,5})\/agreement$/)) && m === "POST") return issueAgreement(request, env, staff, p[1]);
    if ((p = path.match(/^\/v2\/admin\/applications\/(QSA-\d{4}-\d{4,5})\/agreement$/)) && m === "GET") return readAgreementStaff(request, env, staff, p[1]);
    if ((p = path.match(/^\/v2\/admin\/applications\/(QSA-\d{4}-\d{4,5})\/recommend$/)) && m === "POST") return recommend(request, env, staff, p[1]);
    if ((p = path.match(/^\/v2\/admin\/applications\/(QSA-\d{4}-\d{4,5})\/connected$/)) && m === "PUT") return markConnected(request, env, staff, p[1]);
    if ((p = path.match(/^\/v2\/admin\/applications\/(QSA-\d{4}-\d{4,5})\/converted$/)) && m === "POST") return markConverted(request, env, staff, p[1], ctx);
  }

  throw new HttpError(404, "Not found.");
}

// ---- guards ------------------------------------------------------------------

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

async function rateLimit(env, key, limit, windowSeconds) {
  const nowS = Math.floor(Date.now() / 1000);
  const start = nowS - (nowS % windowSeconds);
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN window_start = excluded.window_start THEN count + 1 ELSE 1 END,
       window_start = excluded.window_start
     RETURNING count`
  ).bind(key, start).first();
  if (row && row.count > limit) throw new HttpError(429, "Too many attempts. Please wait a while and try again.");
}

async function checkTurnstile(request, env, token) {
  if (!env.TURNSTILE_SECRET) return; // not configured yet (staging)
  if (!token) throw new HttpError(400, "Please complete the security check.");
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  form.append("remoteip", clientIp(request));
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  const out = await res.json().catch(() => ({}));
  if (!out.success) throw new HttpError(400, "The security check didn't pass. Please try again.");
}

const staffCache = new Map(); // token hash -> { email, until }

async function requireStaff(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) throw new HttpError(401, "Sign in to the admin console first.");
  if (env.OWNER_TOKEN && safeEqual(token, env.OWNER_TOKEN)) return { email: "owner", role: "owner", limitCents: null, token: null };

  const key = await sha256Hex(token);
  const hit = staffCache.get(key);
  if (hit && hit.until > Date.now()) return hit;

  if (!env.SUPABASE_URL || !env.SUPABASE_KEY) throw new HttpError(401, "Staff sign-in is not configured.");
  const res = await fetch(env.SUPABASE_URL + "/auth/v1/user", {
    headers: { apikey: env.SUPABASE_KEY, Authorization: "Bearer " + token }
  });
  if (!res.ok) throw new HttpError(401, "Your session has expired. Sign in again.");
  const user = await res.json();
  const role = await staffRole(env, token, user.id);
  if (!role) throw new HttpError(403, "Your login isn't on the staff list yet. Ask the owner to add you under Settings → Staff & roles.");
  const staff = { email: user.email || user.id, role: role.role, limitCents: role.limitCents, token, until: Date.now() + 60_000 };
  staffCache.set(key, staff);
  return staff;
}

// The staff member's role, read with their own login (row-level security
// lets each person read their own row). Before the roles migration is
// installed every signed-in user is treated as an owner, as before.
async function staffRole(env, token, userId) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/staff?user_id=eq.${encodeURIComponent(userId)}&select=role,approval_limit`, {
    headers: { apikey: env.SUPABASE_KEY, Authorization: "Bearer " + token }
  });
  if (res.status === 404) return { role: "owner", limitCents: null };           // roles not installed yet
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    if (body && (body.code === "PGRST205" || body.code === "42P01")) return { role: "owner", limitCents: null };
    throw new HttpError(502, "Couldn't check your access. Try again.");
  }
  const rows = await res.json();
  if (!rows.length) return null;
  const r = rows[0];
  return { role: r.role, limitCents: r.approval_limit == null ? null : Math.round(Number(r.approval_limit) * 100) };
}

function requireOwner(staff) {
  if (staff.role !== "owner") throw new HttpError(403, "Only an owner can do this.");
}

async function ledgerMatch(env, staff, app) {
  if (!staff.token || !env.SUPABASE_URL) return null;
  try {
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/match_client`, {
      method: "POST",
      headers: { apikey: env.SUPABASE_KEY, Authorization: "Bearer " + staff.token, "Content-Type": "application/json" },
      body: JSON.stringify({ p_national_id: app.national_id, p_phone: app.phone })
    });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}

async function loadApp(env, id) {
  const app = await env.DB.prepare(`SELECT * FROM applications WHERE id = ?`).bind(id).first();
  if (!app) throw new HttpError(404, "We couldn't find that application.");
  return app;
}

async function requireToken(request, env, id, header, column) {
  const token = request.headers.get(header) || "";
  const app = await loadApp(env, id);
  if (!token || !app[column] || !safeEqual(await sha256Hex(token), app[column])) {
    throw new HttpError(403, "This link has expired. Start again or contact us on WhatsApp.");
  }
  return app;
}

async function event(env, id, actor, type, detail) {
  await env.DB.prepare(
    `INSERT INTO application_events (application_id, at, actor, type, detail_json) VALUES (?,?,?,?,?)`
  ).bind(id, now(), actor, type, detail ? JSON.stringify(detail) : null).run();
}

async function readJson(request) {
  try { return await request.json(); } catch { throw new HttpError(400, "Something went wrong. Try again."); }
}

// ---- public: draft → files → submit -----------------------------------------

// APPLICATIONS_OPEN = "no" closes the door to new applications (the business
// is closed). Applications already handed in carry on as normal.
function requireOpen(env) {
  if (String(env.APPLICATIONS_OPEN || "yes") === "no") {
    throw new HttpError(503, "We're closed for the festive season and not taking new applications. We'll announce on our website and WhatsApp when we reopen.", { code: "closed" });
  }
}

async function createDraft(request, env) {
  requireOpen(env);
  // Check the details first, so a typo doesn't use up the applicant's
  // security check or count against their hourly limit.
  const body = await readJson(request);
  const { row, errors } = validateApplication(body, env);
  if (Object.keys(errors).length) throw new HttpError(400, "Some details need fixing.", { fields: errors });
  // Generous: Namibian mobile networks put many phones behind one IP address,
  // and the bot check already stops automated drafts.
  await rateLimit(env, "draft:" + clientIp(request), Number(env.DRAFTS_PER_HOUR || 40), 3600);
  await checkTurnstile(request, env, body.turnstileToken);

  const uploadToken = makeToken();
  const t = now();
  // Next number in the QSA- sequence, matching the ledger's QS-/QSL- style.
  const period = yymm();
  const seq = await env.DB.prepare(
    `INSERT INTO counters (name, value) VALUES (?, 1)
     ON CONFLICT(name) DO UPDATE SET value = value + 1 RETURNING value`
  ).bind("application:" + period).first();
  const id = formatReference(period, seq.value);
  const cols = { id, created_at: t, updated_at: t, status: "draft", source: "web", upload_token_hash: await sha256Hex(uploadToken), ...row };
  const names = Object.keys(cols);
  await env.DB.prepare(`INSERT INTO applications (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`)
    .bind(...names.map((k) => cols[k])).run();
  await event(env, id, "applicant", "draft_created", null);

  return json(request, env, {
    reference: id,
    uploadToken,
    amountCents: row.amount_cents,
    interestCents: row.interest_cents,
    totalCents: row.total_cents
  }, 201);
}

async function updateDraft(request, env, id) {
  const app = await requireToken(request, env, id, "X-Upload-Token", "upload_token_hash");
  if (app.status !== "draft") throw new HttpError(409, "This application has already been handed in.");
  const { row, errors } = validateApplication(await readJson(request), env);
  if (Object.keys(errors).length) throw new HttpError(400, "Some details need fixing.", { fields: errors });
  const names = Object.keys(row);
  await env.DB.prepare(`UPDATE applications SET ${names.map((k) => k + " = ?").join(", ")}, updated_at = ? WHERE id = ?`)
    .bind(...names.map((k) => row[k]), now(), id).run();
  return json(request, env, { reference: id, amountCents: row.amount_cents, interestCents: row.interest_cents, totalCents: row.total_cents });
}

async function storeFile(request, env, app, kind, uploadedBy) {
  if (!FILE_KINDS.includes(kind)) throw new HttpError(400, "Unknown document type.");
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > MAX_FILE_BYTES) throw new HttpError(413, "That file is over 10 MB. Try a photo instead of a scan.");

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length) throw new HttpError(400, "The file is empty.");
  if (bytes.length > MAX_FILE_BYTES) throw new HttpError(413, "That file is over 10 MB. Try a photo instead of a scan.");
  const mime = sniffMime(bytes);
  if (!mime) throw new HttpError(415, "Use a photo (JPG, PNG, HEIC) or a PDF.");

  const count = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM application_files WHERE application_id = ? AND deleted_at IS NULL`
  ).bind(app.id).first();
  if (count.n >= MAX_FILES) throw new HttpError(400, `You can attach up to ${MAX_FILES} files.`);

  const fileId = makeId();
  const key = `applications/${app.id}/${kind}/${fileId}`;
  await env.DOCS.put(key, bytes, { httpMetadata: { contentType: mime } });
  const label = (new URL(request.url).searchParams.get("label") || "").slice(0, 60) || null;
  await env.DB.prepare(
    `INSERT INTO application_files (id, application_id, kind, label, r2_key, mime, bytes, sha256, uploaded_at, uploaded_by)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).bind(fileId, app.id, kind, label, key, mime, bytes.length, await sha256Hex(bytes), now(), uploadedBy).run();
  return { fileId, kind, mime, bytes: bytes.length };
}

async function uploadDraftFile(request, env, id, kind) {
  const app = await requireToken(request, env, id, "X-Upload-Token", "upload_token_hash");
  if (app.status !== "draft") throw new HttpError(409, "This application has already been handed in.");
  const file = await storeFile(request, env, app, kind, "applicant");
  return json(request, env, file, 201);
}

async function deleteDraftFile(request, env, id, fileId) {
  const app = await requireToken(request, env, id, "X-Upload-Token", "upload_token_hash");
  if (app.status !== "draft") throw new HttpError(409, "This application has already been handed in.");
  const file = await env.DB.prepare(`SELECT * FROM application_files WHERE id = ? AND application_id = ?`).bind(fileId, id).first();
  if (!file) throw new HttpError(404, "File not found.");
  await env.DOCS.delete(file.r2_key);
  await env.DB.prepare(`DELETE FROM application_files WHERE id = ?`).bind(fileId).run();
  return json(request, env, { ok: true });
}

async function submit(request, env, id, ctx) {
  requireOpen(env);
  const app = await requireToken(request, env, id, "X-Upload-Token", "upload_token_hash");
  if (app.status !== "draft") throw new HttpError(409, "This application has already been handed in.");
  const body = await readJson(request);

  const consent = body.consent || {};
  if (!consent.creditCheck || !consent.privacy || !consent.truthful) {
    throw new HttpError(400, "Tick all three boxes to hand in your application.");
  }
  const signed = String(body.signedName || "").trim().replace(/\s+/g, " ");
  if (signed.toLowerCase() !== String(app.full_name).toLowerCase()) {
    throw new HttpError(400, "Type your full name exactly as on sheet 2 to sign.");
  }
  const { results: files } = await env.DB.prepare(
    `SELECT kind, deleted_at FROM application_files WHERE application_id = ?`
  ).bind(id).all();
  const missing = missingKinds(files);
  if (missing.length) throw new HttpError(400, "Some documents are missing.", { missing });

  const trackToken = makeToken();
  const t = now();
  await env.DB.prepare(
    `UPDATE applications SET status = 'new', submitted_at = ?, updated_at = ?, consent_version = ?, consent_at = ?,
       consent_ip = ?, consent_ua = ?, signed_name = ?, upload_token_hash = NULL, track_token_hash = ?
     WHERE id = ? AND status = 'draft'`
  ).bind(t, t, CONSENT_VERSION, t, clientIp(request), (request.headers.get("User-Agent") || "").slice(0, 300),
    signed, await sha256Hex(trackToken), id).run();
  await event(env, id, "applicant", "submitted", { files: files.length });
  const notify = notifyStaff(env, {
    title: "New application " + id,
    body: [app.full_name, "N$ " + Math.round((app.amount_cents || 0) / 100).toLocaleString("en-US").replace(/,/g, " "),
      app.above_standard ? "over N$ 10 000" : null].filter(Boolean).join(" · "),
    url: "/?app=" + id,
    tag: id
  });
  if (ctx && ctx.waitUntil) ctx.waitUntil(notify); else await notify;

  return json(request, env, { reference: id, submittedAt: t, trackToken });
}

// ---- public: tracking ----------------------------------------------------------

async function track(request, env) {
  const body = await readJson(request);
  // The tracking page refreshes itself every 30 seconds with the client's pass,
  // so only reference + cellphone lookups (and bad passes) count against the
  // per-IP limit; a valid pass is limited per application instead.
  let app = null;

  let session = null;
  const sessionId = await readTrackSession(env.TRACK_SESSION_SECRET, body.trackToken);
  if (sessionId) {
    app = await env.DB.prepare(`SELECT * FROM applications WHERE id = ?`).bind(sessionId).first();
  } else if (body.trackToken) {
    app = await env.DB.prepare(`SELECT * FROM applications WHERE track_token_hash = ?`).bind(await sha256Hex(String(body.trackToken))).first();
  } else {
    await rateLimit(env, "track:" + clientIp(request), Number(env.TRACKS_PER_HOUR || 20), 3600);
    await checkTurnstile(request, env, body.turnstileToken);
    const ref = String(body.reference || "").trim().toUpperCase();
    const phone = normalisePhone(body.phone);
    if (new RegExp("^" + REF_PATTERN + "$").test(ref) && phone) {
      app = await env.DB.prepare(`SELECT * FROM applications WHERE id = ? AND phone = ?`).bind(ref, phone).first();
      if (app && env.TRACK_SESSION_SECRET) session = await makeTrackSession(env.TRACK_SESSION_SECRET, app.id);
    }
  }
  if (body.trackToken && !app) await rateLimit(env, "trackbad:" + clientIp(request), 60, 3600);
  if (!app || app.status === "draft") throw new HttpError(404, "We couldn't find an application with those details.");
  if (body.trackToken) await rateLimit(env, "trackapp:" + app.id, 400, 3600);

  const { results: files } = await env.DB.prepare(
    `SELECT kind, deleted_at FROM application_files WHERE application_id = ?`
  ).bind(app.id).all();
  const { results: events } = await env.DB.prepare(
    `SELECT at, type, detail_json FROM application_events WHERE application_id = ? AND type IN ('submitted','status') ORDER BY id`
  ).bind(app.id).all();

  // One stamp per step reached, dated the first time it happened.
  const firstAt = {};
  for (const e of events) {
    if (e.type !== "status") continue;
    const to = JSON.parse(e.detail_json || "{}").to;
    if (to && !firstAt[to]) firstAt[to] = e.at;
  }
  const reached = (s) => ({ in_review: ["in_review", "info_requested", "approved", "converted", "declined"], approved: ["approved", "converted"], paid: ["converted"] })[s].includes(app.status);
  const stamps = [{ stamp: "received", at: app.submitted_at }];
  if (reached("in_review")) stamps.push({ stamp: "in_review", at: firstAt.in_review || firstAt.info_requested || firstAt.approved || firstAt.declined || app.updated_at });
  if (reached("approved")) stamps.push({ stamp: "approved", at: firstAt.approved || app.decided_at });
  if (reached("paid")) stamps.push({ stamp: "paid", at: app.converted_at });

  return json(request, env, {
    reference: app.id,
    stage: applicantStage(app.status),
    stamps,
    message: app.status === "info_requested" || app.status === "declined" ? app.applicant_message : null,
    amountCents: app.amount_cents,
    totalCents: app.total_cents,
    submittedAt: app.submitted_at,
    missing: missingKinds(files),
    canUpload: app.status === "info_requested" && Boolean(body.trackToken || session),
    statementAvailable: Boolean(app.statement_key && (body.trackToken || session)),
    statementIssuedAt: app.statement_key ? app.statement_issued_at : null,
    // What's left for the applicant to do after approval (only with a pass).
    steps: (body.trackToken || session) && ["approved", "converted"].includes(app.status) ? {
      statementAccepted: Boolean(app.accepted_at && app.accepted_statement_key === app.statement_key),
      acceptedAt: app.accepted_at,
      bank: app.bank_saved_at ? (app.payout_method === "ewallet"
        ? { method: "ewallet", bank: app.ewallet_provider, last4: String(app.ewallet_number || "").slice(-4) }
        : { method: "bank", bank: app.bank_name, last4: String(app.bank_account_no || "").slice(-4), holder: app.bank_account_holder }) : null,
      agreementAvailable: Boolean(app.agreement_key),
      agreementSigned: Boolean(app.agreement_signed_at),
      agreementSignedAt: app.agreement_signed_at
    } : null,
    sessionToken: session
  });
}

async function uploadRequestedFile(request, env, id, kind, ctx) {
  const sessionId = await readTrackSession(env.TRACK_SESSION_SECRET, request.headers.get("X-Track-Token"));
  const app = sessionId === id ? await loadApp(env, id) : await requireToken(request, env, id, "X-Track-Token", "track_token_hash");
  if (app.status !== "info_requested") throw new HttpError(409, "We're not waiting for any documents on this application.");
  const file = await storeFile(request, env, app, kind, "applicant");
  await env.DB.prepare(`UPDATE applications SET status = 'in_review', updated_at = ? WHERE id = ?`).bind(now(), id).run();
  await event(env, id, "applicant", "document_added", { kind, fileId: file.fileId });
  await event(env, id, "system", "status", { from: "info_requested", to: "in_review" });
  const what = { id: "ID / passport", payslip: "payslip", bank: "bank statement", other: "document" }[kind] || "document";
  const notify = notifyStaff(env, {
    title: "Document received " + id,
    body: (app.full_name || "The applicant") + " sent the requested " + what + ". Back in review.",
    url: "/?app=" + id,
    tag: id + "-doc"
  });
  if (ctx && ctx.waitUntil) ctx.waitUntil(notify); else await notify;
  return json(request, env, file, 201);
}

// The applicant opens the statement we issued (any tracking pass or link).
async function readStatement(request, env, id) {
  const sessionId = await readTrackSession(env.TRACK_SESSION_SECRET, request.headers.get("X-Track-Token"));
  const app = sessionId === id ? await loadApp(env, id) : await requireToken(request, env, id, "X-Track-Token", "track_token_hash");
  if (!app.statement_key) throw new HttpError(404, "There is no Pre-Agreement Statement for this application yet.");
  const object = await env.DOCS.get(app.statement_key);
  if (!object) throw new HttpError(404, "There is no Pre-Agreement Statement for this application yet.");
  await eventOnce(env, id, "applicant", "statement_viewed", null);
  return json(request, env, { html: await object.text(), issuedAt: app.statement_issued_at });
}

// ---- after approval: accept, bank details, sign -------------------------------------

async function applicantApp(request, env, id) {
  const sessionId = await readTrackSession(env.TRACK_SESSION_SECRET, request.headers.get("X-Track-Token"));
  return sessionId === id ? await loadApp(env, id) : await requireToken(request, env, id, "X-Track-Token", "track_token_hash");
}
function sameName(typed, full) {
  const norm = (v) => String(v || "").trim().replace(/\s+/g, " ").toLowerCase();
  return norm(typed).length > 2 && norm(typed) === norm(full);
}
function laterStep(ctx, promise) { if (ctx && ctx.waitUntil) ctx.waitUntil(promise); else return promise; }

async function acceptStatement(request, env, id, ctx) {
  const app = await applicantApp(request, env, id);
  if (app.status !== "approved") throw new HttpError(409, "This application isn't waiting for you to accept a statement.");
  if (!app.statement_key) throw new HttpError(409, "There is no Pre-Agreement Statement to accept yet.");
  const body = await readJson(request);
  if (!body.understood) throw new HttpError(400, "Tick the box to confirm you have read the statement.");
  if (!sameName(body.name, app.full_name)) throw new HttpError(400, "Type your full name exactly as on your application.");
  if (app.accepted_at && app.accepted_statement_key === app.statement_key) return json(request, env, { ok: true, acceptedAt: app.accepted_at });
  const t = now();
  await env.DB.prepare(`UPDATE applications SET accepted_at = ?, accepted_name = ?, accepted_statement_key = ? WHERE id = ?`)
    .bind(t, String(body.name).trim().replace(/\s+/g, " "), app.statement_key, id).run();
  await event(env, id, "applicant", "statement_accepted", { ip: clientIp(request) });
  await laterStep(ctx, notifyStaff(env, { title: "Statement accepted " + id, body: (app.full_name || "The applicant") + " accepted the Pre-Agreement Statement.", url: "/?app=" + id, tag: id + "-accept" }));
  return json(request, env, { ok: true, acceptedAt: t });
}

const BANK_TYPES = ["Savings", "Cheque / current", "Transmission"];
const EWALLETS = ["FNB eWallet", "Bank Windhoek EasyWallet", "Standard Bank Blue Wallet", "Nedbank Send-iMali", "Other e-wallet"];
// Where the loan is paid: a bank account, or an e-wallet sent to a cellphone.
function readBank(body) {
  const clean = (v, max) => String(v == null ? "" : v).trim().replace(/\s+/g, " ").slice(0, max);
  const method = body.method === "ewallet" ? "ewallet" : "bank";
  const b = {
    payout_method: method, physical_address: clean(body.address, 200),
    bank_name: null, bank_account_holder: null, bank_account_no: null, bank_branch_code: null, bank_account_type: null,
    ewallet_provider: null, ewallet_number: null
  };
  const errors = {};
  if (method === "bank") {
    Object.assign(b, {
      bank_name: clean(body.bankName, 60), bank_account_holder: clean(body.accountHolder, 120),
      bank_account_no: String(body.accountNumber || "").replace(/[\s-]/g, ""), bank_branch_code: String(body.branchCode || "").replace(/\s/g, ""),
      bank_account_type: clean(body.accountType, 30)
    });
    if (b.bank_name.length < 2) errors.bankName = "Choose your bank.";
    if (b.bank_account_holder.length < 3) errors.accountHolder = "Enter the name the account is in.";
    if (!/^\d{6,16}$/.test(b.bank_account_no)) errors.accountNumber = "Enter the account number: 6 to 16 digits.";
    if (!/^\d{4,8}$/.test(b.bank_branch_code)) errors.branchCode = "Enter the branch code: 4 to 8 digits.";
    if (!BANK_TYPES.includes(b.bank_account_type)) errors.accountType = "Choose the account type.";
  } else {
    b.ewallet_provider = clean(body.walletProvider, 40);
    b.ewallet_number = normalisePhone(body.walletNumber);
    if (!EWALLETS.includes(b.ewallet_provider)) errors.walletProvider = "Choose the e-wallet.";
    if (!b.ewallet_number) errors.walletNumber = "Enter the cellphone number to send the e-wallet to, e.g. 081 234 5678.";
  }
  if (b.physical_address.length < 8 || /p\.?\s*o\.?\s*box/i.test(b.physical_address)) errors.address = "Enter your street address and town (not a P.O. Box).";
  if (Object.keys(errors).length) throw new HttpError(400, "Check your payment details.", { errors });
  return b;
}
function payoutLabel(b) {
  return b.payout_method === "ewallet" ? b.ewallet_provider + " to …" + String(b.ewallet_number).slice(-4) : b.bank_name + " …" + String(b.bank_account_no).slice(-4);
}
async function storeBank(env, id, b, by) {
  await env.DB.prepare(
    `UPDATE applications SET payout_method = ?, ewallet_provider = ?, ewallet_number = ?, bank_name = ?, bank_account_holder = ?, bank_account_no = ?,
       bank_branch_code = ?, bank_account_type = ?, physical_address = ?, bank_saved_at = ?, bank_saved_by = ? WHERE id = ?`
  ).bind(b.payout_method, b.ewallet_provider, b.ewallet_number, b.bank_name, b.bank_account_holder, b.bank_account_no,
    b.bank_branch_code, b.bank_account_type, b.physical_address, now(), by, id).run();
  await event(env, id, by === "applicant" ? "applicant" : "staff:" + by, "bank_details_saved", {
    method: b.payout_method, bank: b.payout_method === "ewallet" ? b.ewallet_provider : b.bank_name,
    last4: String(b.payout_method === "ewallet" ? b.ewallet_number : b.bank_account_no).slice(-4)
  });
}
async function saveBankApplicant(request, env, id, ctx) {
  const app = await applicantApp(request, env, id);
  if (app.status !== "approved") throw new HttpError(409, "We're not waiting for payment details on this application.");
  if (app.agreement_signed_at) throw new HttpError(409, "Your agreement is signed. To change your payment details, WhatsApp us.");
  const b = readBank(await readJson(request));
  await storeBank(env, id, b, "applicant");
  await laterStep(ctx, notifyStaff(env, { title: "Bank details in " + id, body: (app.full_name || "The applicant") + " gave their payment details (" + payoutLabel(b) + ").", url: "/?app=" + id, tag: id + "-bank" }));
  return json(request, env, { ok: true });
}
async function saveBankStaff(request, env, staff, id) {
  const app = await loadApp(env, id);
  if (!["approved", "converted"].includes(app.status)) throw new HttpError(409, "Bank details are taken once an application is approved.");
  if (app.agreement_signed_at && app.status === "approved") throw new HttpError(409, "The agreement is signed with these bank details. Send a new agreement to change them.");
  await storeBank(env, id, readBank(await request.json().catch(() => ({}))), staff.email);
  return json(request, env, { ok: true });
}

// The agreement page carries this marker where the applicant's signature goes.
const SIGN_MARK = "<!--BORROWER-SIGNATURE-->";
function badHtml(html) { return !/^<!doctype html>/i.test(html) || html.length > 1_500_000 || /<script|<iframe|<object|<embed|\son[a-z]+\s*=|javascript:/i.test(html); }

async function issueAgreement(request, env, staff, id) {
  const app = await loadApp(env, id);
  if (app.status !== "approved") throw new HttpError(409, "The agreement is sent while the application is approved and not yet paid out.");
  if (!(app.accepted_at && app.accepted_statement_key === app.statement_key)) throw new HttpError(409, "The applicant hasn't accepted the Pre-Agreement Statement yet.");
  if (!app.bank_saved_at) throw new HttpError(409, "Add the applicant's bank or e-wallet details first.");
  if (app.agreement_signed_at) throw new HttpError(409, "The applicant has already signed the agreement.");
  const body = await request.json().catch(() => ({}));
  const html = String(body.html || "");
  if (badHtml(html) || html.split(SIGN_MARK).length !== 2) throw new HttpError(400, "That agreement couldn't be saved.");
  if (!env.TRACK_SESSION_SECRET) throw new HttpError(503, "Agreement links aren't set up yet.");
  const t = now();
  const key = `agreements/${id}/${t.replace(/[:.]/g, "-")}.html`;
  await env.DOCS.put(key, html, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
  await env.DB.prepare(`UPDATE applications SET agreement_key = ?, agreement_sent_at = ? WHERE id = ?`).bind(key, t, id).run();
  await event(env, id, "staff:" + staff.email, "agreement_issued", {
    total: body.total == null ? null : String(body.total).slice(0, 40), due: body.due == null ? null : String(body.due).slice(0, 20)
  });
  const pass = await makeTrackSession(env.TRACK_SESSION_SECRET, id, STATEMENT_DAYS * 86_400_000);
  return json(request, env, { link: (env.PUBLIC_SITE || "https://quickserve.group") + "/track#t=" + pass, days: STATEMENT_DAYS, issuedAt: t });
}
async function agreementHtml(env, app) {
  const key = app.agreement_signed_key || app.agreement_key;
  if (!key) return null;
  const object = await env.DOCS.get(key);
  return object ? await object.text() : null;
}
async function readAgreementApplicant(request, env, id) {
  const app = await applicantApp(request, env, id);
  const html = await agreementHtml(env, app);
  if (!html) throw new HttpError(404, "There is no loan agreement for this application yet.");
  if (!app.agreement_signed_at) await eventOnce(env, id, "applicant", "agreement_viewed", null);
  return json(request, env, { html, signed: Boolean(app.agreement_signed_at), signedAt: app.agreement_signed_at });
}
async function readAgreementStaff(request, env, staff, id) {
  const app = await loadApp(env, id);
  const html = await agreementHtml(env, app);
  if (!html) throw new HttpError(404, "No agreement has been sent for this application.");
  return json(request, env, { html, signed: Boolean(app.agreement_signed_at), signedAt: app.agreement_signed_at });
}

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
async function signAgreement(request, env, id, ctx) {
  const app = await applicantApp(request, env, id);
  if (app.status !== "approved" || !app.agreement_key) throw new HttpError(409, "There is no agreement waiting for your signature.");
  if (app.agreement_signed_at) return json(request, env, { ok: true, signedAt: app.agreement_signed_at });
  const body = await readJson(request);
  if (!body.agree) throw new HttpError(400, "Tick the box to agree to sign electronically.");
  if (!sameName(body.name, app.full_name)) throw new HttpError(400, "Type your full name exactly as on your application.");
  const sig = String(body.signature || "");
  if (!/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(sig) || sig.length < 400 || sig.length > 300_000) throw new HttpError(400, "Draw your signature in the box.");
  const issued = await env.DOCS.get(app.agreement_key);
  if (!issued) throw new HttpError(409, "There is no agreement waiting for your signature.");
  const html = await issued.text();
  const t = now(), ip = clientIp(request);
  const when = new Date(Date.parse(t) + 2 * 3600_000).toISOString().replace("T", " ").slice(0, 16) + " (Namibian time)";
  const name = String(body.name).trim().replace(/\s+/g, " ");
  const signedBlock = `<img src="${sig}" alt="Signature" style="max-height:44px;max-width:100%;display:block">`
    + `<div style="font-size:7.5pt;color:#555;line-height:1.25;margin-top:2px">Signed electronically by ${esc(name)} on ${esc(when)} · IP ${esc(ip)}</div>`;
  const signed = html.replace(SIGN_MARK, signedBlock);
  const key = app.agreement_key.replace(/\.html$/, "-signed.html");
  await env.DOCS.put(key, signed, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
  await env.DB.prepare(`UPDATE applications SET agreement_signed_key = ?, agreement_signed_at = ?, agreement_signed_name = ? WHERE id = ? AND agreement_signed_at IS NULL`)
    .bind(key, t, name, id).run();
  await event(env, id, "applicant", "agreement_signed", { ip, ua: (request.headers.get("User-Agent") || "").slice(0, 200) });
  await laterStep(ctx, notifyStaff(env, { title: "Agreement signed " + id, body: (app.full_name || "The applicant") + " signed the loan agreement. Ready to pay out.", url: "/?app=" + id, tag: id + "-signed" }));
  return json(request, env, { ok: true, signedAt: t });
}

// ---- letters: demands and payment arrangements -----------------------------
// For any loan in the book (online or entered by hand), so they aren't tied to
// an application: each letter has its own private link. A payment arrangement
// is signed by the client on that link.
const LETTER_DAYS = 60;
const LETTER_KINDS = ["demand", "arrangement"];
const LETTER_COLS = "id, loan_ref, client_name, amount_cents, pay_by, kind, sign_required, created_by, created_at, viewed_at, signed_at, signed_name, client_plan, plan_terms, proposal, decision, decided_at, decided_by, decision_note";
// A proposed arrangement: the page has a place for the client's payment plan
// and for QuickServe's acceptance, each with placeholder text between markers.
const PLAN_OPEN = "<!--PAYMENT-PLAN-->", PLAN_CLOSE = "<!--/PAYMENT-PLAN-->";
const LENDER_OPEN = "<!--LENDER-DECISION-->", LENDER_CLOSE = "<!--/LENDER-DECISION-->";
function between(html, open, close, insert) {
  const a = html.indexOf(open), b = html.indexOf(close);
  if (a < 0 || b < a) return null;
  return html.slice(0, a) + insert + html.slice(b + close.length);
}
const namDay = (ms) => new Date(ms + 2 * 3600_000).toISOString().slice(0, 10);
const nad = (cents) => "N$ " + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const longDate = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
// Checks the client's plan: principal instalments that add up to the principal
// owed (or to the whole balance when only charges are left), in date order
// from tomorrow, then one date for the finance charge, all within a year.
function checkPlan(terms, plan) {
  const today = namDay(Date.now()), latest = namDay(Date.now() + 366 * 86_400_000);
  const list = Array.isArray(plan && plan.instalments) ? plan.instalments : [];
  if (!list.length) throw new HttpError(400, "Enter at least one payment.");
  if (list.length > 12) throw new HttpError(400, "Use 12 payments or fewer.");
  const kind = terms.principal_cents > 0 ? "principal" : "balance";
  const target = terms.principal_cents > 0 ? terms.principal_cents : terms.charges_cents;
  let prev = today, sum = 0;
  const out = list.map((it, i) => {
    const date = String(it && it.date || ""), cents = Math.round(Number(it && it.amount) * 100);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date <= prev) throw new HttpError(400, i ? "Each payment date must be after the one before." : "The first payment must be after today.");
    if (date > latest) throw new HttpError(400, "All payments must be within a year.");
    if (!(cents > 0)) throw new HttpError(400, "Every payment needs an amount.");
    prev = date; sum += cents;
    return { date, amount: cents / 100, kind };
  });
  if (sum !== target) throw new HttpError(400, `Your payments add up to ${nad(sum)}. They must add up to ${nad(target)}.`);
  if (terms.principal_cents > 0 && terms.charges_cents > 0) {
    const cd = String(plan.chargeDate || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cd) || cd < prev) throw new HttpError(400, "Choose the date you'll pay the finance charge: on or after your last payment.");
    if (cd > latest) throw new HttpError(400, "All payments must be within a year.");
    out.push({ date: cd, amount: terms.charges_cents / 100, kind: "charge" });
  }
  return out;
}
function planTable(list) {
  const rows = list.map((it, i) => `<tr><td style="width:6%">${i + 1}</td><td>${esc(longDate(it.date))}</td><td>${it.kind === "charge" ? "Remaining finance charge" : it.kind === "principal" ? "Capital (amount lent)" : "Balance"}</td><td style="text-align:right;white-space:nowrap">${esc(nad(Math.round(it.amount * 100)))}</td></tr>`).join("");
  const total = list.reduce((s, it) => s + Math.round(it.amount * 100), 0);
  return `<table><tr style="font-weight:700"><td>#</td><td>Pay on or before</td><td>For</td><td style="text-align:right">Amount</td></tr>${rows}`
    + `<tr style="font-weight:700"><td></td><td colspan="2">Total</td><td style="text-align:right;white-space:nowrap">${esc(nad(total))}</td></tr></table>`;
}
async function issueLetter(request, env, staff) {
  const body = await request.json().catch(() => ({}));
  const html = String(body.html || "");
  if (badHtml(html)) throw new HttpError(400, "That letter couldn't be saved.");
  const loanRef = String(body.loanRef || "").trim().slice(0, 40);
  if (!/^[A-Z]{2,4}-[A-Z0-9-]{2,30}$/.test(loanRef)) throw new HttpError(400, "Which loan is this letter for?");
  const kind = LETTER_KINDS.includes(body.kind) ? body.kind : "demand";
  const sign = kind === "arrangement" && body.requireSignature ? 1 : 0;
  if (sign && html.split(SIGN_MARK).length !== 2) throw new HttpError(400, "That letter couldn't be saved.");
  const clientPlan = sign && body.clientPlan ? 1 : 0;
  let terms = null;
  if (clientPlan) {
    terms = { principal_cents: Math.round(Number(body.principal) * 100), charges_cents: Math.round(Number(body.charges) * 100) };
    if (!(terms.principal_cents >= 0 && terms.charges_cents >= 0 && terms.principal_cents + terms.charges_cents > 0)) throw new HttpError(400, "How much is owed?");
    if (!between(html, PLAN_OPEN, PLAN_CLOSE, "") || !between(html, LENDER_OPEN, LENDER_CLOSE, "")) throw new HttpError(400, "That letter couldn't be saved.");
  }
  if (sign && String(body.clientName || "").trim().length < 3) throw new HttpError(400, "Whose signature is needed?");
  const id = makeId(), token = makeToken(), t = now();
  const key = `letters/${id}.html`;
  await env.DOCS.put(key, html, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
  const cents = Math.round(Number(body.amount) * 100);
  await env.DB.prepare(
    `INSERT INTO letters (id, token_hash, r2_key, loan_ref, client_name, amount_cents, pay_by, kind, sign_required, created_by, created_at, expires_at, client_plan, plan_terms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, await sha256Hex(token), key, loanRef, String(body.clientName || "").slice(0, 120) || null,
    Number.isFinite(cents) ? cents : null, /^\d{4}-\d{2}-\d{2}$/.test(String(body.payBy || "")) ? body.payBy : null,
    kind, sign, staff.email, t, new Date(Date.now() + LETTER_DAYS * 86_400_000).toISOString(), clientPlan, terms ? JSON.stringify(terms) : null).run();
  return json(request, env, { id, link: (env.PUBLIC_SITE || "https://quickserve.group") + "/letter#" + token, days: LETTER_DAYS, createdAt: t }, 201);
}
async function letterByToken(request, env) {
  const token = String(request.headers.get("X-Letter-Token") || "");
  if (token.length < 20) throw new HttpError(404, "This letter link isn't valid.");
  const row = await env.DB.prepare(`SELECT * FROM letters WHERE token_hash = ?`).bind(await sha256Hex(token)).first();
  if (!row) {
    await rateLimit(env, "letterbad:" + clientIp(request), 60, 3600);
    throw new HttpError(404, "This letter link isn't valid.");
  }
  if (row.expires_at < now()) throw new HttpError(410, "This letter link has expired. WhatsApp us for a copy.");
  return row;
}
async function readLetter(request, env) {
  const row = await letterByToken(request, env);
  const object = await env.DOCS.get(row.signed_key || row.r2_key);
  if (!object) throw new HttpError(404, "This letter link isn't valid.");
  if (!row.viewed_at) await env.DB.prepare(`UPDATE letters SET viewed_at = ? WHERE id = ? AND viewed_at IS NULL`).bind(now(), row.id).run();
  const terms = row.plan_terms ? JSON.parse(row.plan_terms) : null;
  return json(request, env, {
    html: await object.text(), loanRef: row.loan_ref, sentAt: row.created_at, kind: row.kind,
    canSign: Boolean(row.sign_required && !row.signed_at && !row.decision), signed: Boolean(row.signed_at), signedAt: row.signed_at,
    clientPlan: Boolean(row.client_plan), principal: terms ? terms.principal_cents / 100 : null, charges: terms ? terms.charges_cents / 100 : null,
    proposal: row.proposal ? JSON.parse(row.proposal) : null, decision: row.decision, decidedAt: row.decided_at, decisionNote: row.decision_note
  });
}
async function signLetter(request, env, ctx) {
  const row = await letterByToken(request, env);
  if (!row.sign_required) throw new HttpError(409, "This letter doesn't need a signature.");
  if (row.signed_at) return json(request, env, { ok: true, signedAt: row.signed_at });
  const body = await readJson(request);
  if (!body.agree) throw new HttpError(400, "Tick the box to agree to sign electronically.");
  if (!sameName(body.name, row.client_name)) throw new HttpError(400, "Type your full name exactly as it appears on the letter.");
  const sig = String(body.signature || "");
  if (!/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(sig) || sig.length < 400 || sig.length > 300_000) throw new HttpError(400, "Draw your signature in the box.");
  let proposal = null;
  if (row.client_plan) proposal = checkPlan(JSON.parse(row.plan_terms), body.plan);
  const issued = await env.DOCS.get(row.r2_key);
  if (!issued) throw new HttpError(409, "This letter can't be signed.");
  const t = now(), ip = clientIp(request), name = String(body.name).trim().replace(/\s+/g, " ");
  const when = new Date(Date.parse(t) + 2 * 3600_000).toISOString().replace("T", " ").slice(0, 16) + " (Namibian time)";
  const block = `<img src="${sig}" alt="Signature" style="max-height:44px;max-width:100%;display:block">`
    + `<div style="font-size:7.5pt;color:#555;line-height:1.25;margin-top:2px">Signed electronically by ${esc(name)} on ${esc(when)} · IP ${esc(ip)}</div>`;
  const key = row.r2_key.replace(/\.html$/, "-signed.html");
  let page = (await issued.text()).replace(SIGN_MARK, block);
  if (proposal) page = between(page, PLAN_OPEN, PLAN_CLOSE, planTable(proposal));
  await env.DOCS.put(key, page, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
  await env.DB.prepare(`UPDATE letters SET signed_at = ?, signed_name = ?, signed_key = ?, proposal = ?, viewed_at = COALESCE(viewed_at, ?) WHERE id = ? AND signed_at IS NULL`)
    .bind(t, name, key, proposal ? JSON.stringify(proposal) : null, t, row.id).run();
  await laterStep(ctx, notifyStaff(env, proposal
    ? { title: "Payment arrangement proposed", body: name + " proposed a payment plan for " + row.loan_ref + ". Accept or decline it.", url: "/#collections", tag: row.id + "-signed" }
    : { title: "Payment arrangement signed", body: name + " signed the payment arrangement for " + row.loan_ref + ".", url: "/#collections", tag: row.id + "-signed" }));
  return json(request, env, { ok: true, signedAt: t, proposal });
}
// QuickServe accepts or declines the plan a client proposed and signed. An
// accepted plan gets QuickServe's signature on the client's copy.
async function decideArrangement(request, env, staff, id, ctx) {
  const row = await env.DB.prepare(`SELECT * FROM letters WHERE id = ?`).bind(id).first();
  if (!row || !row.client_plan) throw new HttpError(404, "There's no proposed arrangement with that number.");
  if (!row.signed_at) throw new HttpError(409, "The client hasn't proposed and signed a plan yet.");
  if (row.decision) throw new HttpError(409, `This arrangement was already ${row.decision}.`);
  const body = await readJson(request);
  const decision = body.decision === "accept" ? "accepted" : body.decision === "decline" ? "declined" : "";
  if (!decision) throw new HttpError(400, "Accept or decline?");
  const note = String(body.note || "").trim().slice(0, 600);
  if (decision === "declined" && note.length < 5) throw new HttpError(400, "Say why, so the client can propose something else.");
  const t = now();
  if (decision === "accepted") {
    const lender = String(body.lenderHtml || "");
    if (lender.length > 300_000 || /<script|<iframe|<object|<embed|\son[a-z]+\s*=|javascript:/i.test(lender)) throw new HttpError(400, "That signature couldn't be used.");
    const when = longDate(namDay(Date.parse(t)));
    const signed = await env.DOCS.get(row.signed_key);
    if (!signed) throw new HttpError(409, "The signed arrangement is missing.");
    const page = between(await signed.text(), LENDER_OPEN, LENDER_CLOSE,
      lender + `<div style="font-size:7.5pt;color:#555;line-height:1.25;margin-top:2px">Accepted for QuickServe Cashloan by ${esc(staff.email)} on ${esc(when)}</div>`);
    if (page) await env.DOCS.put(row.signed_key, page, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
  }
  const r = await env.DB.prepare(`UPDATE letters SET decision = ?, decided_at = ?, decided_by = ?, decision_note = ? WHERE id = ? AND decision IS NULL`)
    .bind(decision, t, staff.email, note || null, id).run();
  if (!r.meta || r.meta.changes !== 1) throw new HttpError(409, "Someone decided this arrangement just now.");
  return json(request, env, { ok: true, decision, decidedAt: t, proposal: row.proposal ? JSON.parse(row.proposal) : null });
}
async function listLetters(request, env, staff) {
  const loanRef = new URL(request.url).searchParams.get("loanRef") || "";
  const q = loanRef
    ? env.DB.prepare(`SELECT ${LETTER_COLS} FROM letters WHERE loan_ref = ? ORDER BY created_at DESC`).bind(loanRef)
    : env.DB.prepare(`SELECT ${LETTER_COLS} FROM letters ORDER BY created_at DESC LIMIT 500`);
  const { results } = await q.all();
  return json(request, env, { letters: results });
}

// ---- staff ---------------------------------------------------------------------

// Staff issue the Pre-Agreement Statement: we keep the exact page the
// applicant will see, and hand back a private link for WhatsApp.
const STATEMENT_DAYS = 14;
async function issueStatement(request, env, staff, id) {
  const app = await loadApp(env, id);
  if (!["approved", "converted"].includes(app.status)) throw new HttpError(409, "Approve the application before sending the statement.");
  const body = await request.json().catch(() => ({}));
  const html = String(body.html || "");
  if (!/^<!doctype html>/i.test(html) || html.length > 1_500_000) throw new HttpError(400, "That statement couldn't be saved.");
  // The page is shown to the applicant: no scripts or script-like attributes.
  if (/<script|<iframe|<object|<embed|\son[a-z]+\s*=|javascript:/i.test(html)) throw new HttpError(400, "That statement couldn't be saved.");
  if (!env.TRACK_SESSION_SECRET) throw new HttpError(503, "Statement links aren't set up yet.");
  const t = now();
  const key = `statements/${id}/${t.replace(/[:.]/g, "-")}.html`;
  await env.DOCS.put(key, html, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
  await env.DB.prepare(`UPDATE applications SET statement_key = ?, statement_issued_at = ? WHERE id = ?`).bind(key, t, id).run();
  await event(env, id, "staff:" + staff.email, "statement_issued", {
    total: body.total == null ? null : String(body.total).slice(0, 40),
    due: body.due == null ? null : String(body.due).slice(0, 20),
    validUntil: body.validUntil == null ? null : String(body.validUntil).slice(0, 20)
  });
  const pass = await makeTrackSession(env.TRACK_SESSION_SECRET, id, STATEMENT_DAYS * 86_400_000);
  const site = env.PUBLIC_SITE || "https://quickserve.group";
  return json(request, env, { link: site + "/track#t=" + pass, days: STATEMENT_DAYS, issuedAt: t });
}

async function listApplications(request, env, legacyShape) {
  const url = new URL(request.url);
  const status = url.searchParams.get("status");
  const q = (url.searchParams.get("q") || "").trim();
  const where = ["status <> 'draft'"];
  const binds = [];
  if (status === "recommended") where.push("recommendation IS NOT NULL AND status IN ('new','in_review','info_requested')");
  else if (status === "open") where.push("status IN ('new','in_review')");
  else if (status && STAFF_STATUSES.concat(["new", "converted"]).includes(status)) { where.push("status = ?"); binds.push(status); }
  const month = (url.searchParams.get("month") || "").replace(/\D/g, "");
  if (month.length === 4) { where.push("id LIKE ?"); binds.push("QSA-" + month + "-%"); }
  if (q) {
    const like = "%" + q.replace(/[%_]/g, "") + "%";
    const digits = q.replace(/\D/g, "");
    where.push("(full_name LIKE ? OR id LIKE ?" + (digits.length >= 4 ? " OR national_id LIKE ? OR phone LIKE ?" : "") + ")");
    binds.push(like, like);
    if (digits.length >= 4) binds.push("%" + digits + "%", "%" + digits + "%");
  }
  const { results } = await env.DB.prepare(
    `SELECT id, created_at, submitted_at, status, full_name, phone, national_id, employer, purpose,
            amount_cents, total_cents, payday, id_type, above_standard, ledger_client_ref, ledger_loan_ref,
            recommendation, recommended_by, contact_pending
     FROM applications WHERE ${where.join(" AND ")} ORDER BY submitted_at DESC LIMIT 300`
  ).bind(...binds).all();
  const { results: counts } = await env.DB.prepare(
    `SELECT status, COUNT(*) AS n FROM applications WHERE status <> 'draft' GROUP BY status
     UNION ALL SELECT 'recommended', COUNT(*) FROM applications WHERE recommendation IS NOT NULL AND status IN ('new','in_review','info_requested')`
  ).all();

  if (legacyShape) {
    return json(request, env, {
      applications: results.map((a) => ({ ...a, created_at: a.submitted_at || a.created_at, repay_date: a.payday }))
    });
  }
  return json(request, env, {
    applications: results,
    counts: Object.fromEntries(counts.map((c) => [c.status, c.n]))
  });
}

async function getApplication(request, env, staff, id) {
  let app = await loadApp(env, id);
  if (app.status === "draft") throw new HttpError(404, "This application hasn't been handed in yet.");
  await eventOnce(env, id, "staff:" + staff.email, "opened", null);
  if (app.status === "new") {
    await env.DB.prepare(`UPDATE applications SET status = 'in_review', updated_at = ? WHERE id = ? AND status = 'new'`).bind(now(), id).run();
    await event(env, id, "staff:" + staff.email, "status", { from: "new", to: "in_review" });
    app = await loadApp(env, id);
  }
  const { results: files } = await env.DB.prepare(
    `SELECT id, kind, label, mime, bytes, uploaded_at, uploaded_by FROM application_files
     WHERE application_id = ? AND deleted_at IS NULL ORDER BY uploaded_at`
  ).bind(id).all();
  const { results: events } = await env.DB.prepare(
    `SELECT at, actor, type, detail_json FROM application_events WHERE application_id = ? ORDER BY id DESC`
  ).bind(id).all();
  const { results: others } = await env.DB.prepare(
    `SELECT id, status, submitted_at, amount_cents FROM applications
     WHERE id <> ? AND status <> 'draft' AND (national_id = ? OR phone = ?) ORDER BY submitted_at DESC LIMIT 10`
  ).bind(id, app.national_id, app.phone).all();

  for (const k of ["upload_token_hash", "track_token_hash"]) delete app[k];
  app.affordability = app.affordability_json ? safeJson(app.affordability_json) : null;
  delete app.affordability_json;
  return json(request, env, {
    application: app,
    you: { email: staff.email, role: staff.role, approvalLimit: staff.limitCents == null ? null : staff.limitCents / 100 },
    ledgerMatches: await ledgerMatch(env, staff, app),
    files,
    events: events.map((e) => ({ ...e, detail: e.detail_json ? JSON.parse(e.detail_json) : null, detail_json: undefined })),
    otherApplications: others
  });
}

async function streamFile(request, env, staff, id, fileId) {
  const file = await env.DB.prepare(
    `SELECT * FROM application_files WHERE id = ? AND application_id = ? AND deleted_at IS NULL`
  ).bind(fileId, id).first();
  if (!file) throw new HttpError(404, "File not found.");
  await eventOnce(env, id, "staff:" + staff.email, "document_viewed", { fileId, kind: file.kind });
  const object = await env.DOCS.get(file.r2_key);
  if (!object) throw new HttpError(404, "File missing from storage.");
  return new Response(object.body, {
    headers: {
      ...corsHeaders(request, env),
      "Content-Type": file.mime,
      "Content-Disposition": `inline; filename="${id}-${file.kind}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

async function setStatus(request, env, staff, id) {
  const app = await loadApp(env, id);
  const body = await readJson(request);
  const to = String(body.status || "");
  if (!STAFF_STATUSES.includes(to)) throw new HttpError(400, "Unknown status.");
  if (app.status === "draft" || app.status === "converted") throw new HttpError(409, `Can't change an application that is ${app.status}.`);
  const message = String(body.applicantMessage || "").trim().slice(0, 500) || null;
  if (to === "info_requested" && !message) throw new HttpError(400, "Write what the applicant needs to send.");
  if (to === "declined" && !message) throw new HttpError(400, "Write the reason the applicant will see on their tracking page.");
  if (to === "approved" && staff.role !== "owner" && (staff.limitCents == null || app.amount_cents > staff.limitCents)) {
    throw new HttpError(403, staff.limitCents == null
      ? "You can't approve applications. Recommend it to the owner instead."
      : `This is above your approval limit of N$ ${(staff.limitCents / 100).toLocaleString("en-US")}. Recommend it to the owner instead.`, { code: "above_limit" });
  }
  // The assessment's hard rules (document 03) can't be overridden by anyone.
  const sheet = app.affordability_json ? safeJson(app.affordability_json) : null;
  if (to === "approved" && sheet && sheet.v === 2 && (sheet.mustDecline || (Array.isArray(sheet.hardFail) && sheet.hardFail.length))) {
    throw new HttpError(409, sheet.mustDecline
      ? "The saved affordability assessment shows no disposable income, so the application must be declined."
      : "The saved affordability assessment fails a regulatory check, so it can't be approved.", { code: "assessment_fails" });
  }
  if (to === "approved") await policyCheck(env, app, staff, sheet);
  const note = String(body.note || "").trim().slice(0, 1000) || null;
  const t = now();
  const decided = to === "approved" || to === "declined";

  const contact = ["info_requested", "approved", "declined"].includes(to) ? to : null;
  await env.DB.prepare(`UPDATE applications SET contact_pending = ? WHERE id = ?`).bind(contact, id).run();
  await env.DB.prepare(
    `UPDATE applications SET status = ?, updated_at = ?, applicant_message = ?,
       decided_at = CASE WHEN ? THEN ? ELSE decided_at END,
       decided_by = CASE WHEN ? THEN ? ELSE decided_by END,
       decided_note = COALESCE(?, decided_note)
     WHERE id = ?`
  ).bind(to, t, message, decided ? 1 : 0, t, decided ? 1 : 0, staff.email, note, id).run();
  await event(env, id, "staff:" + staff.email, "status", {
    from: app.status, to, note, applicantMessage: message,
    // What the decision was based on, kept with the decision.
    basis: decided ? {
      role: staff.role, approvalLimit: staff.limitCents == null ? null : staff.limitCents / 100,
      amount: app.amount_cents / 100, total: app.total_cents / 100, aboveStandard: Boolean(app.above_standard),
      affordability: assessmentSummary(sheet),
      recommendation: app.recommendation ? { by: app.recommended_by, recommendation: app.recommendation, note: app.recommendation_note } : null
    } : undefined
  });
  return json(request, env, { ok: true, status: to });
}

// The assessment (document 03): the worksheet, the statement figures and what
// the analyst found. Stored whole; too large is refused rather than cut short.
const ASSESSMENT_MAX = 64000;
function safeJson(text) { try { return JSON.parse(text); } catch { return null; } }
// What a decision keeps of the assessment: the figures it rested on.
function assessmentSummary(a) {
  if (!a || a.v !== 2) return a || null;
  const keep = ["v", "A8", "B12", "C10", "D4", "policyPct", "D6", "repayment", "share", "yesCount", "hardFail", "mustDecline", "bureau",
    "income", "expenses", "debts", "leftOver", "savedBy", "savedAt"];
  return Object.fromEntries(keep.filter((k) => k in a).map((k) => [k, a[k]]));
}

async function saveAffordability(request, env, staff, id) {
  await loadApp(env, id);
  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected the assessment.");
  const sheet = JSON.stringify(body);
  if (sheet.length > ASSESSMENT_MAX) throw new HttpError(413, "The assessment is too large to save. Remove some notes and try again.");
  await env.DB.prepare(`UPDATE applications SET affordability_json = ?, updated_at = ? WHERE id = ?`).bind(sheet, now(), id).run();
  await event(env, id, "staff:" + staff.email, "affordability_saved", null);
  return json(request, env, { ok: true });
}

async function whatsappSent(request, env, staff, id) {
  const app = await loadApp(env, id);
  const body = await request.json().catch(() => ({}));
  // Any other contact (an ad-hoc WhatsApp or a call) is logged too.
  if (body.channel) {
    const channel = body.channel === "call" ? "call" : "whatsapp";
    await event(env, id, "staff:" + staff.email, "contacted", { channel, message: String(body.message || "").slice(0, 600) || null });
    if (!body.confirm) return json(request, env, { ok: true });
  }
  if (!app.contact_pending) return json(request, env, { ok: true, already: true });
  await env.DB.prepare(`UPDATE applications SET contact_pending = NULL WHERE id = ?`).bind(id).run();
  await event(env, id, "staff:" + staff.email, "whatsapp_sent", { about: app.contact_pending });
  return json(request, env, { ok: true });
}

// ---- operations policy (from POLICY_START, 1 January 2027) -------------------
// The hard rules of the Operations Policy (document 12) that no one can
// override: full documents, the saved assessment, the salary limit, two
// people on every loan, and no approving a loan for someone you're connected
// to. Changing a number here is a code change, on purpose.
const POLICY_SALARY_PCT = 30;
function policyOn(env) { return now().slice(0, 10) >= String(env.POLICY_START || "2027-01-01"); }
async function policyCheck(env, app, staff, sheet) {
  if (!policyOn(env)) return;
  const refuse = (msg, code) => { throw new HttpError(409, msg, { code }); };
  const { results } = await env.DB.prepare(`SELECT DISTINCT kind FROM application_files WHERE application_id = ?`).bind(app.id).all();
  const kinds = results.map((r) => r.kind);
  const missing = [["id", "ID or passport"], ["payslip", "latest payslip"], ["bank", "3-month bank statement"]].filter(([k]) => !kinds.includes(k)).map(([, n]) => n);
  if (missing.length) refuse("The policy needs every document before a decision. Missing: " + missing.join(", ") + ".", "policy_documents");
  if (!sheet || sheet.v !== 2) refuse("Save the affordability assessment before approving.", "policy_assessment");
  const netPay = Number(sheet.A6) || 0, limit = Math.floor(netPay * 100 * POLICY_SALARY_PCT / 100); // in cents
  if (!(netPay > 0) || app.total_cents > limit) {
    refuse(`The repayment (N$ ${(app.total_cents / 100).toFixed(2)}) is more than ${POLICY_SALARY_PCT}% of verified net pay`
      + (netPay > 0 ? ` (N$ ${(limit / 100).toFixed(2)} of N$ ${netPay.toFixed(2)})` : "") + ". Offer a smaller amount or decline.", "policy_salary");
  }
  const to = app.connected_to || "";
  if ((to === "owner" && staff.role === "owner") || (to === "staff:" + staff.email)) {
    refuse("You're connected to this applicant, so you can't approve it. Another person must decide.", "policy_connected");
  }
  // Two people: an owner's approval rests on the analyst's recommendation,
  // unless the analyst is the one connected to the applicant.
  if (staff.role === "owner" && !to.startsWith("staff:")) {
    if (app.recommendation !== "approve" || !app.recommended_by || app.recommended_by === staff.email) {
      refuse("The credit analyst must recommend this loan before the owner can approve it.", "policy_two_people");
    }
  }
}
// Staff flag an applicant who is connected to the business: the owner, a
// staff member (staff:<email>), a member (partner) or someone else close.
async function markConnected(request, env, staff, id) {
  const app = await loadApp(env, id);
  const body = await readJson(request);
  const to = String(body.connectedTo || "");
  if (!/^(owner|member|other|staff:[^\s@]+@[^\s@]+\.[^\s@]+)$/.test(to)) throw new HttpError(400, "Who is the applicant connected to?");
  const rel = String(body.relationship || "").trim().slice(0, 160);
  if (rel.length < 3) throw new HttpError(400, "Say how they're connected, for example \u201ccousin\u201d or \u201cfriend\u201d.");
  const t = now();
  await env.DB.prepare(`UPDATE applications SET connected_to = ?, connected_relationship = ?, connected_by = ?, connected_at = ?, updated_at = ? WHERE id = ?`)
    .bind(to, rel, staff.email, t, t, app.id).run();
  await event(env, app.id, "staff:" + staff.email, "connected", { connectedTo: to, relationship: rel });
  return json(request, env, { ok: true });
}

async function recommend(request, env, staff, id) {
  const app = await loadApp(env, id);
  if (!["new", "in_review", "info_requested"].includes(app.status)) throw new HttpError(409, `Can't recommend an application that is ${app.status}.`);
  const body = await readJson(request);
  const rec = String(body.recommendation || "");
  if (!["approve", "decline"].includes(rec)) throw new HttpError(400, "Recommend approve or decline.");
  const note = String(body.note || "").trim().slice(0, 1000);
  if (!note) throw new HttpError(400, "Add a short note on why, for the owner.");
  if (app.connected_to === "staff:" + staff.email) throw new HttpError(409, "You're connected to this applicant, so the owner decides it alone.", { code: "policy_connected" });
  const t = now();
  await env.DB.prepare(
    `UPDATE applications SET recommendation = ?, recommendation_note = ?, recommended_by = ?, recommended_at = ?,
       status = CASE WHEN status = 'new' THEN 'in_review' ELSE status END, updated_at = ? WHERE id = ?`
  ).bind(rec, note, staff.email, t, t, id).run();
  await event(env, id, "staff:" + staff.email, "recommended", { recommendation: rec, note });
  return json(request, env, { ok: true });
}

async function markConverted(request, env, staff, id, ctx) {
  requireOwner(staff);
  const app = await loadApp(env, id);
  if (app.status !== "approved") throw new HttpError(409, "Approve the application before creating the loan.");
  const body = await readJson(request);
  const clientId = String(body.clientId || "").slice(0, 80), loanId = String(body.loanId || "").slice(0, 80);
  const clientRef = String(body.clientRef || "").slice(0, 20) || null, loanRef = String(body.loanRef || "").slice(0, 20) || null;
  if (!clientId || !loanId) throw new HttpError(400, "clientId and loanId are required.");
  const t = now();
  await env.DB.prepare(
    `UPDATE applications SET status = 'converted', ledger_client_id = ?, ledger_loan_id = ?, ledger_client_ref = ?, ledger_loan_ref = ?,
       converted_at = ?, updated_at = ? WHERE id = ?`
  ).bind(clientId, loanId, clientRef, loanRef, t, t, id).run();
  await event(env, id, "staff:" + staff.email, "status", { from: "approved", to: "converted", clientId, loanId, clientRef, loanRef });
  // Every staff device hears about a payout, like a new application.
  const amount = "N$ " + Math.round((app.amount_cents || 0) / 100).toLocaleString("en-US").replace(/,/g, " ");
  await laterStep(ctx, notifyStaff(env, {
    title: "Paid out " + id,
    body: [amount + " to " + (app.full_name || "the applicant"), loanRef ? "loan " + loanRef : null, "by " + staff.email].filter(Boolean).join(" · "),
    url: "/?app=" + id,
    tag: id + "-paid"
  }));
  return json(request, env, { ok: true });
}

// Logs a view at most once per person per application (or file) per 30 minutes,
// so the trail shows who looked at what without filling up with refreshes.
async function eventOnce(env, id, actor, type, detail) {
  const since = new Date(Date.now() - 30 * 60_000).toISOString();
  const key = detail && detail.fileId ? `%"fileId":"${detail.fileId}"%` : "%";
  const seen = await env.DB.prepare(
    `SELECT 1 FROM application_events WHERE application_id = ? AND actor = ? AND type = ? AND at > ? AND COALESCE(detail_json, '') LIKE ? LIMIT 1`
  ).bind(id, actor, type, since, key).first();
  if (!seen) await event(env, id, actor, type, detail);
}

// ---- audit trail (owners) -----------------------------------------------------------

const AUDIT_LABELS = {
  draft_created: "Started an application", submitted: "Handed in", document_added: "Sent a requested document",
  opened: "Opened the application", document_viewed: "Viewed a document", whatsapp_sent: "Confirmed the applicant was told on WhatsApp", contacted: "Contacted the applicant", affordability_saved: "Saved the affordability worksheet",
  recommended: "Recommended", status: "Changed status",
  statement_issued: "Sent the Pre-Agreement Statement", statement_viewed: "Opened the Pre-Agreement Statement",
  statement_accepted: "Accepted the Pre-Agreement Statement", bank_details_saved: "Saved bank details",
  agreement_issued: "Sent the loan agreement", agreement_viewed: "Opened the loan agreement", agreement_signed: "Signed the loan agreement"
};

async function auditLog(request, env, staff) {
  requireOwner(staff);
  const u = new URL(request.url);
  const where = ["1 = 1"], binds = [];
  const from = u.searchParams.get("from"), to = u.searchParams.get("to");
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) { where.push("e.at >= ?"); binds.push(from + "T00:00:00Z"); }
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) { where.push("e.at < ?"); binds.push(new Date(Date.parse(to + "T00:00:00Z") + 86_400_000).toISOString()); }
  const actor = u.searchParams.get("actor");
  if (actor) { where.push("e.actor = ?"); binds.push(actor); }
  const type = u.searchParams.get("type");
  if (type === "decision") where.push("e.type = 'status' AND json_extract(e.detail_json, '$.to') IN ('approved','declined','converted')");
  else if (type && AUDIT_LABELS[type]) { where.push("e.type = ?"); binds.push(type); }
  const q = (u.searchParams.get("q") || "").trim();
  if (q) { where.push("(e.application_id LIKE ? OR a.full_name LIKE ?)"); binds.push("%" + q + "%", "%" + q + "%"); }
  const csv = u.searchParams.get("format") === "csv";
  const before = Number(u.searchParams.get("before") || 0);
  if (before > 0 && !csv) { where.push("e.id < ?"); binds.push(before); }
  const limit = csv ? 20000 : 200;
  const { results } = await env.DB.prepare(
    `SELECT e.id, e.at, e.actor, e.type, e.detail_json, e.application_id, a.full_name, a.amount_cents, a.status AS current_status
     FROM application_events e LEFT JOIN applications a ON a.id = e.application_id
     WHERE ${where.join(" AND ")} AND a.status <> 'draft'
     ORDER BY e.id DESC LIMIT ${limit}`
  ).bind(...binds).all();
  const rows = results.map((r) => ({ ...r, detail: r.detail_json ? JSON.parse(r.detail_json) : null, detail_json: undefined }));

  if (csv) {
    const cell = (v) => { const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const lines = [["When (UTC)", "Who", "Application", "Applicant", "Amount (N$)", "Action", "From", "To", "Note / reason", "Message to applicant", "Details"].join(",")];
    for (const r of rows.reverse()) {
      const d = r.detail || {};
      lines.push([r.at, r.actor.replace(/^staff:/, ""), r.application_id, r.full_name, r.amount_cents == null ? "" : (r.amount_cents / 100).toFixed(2),
        AUDIT_LABELS[r.type] || r.type, d.from || "", d.to || "", d.note || d.recommendation || "", d.applicantMessage || "",
        d.basis ? JSON.stringify(d.basis) : (d.kind || d.loanRef || "")].map(cell).join(","));
    }
    return new Response(lines.join("\r\n") + "\r\n", {
      headers: { ...corsHeaders(request, env), "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="quickserve-audit-${new Date().toISOString().slice(0, 10)}.csv"`, "Cache-Control": "no-store" }
    });
  }
  const { results: actors } = await env.DB.prepare(`SELECT DISTINCT actor FROM application_events ORDER BY actor`).all();
  return json(request, env, { events: rows, actors: actors.map((a) => a.actor), more: rows.length === limit });
}

// ---- push notifications to staff ----------------------------------------------------

async function pushSubscribe(request, env, staff) {
  const body = await readJson(request);
  const sub = body.subscription || {};
  const keys = sub.keys || {};
  let host = "";
  try { host = new URL(sub.endpoint).hostname; } catch { /* checked below */ }
  const known = /(^|\.)(googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/.test(host);
  if (!known || !keys.p256dh || !keys.auth) throw new HttpError(400, "That isn't a valid notification subscription.");
  const id = await sha256Hex(sub.endpoint);
  await env.DB.prepare(
    `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, staff_email, device, created_at) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, staff_email = excluded.staff_email,
       device = excluded.device, failures = 0`
  ).bind(id, sub.endpoint, keys.p256dh, keys.auth, staff.email, String(body.device || "").slice(0, 80), now()).run();
  return json(request, env, { ok: true });
}

async function pushUnsubscribe(request, env, staff) {
  const body = await readJson(request);
  if (body.endpoint) await env.DB.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).bind(await sha256Hex(String(body.endpoint))).run();
  return json(request, env, { ok: true });
}

async function pushTest(request, env, staff) {
  const result = await notifyStaff(env, {
    title: "QuickServe notifications are on",
    body: "You'll get a notification like this for every new application.",
    url: "/?app=",
    tag: "test"
  }, staff.email);
  return json(request, env, result);
}

// Sends to every staff device (or only `onlyEmail`'s). Never throws: a
// notification problem must not stop an application being handed in.
export async function notifyStaff(env, message, onlyEmail) {
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC_KEY) return { sent: 0, devices: 0, configured: false };
  try {
    const q = onlyEmail
      ? env.DB.prepare(`SELECT * FROM push_subscriptions WHERE staff_email = ?`).bind(onlyEmail)
      : env.DB.prepare(`SELECT * FROM push_subscriptions`);
    const { results: subs } = await q.all();
    let sent = 0;
    await Promise.all(subs.map(async (s) => {
      let status = 0;
      try { status = await sendPush(s, message, env); } catch (e) { console.error("push", e && e.message); }
      if (status >= 200 && status < 300) {
        sent += 1;
        await env.DB.prepare(`UPDATE push_subscriptions SET last_ok_at = ?, failures = 0 WHERE id = ?`).bind(now(), s.id).run();
      } else if (status === 404 || status === 410 || s.failures >= 20) {
        await env.DB.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).bind(s.id).run();   // device turned them off
      } else {
        await env.DB.prepare(`UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?`).bind(s.id).run();
      }
    }));
    return { sent, devices: subs.length, configured: true };
  } catch (e) {
    console.error("notifyStaff", e && e.message);
    return { sent: 0, devices: 0, configured: true, error: true };
  }
}

// ---- retention -------------------------------------------------------------------

export async function cleanUp(env) {
  const day = 86_400_000;
  const draftCutoff = new Date(Date.now() - 7 * day).toISOString();
  const keepDays = Number(env.RETENTION_DAYS || 180);
  const closedCutoff = new Date(Date.now() - keepDays * day).toISOString();

  const { results: drafts } = await env.DB.prepare(
    `SELECT id FROM applications WHERE status = 'draft' AND created_at < ?`
  ).bind(draftCutoff).all();
  for (const d of drafts) {
    const { results: files } = await env.DB.prepare(`SELECT r2_key FROM application_files WHERE application_id = ?`).bind(d.id).all();
    for (const f of files) await env.DOCS.delete(f.r2_key);
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM application_files WHERE application_id = ?`).bind(d.id),
      env.DB.prepare(`DELETE FROM application_events WHERE application_id = ?`).bind(d.id),
      env.DB.prepare(`DELETE FROM applications WHERE id = ?`).bind(d.id)
    ]);
  }

  const { results: old } = await env.DB.prepare(
    `SELECT f.id, f.r2_key, f.application_id FROM application_files f JOIN applications a ON a.id = f.application_id
     WHERE a.status IN ('declined','withdrawn') AND a.updated_at < ? AND f.deleted_at IS NULL`
  ).bind(closedCutoff).all();
  const t = now();
  for (const f of old) {
    await env.DOCS.delete(f.r2_key);
    await env.DB.prepare(`UPDATE application_files SET deleted_at = ? WHERE id = ?`).bind(t, f.id).run();
  }
  return { draftsRemoved: drafts.length, filesRemoved: old.length };
}
