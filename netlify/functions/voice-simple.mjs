// eLks voice routing:
//   1. Utanför öppettider → spela outside-hours-prompt.mp3 (gamla televäxelns
//      besked) och avsluta.
//   2. Öppettider → koppla Sebastian (VOICE_PRIMARY_NUMBER). Om obesvarat →
//      ?step=fallback → koppla VOICE_FALLBACK_NUMBER om satt (t.ex. Sara),
//      annars avslutas samtalet (voice-notify skickar missat-samtal-SMS via
//      whenhangup när VOICE_WEBHOOK_SECRET är konfigurerad).

import { tokenMatches } from "./_shared/admin-auth.mjs";
import { readEnv } from "./_shared/env.mjs";
import { isBlockedCaller } from "./_shared/call-blocklist.mjs";
import {
  processVoicemailAnalysis,
  voicemailAiEnabledForCaller,
  voicemailInternalSmsEnabled,
} from "./_shared/voicemail-analysis.mjs";
import { loggedSms } from "./_shared/comm-log.mjs";

const env = (name) => readEnv(name);

const clean = (value, max = 1000) => String(value || "").trim().slice(0, max);
const EMERGENCY_PRIMARY_NUMBER = "+46700243319";

// Telefontider: mån–fre 09–18 svensk tid, stängt helger och svenska helgdagar
// (samma schema som gamla televäxeln i nemob-callflow/src/officeHours.ts).
// Uppdatera helgdagslistan i december varje år.
const SWEDISH_PUBLIC_HOLIDAYS = new Set([
  // 2026
  "2026-01-01", "2026-01-06", "2026-04-03", "2026-04-05", "2026-04-06",
  "2026-05-01", "2026-05-14", "2026-05-24", "2026-06-06", "2026-06-19",
  "2026-06-20", "2026-10-31", "2026-12-24", "2026-12-25", "2026-12-26",
  "2026-12-31",
  // 2027
  "2027-01-01", "2027-01-06", "2027-03-26", "2027-03-28", "2027-03-29",
  "2027-05-01", "2027-05-06", "2027-05-16", "2027-06-06", "2027-06-25",
  "2027-06-26", "2027-11-06", "2027-12-24", "2027-12-25", "2027-12-26",
  "2027-12-31",
]);

export const isOfficeHours = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Stockholm",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type)?.value || "";
  const weekday = get("weekday").toLowerCase();
  if (weekday === "lör" || weekday === "sön") return false;
  if (SWEDISH_PUBLIC_HOLIDAYS.has(`${get("year")}-${get("month")}-${get("day")}`)) return false;
  const minutes = Number(get("hour")) * 60 + Number(get("minute"));
  return minutes >= 9 * 60 && minutes < 18 * 60;
};

const authorizeVoiceWebhook = (request) => {
  const secret = clean(env("VOICE_WEBHOOK_SECRET"), 240);
  // Keep the production call route available while the optional shared secret
  // is being rolled out in both Netlify and the 46elks number configuration.
  if (!secret) return { ok: true, configured: false };
  const url = new URL(request.url);
  const provided = clean(
    request.headers.get("x-nordic-webhook-secret") ||
      url.searchParams.get("secret") ||
      url.searchParams.get("token"),
    240,
  );
  return { ok: tokenMatches(secret, provided), configured: true, secret };
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });

const selfUrl = (origin, auth, step, caller) => {
  const url = new URL("/.netlify/functions/voice-simple", origin);
  if (step) url.searchParams.set("step", step);
  if (auth.configured) url.searchParams.set("secret", auth.secret);
  // Uppringarens nummer bärs med genom stegkedjan i URL:en — inspelnings-
  // callbacken (saved) kan inte litas på att ha rätt "from" (fältet kan
  // sakna/avse annat i recording-callbacks; rotorsak till att AI-grenen
  // aldrig togs under testfönstret 2026-08-28).
  if (caller) url.searchParams.set("caller", caller);
  return url.toString();
};

const callbackUrl = (origin, auth) => {
  const url = new URL("/.netlify/functions/voice-notify", origin);
  if (auth.configured) url.searchParams.set("secret", auth.secret);
  return url.toString();
};

const parseForm = async (request) => {
  try {
    const text = await request.text();
    return Object.fromEntries(new URLSearchParams(text));
  } catch {
    return {};
  }
};

// Varje utskick loggas med exakt text (_shared/comm-log.mjs).
const postSms = (args) => loggedSms("voice-simple", rawPostSms)(args);
const rawPostSms = async ({ to, message }) => {
  const username = env("ELKS_USERNAME") || env("SMS_API_USERNAME");
  const password = env("ELKS_PASSWORD") || env("SMS_API_PASSWORD");
  const from = (env("SMS_FROM") || "NordicEMob").slice(0, 11);
  if (!to || !username || !password) return { status: "not_configured" };
  try {
    const response = await fetch("https://api.46elks.com/a1/sms", {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ from, to, message, dontlog: "message" }),
      signal: AbortSignal.timeout(7000),
    });
    return { status: response.ok ? "sent" : "failed" };
  } catch {
    return { status: "failed" };
  }
};

