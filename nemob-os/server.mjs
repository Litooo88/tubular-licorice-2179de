// NEMOB OS V1 — lokal server. Noll beroenden (node:http).
//
// Start:  node nemob-os/server.mjs   (från repo-roten)
// Konfig: nemob-os/.env  (se .env.example) eller vanliga miljövariabler.
//
// Servern serverar dashboarden (nemob-os/public) och ett litet JSON-API.
// Privata uppgifter sparas lokalt i nemob-os/data/. Företagets ringstatus och
// verkstadsändringar sparas via Nordic-admin av autentiserade NEMOB OS-användare.

import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, defaultStorePath } from "./lib/store.mjs";
import { newTask, taskPatch } from "./lib/tasks.mjs";
import { generatePlan, summarizeDay } from "./lib/plan.mjs";
import { fetchNordicBrief } from "./lib/nordic.mjs";
import { inboxRequest, inboxRow } from "./lib/inbox.mjs";
import { readAssistant } from "./lib/assistant.mjs";
import { readUnifiedBusiness, readUnifiedPlanning } from "./lib/unified.mjs";
import { fetchAdminCases } from "./lib/admin-cases.mjs";
import { openCasesPrioritized, searchCases } from "./lib/lookup.mjs";
import { adviseTask } from "./lib/advice.mjs";
import { runAdminAction } from "./lib/admin-actions.mjs";
import {
  readRingList, readRingContact, updateRingContact, reviewWorkshopReport, readReportCase, saveReportCase,
} from "./lib/workspace-actions.mjs";
import { banner as batterirefBanner, beslutsstod, loadBatteriref, searchRows } from "./lib/batteriref.mjs";
import {
  CanonicalKnowledgeSource,
  RepairIntelligenceError,
  canonicalPathsConflict,
} from "./lib/repair-intelligence.mjs";
import {
  RepairFeedbackStore,
  defaultRepairFeedbackPath,
} from "./lib/repair-feedback.mjs";
import { AREAS, RISK_LEVELS, STATUSES, stockholmDate } from "./lib/constants.mjs";
import {
  SessionStore,
  pinMatches,
  requestSessionToken,
  resolveAuthConfig,
  sessionCookie,
} from "./lib/auth.mjs";

const BASE_DIR = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = resolve(BASE_DIR, "public");
const DATA_DIR = resolve(BASE_DIR, "data");
const CACHE_PATH = join(DATA_DIR, "nordic-cache.json");

// Läs nemob-os/.env om den finns. Värden loggas aldrig och skriver inte
// över redan satta miljövariabler.
const loadDotEnv = () => {
  const envPath = join(BASE_DIR, ".env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!match || line.trim().startsWith("#")) continue;
    const [, key, rawValue] = match;
    if (process.env[key] === undefined) {
      process.env[key] = rawValue.replace(/^["']|["']$/g, "");
    }
  }
};
loadDotEnv();

const PORT = Number(process.env.NEMOB_OS_PORT || 4571);
const AUTH = resolveAuthConfig(process.env);
if (AUTH.error) {
  // Fail-safe: starta aldrig oskyddad utanför loopback. (PIN-värdet loggas aldrig.)
  console.error(AUTH.error);
  process.exit(1);
}
const sessions = new SessionStore();
const store = new Store(process.env.NEMOB_OS_STORE_PATH || defaultStorePath(BASE_DIR));
const canonicalPath = String(process.env.REPAIR_INTELLIGENCE_CANON_PATH || "").trim();
const feedbackPath = String(
  process.env.REPAIR_INTELLIGENCE_FEEDBACK_PATH || defaultRepairFeedbackPath(BASE_DIR),
).trim();
const knowledgeSource = new CanonicalKnowledgeSource({
  filePath: canonicalPath,
  expectedSha256: process.env.REPAIR_INTELLIGENCE_CANON_SHA256 || "",
});
const feedbackPathConflict = canonicalPathsConflict(canonicalPath, feedbackPath);
const feedbackStore = feedbackPathConflict ? null : new RepairFeedbackStore(feedbackPath);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

const loginHtml = (wrongPin, next = "/") => `<!doctype html>
<html lang="sv"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>NEMOB OS — lås upp</title>
<style>
  body{background:#0d1210;color:#e8efe9;font-family:system-ui,sans-serif;display:flex;
       align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px}
  form{background:#151d18;border:1px solid #2a3830;border-radius:12px;padding:28px;
       width:min(340px,100%);text-align:center}
  h1{font-size:18px;letter-spacing:.08em;margin:0 0 4px}h1 span{color:#47d178}
  p{color:#93a49a;font-size:13px;margin:0 0 16px}
  input{width:100%;box-sizing:border-box;background:#0d1210;border:1px solid #2a3830;color:#e8efe9;
        border-radius:8px;padding:14px;font-size:22px;text-align:center;letter-spacing:.3em}
  button{width:100%;margin-top:12px;background:#1f5c37;border:1px solid #2f7a4c;color:#e8efe9;
         border-radius:8px;padding:14px;font-size:16px;font-weight:600;cursor:pointer}
  .err{color:#f5c0b8;font-size:13px;margin-top:10px}
</style></head><body>
<form method="post" action="/api/login">
  <input type="hidden" name="next" value="${next}">
  <h1>NEMOB <span>OS</span></h1><p>Ange PIN för att låsa upp</p>
  <input name="pin" type="password" inputmode="numeric" autocomplete="current-password" autofocus required>
  <button type="submit">Lås upp</button>
  ${wrongPin ? '<div class="err">Fel PIN — försök igen.</div>' : ""}
</form></body></html>`;

const json = (res, body, status = 200) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
};

const readBody = (req) =>
  new Promise((resolvePromise, rejectPromise) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        rejectPromise(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolvePromise({});
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        rejectPromise(new Error("invalid_json"));
      }
    });
    req.on("error", () => rejectPromise(new Error("read_error")));
  });

const serveStatic = (res, urlPath) => {
  const relative = urlPath === "/" ? "index.html"
    : urlPath === "/unified/" ? "unified/index.html"
    : urlPath.replace(/^\/+/, "");
  const filePath = resolve(PUBLIC_DIR, normalize(relative));
  if (!filePath.startsWith(PUBLIC_DIR) || !existsSync(filePath)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  res.writeHead(200, {
    "Content-Type": MIME[extname(filePath)] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  res.end(readFileSync(filePath));
};

// Enkel motor för att kunna simulera Nordic-avbrott i test utan att röra
// riktiga endpointen: sätts via POST /api/dev/simulate-down (endast i minnet).
let simulateDown = false;

const nordicBrief = async () => {
  if (simulateDown) {
    return fetchNordicBrief({
      cachePath: CACHE_PATH,
      fetchImpl: async () => {
        throw new Error("simulated");
      },
    });
  }
  return fetchNordicBrief({ cachePath: CACHE_PATH });
};

const handleApi = async (req, res, url) => {
  const path = url.pathname;

  if (path === "/api/health" && req.method === "GET") {
    return json(res, { ok: true, now: new Date().toISOString(), date: stockholmDate() });
  }

  if (path === "/api/unified/business" && req.method === "GET") {
    return json(res, await readUnifiedBusiness());
  }
  if (path === "/api/unified/assistant" && req.method === "POST") {
    if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
      return json(res, { error: "unsupported_content_type" }, 415);
    }
    const body = await readBody(req);
    return json(res, await readAssistant(body?.kind, body?.query));
  }
  const caseSync = path.match(/^\/api\/unified\/case-sync\/([a-f0-9]{64})(?:\/(approve|retry|reject))?$/);
  if (caseSync) {
    const [, id, action] = caseSync;
    const endpoint = "/case-sync/" + id;
    if (req.method === "GET" && !action) {
      const result = await inboxRequest(endpoint);
      return json(res, { status: result.status, entry: result.data, version: result.data?.reviewVersion || result.etag });
    }
    if (req.method !== "POST" || !action || req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
      return json(res, { status: "invalid" }, 400);
    }
    const body = await readBody(req);
    if (typeof body?.version !== "string" || !body.version || body.version.length > 200) return json(res, { status: "invalid" }, 400);
    const result = await inboxRequest(endpoint + "/" + action, { reviewVersion: body.version });
    return json(res, { status: result.status === "ok" && !result.data?.ok ? "down" : result.status });
  }
  if (path === "/api/unified/inbox" && req.method === "GET") {
    const result = await inboxRequest("?status=open&limit=100");
    if (result.status !== "ok") return json(res, { status: result.status });
    const data = result.data;
    if (!Array.isArray(data?.items)) return json(res, { status: "down" });
    return json(res, { status: "ok", items: data.items.filter((item) => !store.taskById("inbox_" + item.id)).map(inboxRow),
      partial: data.partial === true || Boolean(data.sources?.ringList && data.sources.ringList !== "ok"),
      email: data.sources?.email === "not_configured" ? "not_configured" : null });
  }
  if (path === "/api/unified/inbox" && req.method === "POST") {
    if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
      return json(res, { error: "unsupported_content_type" }, 415);
    }
    const body = await readBody(req);
    const id = body?.id;
    const action = body?.action;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,60}$/.test(id) ||
        !["plan", "reject", "snooze"].includes(action)) {
      return json(res, { status: "invalid" }, 400);
    }
    const localId = "inbox_" + id;
    if (action === "plan" && store.taskById(localId)) return json(res, { status: "ok" });
    const current = await inboxRequest("/" + id);
    if (current.status !== "ok" || !current.etag) return json(res, { status: current.status === "ok" ? "down" : current.status });
    const prepared = action === "plan" ? newTask({
      title: typeof body.title === "string" ? body.title : current.data.title,
      estimatedMinutes: current.data.estimatedMinutes, status: "planerad", deadline: current.data.dueLocal,
      nextStep: current.data.serviceNumber || "",
    }) : null;
    if (prepared?.error) return json(res, { status: "invalid" }, 400);
    if (action !== "plan" || !["selected", "in_progress"].includes(current.data.status)) {
      const payload = action === "snooze" ? { until: body.until } : {};
      const result = await inboxRequest("/" + id + "/" + (action === "plan" ? "select" : action), payload, { etag: current.etag });
      if (result.status !== "ok" || result.data?.ok !== true) return json(res, {
        status: result.status === "ok" ? "down" : result.status,
      });
    }
    if (prepared && !store.taskById(localId)) {
      const task = { ...prepared.task, id: localId };
      try {
        store.addPlannedTask(task, generatePlan([...store.tasks, task]));
      } catch {
        return json(res, { status: "planning_failed" });
      }
    }
    return json(res, { status: "ok" });
  }
  if (path === "/api/unified/planning" && req.method === "GET") {
    return json(res, { ...readUnifiedPlanning(store.tasks), day: generatePlan(store.tasks), summary: summarizeDay(store.tasks) });
  }
  const ringContact = path.match(/^\/api\/unified\/ringlist\/(t_[a-f0-9]{20})$/);
  const reportCase = path.match(/^\/api\/unified\/workshop-report\/case\/([a-zA-Z0-9_:-]{4,120})$/);
  if (req.method === "GET") {
    if (path === "/api/unified/ringlist") return json(res, { ...await readRingList(), order: store.ringOrder });
    if (ringContact) return json(res, await readRingContact(ringContact[1]));
    if (reportCase) return json(res, await readReportCase(reportCase[1]));
  }
  if (req.method === "POST" && (
    ringContact || path === "/api/unified/ringlist/order" || path === "/api/unified/ringlist/refresh" ||
    path === "/api/unified/workshop-report/review" || path === "/api/unified/workshop-report/save"
  )) {
    if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
      return json(res, { error: "unsupported_content_type" }, 415);
    }
    const body = await readBody(req);
    if (path === "/api/unified/ringlist/order") {
      const ids = body?.ids;
      if (!Array.isArray(ids) || ids.length > 100 || ids.some((id) => typeof id !== "string" || !/^t_[a-f0-9]{20}$/.test(id))) {
        return json(res, { status: "invalid" }, 400);
      }
      try {
        store.setRingOrder([...new Set(ids)]);
        return json(res, { status: "ok" });
      } catch {
        return json(res, { status: "down" });
      }
    }
    if (ringContact) return json(res, await updateRingContact(ringContact[1], body));
    if (path.endsWith("/refresh")) return json(res, { ...await readRingList({ sync: true }), order: store.ringOrder });
    if (path.endsWith("/review")) return json(res, await reviewWorkshopReport(body?.report));
    return json(res, await saveReportCase(body));
  }

  if (path === "/api/meta" && req.method === "GET") {
    return json(res, { areas: AREAS, statuses: STATUSES, riskLevels: RISK_LEVELS });
  }

  if ((path === "/api/repair-intelligence/status" || path === "/api/knowledge/stats") &&
      req.method === "GET") {
    const status = knowledgeSource.status();
    return json(res, {
      ...status,
      feedback: feedbackStore
        ? feedbackStore.stats()
        : { count: 0, error: "FEEDBACK_PATH_CONFLICT" },
    });
  }

  if ((path === "/api/repair-intelligence/search" || path === "/api/knowledge/search") &&
      req.method === "GET") {
    const query = (url.searchParams.get("q") || "").trim();
    try {
      return json(res, {
        query,
        historicalNotice: "Historiskt verkstadsfall – verifiera med mätning innan åtgärd.",
        results: knowledgeSource.search(query, {
          limit: url.searchParams.get("limit") || 20,
        }),
      });
    } catch (error) {
      if (error instanceof RepairIntelligenceError) {
        return json(res, {
          error: error.code,
          message: error.publicMessage,
        }, error.status);
      }
      throw error;
    }
  }

  if (path === "/api/repair-intelligence/feedback" && req.method === "POST") {
    if (knowledgeSource.status().status !== "ready") {
      return json(res, {
        error: knowledgeSource.status().code,
        message: knowledgeSource.status().message,
      }, 503);
    }
    if (!feedbackStore) {
      return json(res, {
        error: "FEEDBACK_PATH_CONFLICT",
        message: "Feedbacksökvägen får inte vara samma fil som kanonfilen.",
      }, 500);
    }
    const body = await readBody(req);
    const result = feedbackStore.append(body, {
      hasKnowledgeUnit: (id) => knowledgeSource.hasUnit(id),
    });
    if (!result.record) return json(res, {
      error: result.error,
      message: result.message,
    }, 400);
    return json(res, { ok: true, ...result.record }, 201);
  }

  if (path === "/api/nordic-brief" && req.method === "GET") {
    return json(res, await nordicBrief());
  }

  if (path === "/api/dev/simulate-down" && req.method === "POST") {
    const body = await readBody(req);
    simulateDown = body.down === true;
    return json(res, { ok: true, simulateDown });
  }

  // Slå upp ärenden (read-only proxy mot Nordic-admin, endast träffar skickas).
  if (path === "/api/lookup" && req.method === "GET") {
    const result = await fetchAdminCases();
    if (result.status === "not_configured") return json(res, { status: "not_configured" });
    if (result.status === "down" && !result.cases) return json(res, { status: "down", code: result.code });
    const query = url.searchParams.get("q") || "";
    return json(res, {
      status: "ok",
      stale: result.status === "down",
      results: searchCases(result.cases, query),
    });
  }

  if (path === "/api/lookup/open" && req.method === "GET") {
    const result = await fetchAdminCases();
    if (result.status === "not_configured") return json(res, { status: "not_configured" });
    if (result.status === "down" && !result.cases) return json(res, { status: "down", code: result.code });
    return json(res, {
      status: "ok",
      stale: result.status === "down",
      results: openCasesPrioritized(result.cases),
    });
  }

  // Kundkontakt från ärendet: ring (click-to-call via växeln) eller SMS.
  // Kontaktåtgärderna är whitelistade i lib/admin-actions.mjs.
  const actionMatch = path.match(/^\/api\/lookup\/([^/]+)\/(call|sms)$/);
  if (actionMatch && req.method === "POST") {
    const body = await readBody(req);
    const result = await runAdminAction(actionMatch[2], decodeURIComponent(actionMatch[1]), body || {});
    if (result.status === "ok") return json(res, { status: "ok", ...result.result });
    if (result.status === "not_configured") return json(res, { status: "not_configured" });
    if (result.status === "rejected") return json(res, { error: result.error || "Åtgärden avvisades." }, 400);
    return json(res, { error: `Kan inte nå ärendedatabasen just nu (${result.code}).` }, 502);
  }

  // Batteriprisreferens (internt material, läses utanför repot via env).
  if (path === "/api/batteriref" && req.method === "GET") {
    const loaded = loadBatteriref(process.env.NEMOB_BATTERIREF_PATH);
    if (loaded.status !== "ok") return json(res, { status: loaded.status });
    return json(res, {
      status: "ok",
      banner: batterirefBanner(loaded.data),
      version: loaded.data.version,
      results: searchRows(loaded.data, url.searchParams.get("q") || ""),
    });
  }

  if (path === "/api/batteriref/beslutsstod" && req.method === "GET") {
    const loaded = loadBatteriref(process.env.NEMOB_BATTERIREF_PATH);
    if (loaded.status !== "ok") return json(res, { status: loaded.status });
    return json(res, { status: "ok", banner: batterirefBanner(loaded.data), ...beslutsstod(loaded.data) });
  }

  if (path === "/api/tasks" && req.method === "GET") {
    return json(res, { tasks: store.tasks });
  }

  if (path === "/api/tasks" && req.method === "POST") {
    const body = await readBody(req);
    const { task, error } = newTask(body);
    if (error) return json(res, { error }, 400);
    store.addTask(task);
    return json(res, { task }, 201);
  }

  const taskMatch = path.match(/^\/api\/tasks\/([A-Za-z0-9_]+)$/);
  // Rådgivning: ska uppgiften bokas om, och hur? Ändrar ingenting — bara förslag.
  const adviceMatch = path.match(/^\/api\/tasks\/([^/]+)\/advice$/);
  if (adviceMatch && req.method === "POST") {
    const task = store.taskById(adviceMatch[1]);
    if (!task) return json(res, { error: "Uppgiften finns inte." }, 404);
    return json(res, await adviseTask(task, store.tasks));
  }

  if (taskMatch && req.method === "PATCH") {
    const existing = store.taskById(taskMatch[1]);
    if (!existing) return json(res, { error: "Uppgiften finns inte." }, 404);
    const body = await readBody(req);
    const { patch, error } = taskPatch(existing, body);
    if (error) return json(res, { error }, 400);
    const task = store.updateTask(existing.id, patch);
    return json(res, { task });
  }

  if (path === "/api/plan" && req.method === "GET") {
    const date = url.searchParams.get("date") || stockholmDate();
    const day = store.day(date);
    return json(res, {
      date,
      plan: day.plan,
      checkins: day.checkins,
      summary: summarizeDay(store.tasks),
    });
  }

  if (path === "/api/plan/generate" && req.method === "POST") {
    const plan = generatePlan(store.tasks);
    store.setPlan(plan.date, plan);
    return json(res, { plan });
  }

  if (path === "/api/checkins" && req.method === "POST") {
    const body = await readBody(req);
    const type = ["morning", "midday", "evening"].includes(body.type) ? body.type : null;
    if (!type) return json(res, { error: "Ogiltig checkin-typ." }, 400);
    const date = body.date || stockholmDate();
    const answers = body.answers && typeof body.answers === "object" ? body.answers : {};
    const saved = store.setCheckin(date, type, answers, new Date().toISOString());
    return json(res, { checkin: saved });
  }

  return json(res, { error: "Not found" }, 404);
};