const voicemailNotifyTo = () => clean(env("VOICE_NOTIFY_TO") || env("VOICE_MISSED_SMS_TO"), 40);

const legacyVoicemailMessage = (payload) => {
  const caller = clean(payload.from, 40) || "okänt nummer";
  const wav = clean(payload.wav, 400);
  const time = new Date().toLocaleTimeString("sv-SE", {
    timeZone: "Europe/Stockholm",
    hour: "2-digit",
    minute: "2-digit",
  });
  return `[Nordic] ${time} Röstmeddelande från ${caller}.\nLyssna: ${wav || "inspelning saknas"}\n(kräver 46elks-inloggning)`;
};

export default async (request, context) => {
  const auth = authorizeVoiceWebhook(request);
  if (!auth.ok) return json(auth.body || { error: "Unauthorized" }, auth.status || 401);

  const origin = new URL(request.url).origin;
  const requestUrl = new URL(request.url);
  const step = clean(requestUrl.searchParams.get("step"), 40);
  // Uppringaren: URL-param (medburen genom kedjan) vinner över payload.from,
  // som inte är pålitligt i recording-callbacks.
  const payload = await parseForm(request);
  const caller = clean(requestUrl.searchParams.get("caller"), 40) || clean(payload.from, 40);
  // Spärrade nummer avvisas direkt — inga steg, ingen röstbrevlåda, inga SMS.
  if (caller && (await isBlockedCaller(caller))) {
    console.log("voice_blocked_caller", { line: "workshop" });
    return json({ hangup: "reject" });
  }
  // 46elks tillåter 10-60 sekunder för connect-timeout. 10 s är golvet och
  // numera standard: mätningen 3-5 sep visade att ALLA missade uppringare
  // la på inom 15 s, dvs. innan telefonsvararen ens hann starta.
  const timeout = Math.min(Math.max(Number(env("VOICE_TIMEOUT_SECONDS")) || 10, 10), 60);
  const siteUrl = (env("SITE_URL") || "https://www.nordicemobility.se").replace(/\/$/, "");
  const closedPrompt = clean(env("VOICE_CLOSED_MP3_URL"), 400) || `${siteUrl}/audio/outside-hours-prompt.mp3`;
  const voicemailPrompt = clean(env("VOICE_VOICEMAIL_MP3_URL"), 400) || `${siteUrl}/audio/voicemail-prompt.mp3`;
  const testNow = clean(env("VOICE_TEST_NOW"), 60);
  const now = testNow ? new Date(testNow) : new Date();

  if (!auth.configured) {
    console.warn("voice_simple_secret_not_configured", { route: "public_fallback" });
  }

  // Röstassistenten (docs/VOICE_AGENT.md): när ingen människa svarar kopplas
  // samtalet till assistentens SIP-adress i stället för till telefonsvararen.
  // Env-gatat: utan VOICE_AGENT_SIP är kedjan exakt som förut. Svarar inte
  // assistenten (plattformen nere) faller samtalet vidare till den vanliga
  // telefonsvararen, så ingen kund möter tystnad.
  const agentSip = clean(env("VOICE_AGENT_SIP"), 120);
  const voicemailOrAgent = () => {
    if (!agentSip) return { play: voicemailPrompt, next: selfUrl(origin, auth, "beep", caller) };
    const action = { connect: agentSip, timeout: 20, next: selfUrl(origin, auth, "voicemail-play", caller) };
    if (auth.configured) action.whenhangup = callbackUrl(origin, auth);
    return action;
  };

  // Steg 2: Sebastian svarade inte → ring fallback-numret om ett är satt,
  // annars direkt till assistenten/telefonsvararen.
  if (step === "fallback") {
    const fallback = clean(env("VOICE_FALLBACK_NUMBER"), 40);
    if (!fallback) return json(voicemailOrAgent());
    const action = { connect: fallback, timeout, next: selfUrl(origin, auth, "voicemail", caller) };
    if (auth.configured) action.whenhangup = callbackUrl(origin, auth);
    return json(action);
  }

  // Steg 3: inte heller fallback-numret svarade → assistenten om den är
  // konfigurerad, annars telefonsvararens prompt.
  if (step === "voicemail") {
    return json(voicemailOrAgent());
  }

  // Steg 3a: assistenten svarade inte heller → telefonsvararens prompt.
  if (step === "voicemail-play") {
    return json({ play: voicemailPrompt, next: selfUrl(origin, auth, "beep", caller) });
  }

  // Steg 3b: pipet. Bada talpromptarna lovar "lamna ett meddelande efter
  // pipet", men 46elks record-action spelar inget pip sjalv — kunden fick
  // tystnad och visste inte nar den skulle borja prata. 46elks inbyggda
  // "sound/beep" kostar inget extra steg i talet.
  if (step === "beep") {
    return json({ play: "sound/beep", next: selfUrl(origin, auth, "record", caller) });
  }

  // Steg 4: spela in meddelandet (max 90 s, samma gräns som gamla växeln).
  if (step === "record") {
    return json({ record: selfUrl(origin, auth, "saved", caller), timelimit: 90, silencedetection: "no" });
  }

  // Steg 5: inspelningen klar. AI är opt-in och kan begränsas till ett
  // testnummer. 46elks får svar direkt medan Netlify slutför analysen.
  if (step === "saved") {
    const savedPayload = { ...payload, from: caller || payload.from };
    // Tillfällig felsökningsrad (testfönstret 2026-08-28): visar varför
    // AI-grenen tas eller inte, utan att logga nummer eller hemligheter.
    console.log("voicemail_saved_debug", {
      line: "workshop",
      authConfigured: auth.configured,
      aiEnabledForCaller: voicemailAiEnabledForCaller(savedPayload.from),
      callerFromUrl: Boolean(requestUrl.searchParams.get("caller")),
      fromSuffix: clean(savedPayload.from, 40).slice(-4),
      hasWav: Boolean(payload.wav),
      hasCallId: Boolean(payload.callid || payload.id),
      fields: Object.keys(payload).join(","),
    });
    if (!auth.configured || !voicemailAiEnabledForCaller(savedPayload.from)) {
      await postSms({ to: voicemailNotifyTo(), message: legacyVoicemailMessage(savedPayload) });
      return json({});
    }
    const job = processVoicemailAnalysis({
      payload: savedPayload,
      source: "workshop-line",
      lineLabel: "Nordic verkstad",
      notify: voicemailInternalSmsEnabled()
        ? (message) => postSms({ to: voicemailNotifyTo(), message })
        : null,
    }).then(async (result) => {
      if (["invalid_callback", "not_configured", "failed"].includes(result.status)) {
        await postSms({ to: voicemailNotifyTo(), message: legacyVoicemailMessage(savedPayload) });
      }
    }).catch(async (error) => {
      console.error("voicemail_analysis_failed", { source: "workshop-line", message: clean(error?.message, 180) });
      await postSms({ to: voicemailNotifyTo(), message: legacyVoicemailMessage(savedPayload) });
    });
    if (context?.waitUntil) context.waitUntil(job);
    else await job;
    return json({});
  }

  // Utanför telefontid → assistenten om den är konfigurerad (den jobbar
  // dygnet runt), annars gamla televäxelns besked och sedan telefonsvararen.
  // Svarar inte assistenten faller samtalet till stängt-beskedet (closed-play).
  if (step === "closed-play") {
    return json({ play: closedPrompt, next: selfUrl(origin, auth, "beep", caller) });
  }
  if (!isOfficeHours(now)) {
    if (!agentSip) return json({ play: closedPrompt, next: selfUrl(origin, auth, "beep", caller) });
    const action = { connect: agentSip, timeout: 20, next: selfUrl(origin, auth, "closed-play", caller) };
    if (auth.configured) action.whenhangup = callbackUrl(origin, auth);
    return json(action);
  }

  const sebastian = clean(
    env("VOICE_PRIMARY_NUMBER") || env("VOICE_SEBASTIAN_PHONE") || EMERGENCY_PRIMARY_NUMBER,
    40,
  );
  if (!sebastian) {
    return json({ hangup: "reject", reason: "voice_primary_not_configured" });
  }

  // Testsamtal från Sebastian själv (2026-11-30): ringer han 010-numret från
  // den mobil vi annars skulle koppla till är den upptagen och samtalet dör i
  // operatörens mobilsvar. Koppla då direkt till röstassistenten, så att han
  // kan provringa Nova när som helst på dygnet. Övriga uppringare påverkas inte.
  const digits = (value) => String(value || "").replace(/\D/g, "").replace(/^00/, "").replace(/^0/, "46");
  if (agentSip && caller && digits(caller) === digits(sebastian)) {
    console.log("voice_simple_owner_test_call", { route: "agent_direct" });
    return json(voicemailOrAgent());
  }

  const action = {
    connect: sebastian,
    timeout,
    next: selfUrl(origin, auth, "fallback", caller),
  };
  if (auth.configured) action.whenhangup = callbackUrl(origin, auth);

  return json(action);
};