// Enkel broms mot PIN-gissning: max 20 misslyckade försök per timme.
const failedPinAttempts = [];
const pinAttemptsExceeded = () => {
  const cutoff = Date.now() - 60 * 60 * 1000;
  while (failedPinAttempts.length && failedPinAttempts[0] < cutoff) failedPinAttempts.shift();
  return failedPinAttempts.length >= 20;
};

const readFormOrJson = async (req) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) return {};
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if ((req.headers["content-type"] || "").includes("json")) {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  return Object.fromEntries(new URLSearchParams(raw));
};

const handleLogin = async (req, res) => {
  if (pinAttemptsExceeded()) {
    res.writeHead(429, { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "3600" });
    res.end("För många försök. Vänta en timme.");
    return;
  }
  const body = await readFormOrJson(req);
  const next = body.next === "/unified/" ? "/unified/" : "/";
  if (pinMatches(body.pin, AUTH.pin)) {
    res.writeHead(303, { "Set-Cookie": sessionCookie(sessions.create()), Location: next });
    res.end();
    return;
  }
  failedPinAttempts.push(Date.now());
  res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
  res.end(loginHtml(true, next));
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  try {
    if (AUTH.required) {
      if (url.pathname === "/api/login" && req.method === "POST") {
        await handleLogin(req, res);
        return;
      }
      if (!sessions.isValid(requestSessionToken(req))) {
        if (url.pathname.startsWith("/api/")) {
          json(res, { error: "unauthorized" }, 401);
          return;
        }
        res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
        res.end(loginHtml(false, url.pathname === "/unified/" ? "/unified/" : "/"));
        return;
      }
    }
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method not allowed");
      return;
    }
    serveStatic(res, url.pathname);
  } catch (error) {
    // Aldrig råa felmeddelanden ut (kan i teorin innehålla känsliga strängar).
    const code = error?.message === "payload_too_large" || error?.message === "invalid_json"
      ? error.message
      : "server_error";
    json(res, { error: code }, code === "server_error" ? 500 : 400);
  }
});

server.listen(PORT, AUTH.host, () => {
  const configured = Boolean(String(process.env.NORDIC_BRIEF_URL || "").trim());
  const repairStatus = knowledgeSource.status();
  // OBS: endast om variablerna finns — aldrig deras värden.
  console.log(
    `NEMOB OS kör på http://${AUTH.host}:${server.address().port} ` +
    `(Nordic-källa: ${configured ? "konfigurerad" : "ej konfigurerad"}, ` +
    `åtkomstskydd: ${AUTH.required ? "PIN aktiv" : "endast lokalt"}, ` +
    `Repair Intelligence: ${repairStatus.status}` +
    `${repairStatus.unitCount ? `/${repairStatus.unitCount} enheter` : ""})`,
  );
});
