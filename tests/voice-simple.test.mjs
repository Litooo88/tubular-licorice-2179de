import assert from "node:assert/strict";
import test from "node:test";

import voiceSimple, { isOfficeHours } from "../netlify/functions/voice-simple.mjs";

// Rensas inför varje test — kritisk lista: Netlify-bygget kör testerna med
// PRODUKTIONS-env, så utan sanering skulle t.ex. saved-steget skicka riktiga
// SMS vid varje deploy och satta VOICE_*-värden ge flakiga assertions.
const ENV_KEYS = [
  "VOICE_WEBHOOK_SECRET",
  "VOICE_PRIMARY_NUMBER",
  "VOICE_SEBASTIAN_PHONE",
  "VOICE_FALLBACK_NUMBER",
  "VOICE_AGENT_SIP",
  "VOICE_TEST_NOW",
  "VOICE_CLOSED_MP3_URL",
  "VOICE_VOICEMAIL_MP3_URL",
  "VOICE_TIMEOUT_SECONDS",
  "VOICE_NOTIFY_TO",
  "VOICE_MISSED_SMS_TO",
  "SITE_URL",
  "ELKS_USERNAME",
  "ELKS_PASSWORD",
  "SMS_API_USERNAME",
  "SMS_API_PASSWORD",
  "SMS_FROM",
  "VOICEMAIL_AI_ENABLED",
  "VOICEMAIL_AI_TEST_CALLER",
  "VOICEMAIL_INTERNAL_SMS_ENABLED",
  "VOICEMAIL_TRANSCRIPT_RETENTION_DAYS",
  "OPENAI_API_KEY",
  "OPENAI_TRANSCRIPTION_MODEL",
];

// Måndag 2026-07-20 kl 10:00 svensk tid = öppet; lördag 23:00 = stängt.
const OPEN_NOW = "2026-07-20T10:00:00+02:00";
const CLOSED_NOW = "2026-07-18T23:00:00+02:00";

const withEnv = async (values, callback) => {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);

  try {
    await callback();
  } finally {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
};

const request = (query = "") =>
  new Request(`https://www.example.test/.netlify/functions/voice-simple${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "direction=incoming&callid=test-call&from=%2B46700000000&to=%2B46100000000",
  });

test("routes calls when the shared secret has not been configured yet", async () => {
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_TEST_NOW: OPEN_NOW }, async () => {
    const response = await voiceSimple(request());
    assert.equal(response.status, 200);
    const action = await response.json();
    assert.equal(action.connect, "+46700000001");
    // 10 s ringtid ar standard sedan 5/9: matningen 3-5 sep visade att varenda
    // missad uppringare la pa inom 15 s, alltsa innan telefonsvararen startade.
    assert.equal(action.timeout, 10);
    assert.match(action.next, /voice-simple\?step=fallback&caller=%2B46700000000$/);
  });
});

test("requires the configured shared secret", async () => {
  await withEnv(
    { VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_WEBHOOK_SECRET: "test-secret", VOICE_TEST_NOW: OPEN_NOW },
    async () => {
      const denied = await voiceSimple(request());
      assert.equal(denied.status, 401);

      const allowed = await voiceSimple(request("?secret=test-secret"));
      assert.equal(allowed.status, 200);
      const action = await allowed.json();
      assert.equal(action.connect, "+46700000001");
      assert.match(action.whenhangup, /voice-notify\?secret=test-secret$/);
      assert.match(action.next, /voice-simple\?step=fallback&secret=test-secret&caller=%2B46700000000$/);
    },
  );
});

test("uses the emergency forwarding number if Netlify has no number configured", async () => {
  await withEnv({ VOICE_TEST_NOW: OPEN_NOW }, async () => {
    const response = await voiceSimple(request());
    assert.equal(response.status, 200);
    const action = await response.json();
    assert.equal(action.connect, "+46700243319");
  });
});

test("plays the outside-hours prompt and then records a voicemail when closed", async () => {
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_TEST_NOW: CLOSED_NOW }, async () => {
    const response = await voiceSimple(request());
    assert.equal(response.status, 200);
    const action = await response.json();
    assert.equal(action.play, "https://www.nordicemobility.se/audio/outside-hours-prompt.mp3");
    assert.match(action.next, /voice-simple\?step=beep&caller=%2B46700000000$/);
  });
});

test("fallback step connects the fallback number when configured", async () => {
  await withEnv(
    { VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_FALLBACK_NUMBER: "+46700000002", VOICE_TEST_NOW: OPEN_NOW },
    async () => {
      const response = await voiceSimple(request("?step=fallback"));
      assert.equal(response.status, 200);
      const action = await response.json();
      assert.equal(action.connect, "+46700000002");
      assert.match(action.next, /voice-simple\?step=voicemail&caller=%2B46700000000$/);
    },
  );
});

test("fallback step goes straight to voicemail when no fallback number is configured", async () => {
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_TEST_NOW: OPEN_NOW }, async () => {
    const response = await voiceSimple(request("?step=fallback"));
    assert.equal(response.status, 200);
    const action = await response.json();
    assert.equal(action.play, "https://www.nordicemobility.se/audio/voicemail-prompt.mp3");
    assert.match(action.next, /voice-simple\?step=beep&caller=%2B46700000000$/);
  });
});

test("voicemail step plays the prompt and continues to the beep", async () => {
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_TEST_NOW: OPEN_NOW }, async () => {
    const response = await voiceSimple(request("?step=voicemail"));
    const action = await response.json();
    assert.equal(action.play, "https://www.nordicemobility.se/audio/voicemail-prompt.mp3");
    assert.match(action.next, /voice-simple\?step=beep&caller=%2B46700000000$/);
  });
});

// Talpromptarna lovar "lamna ett meddelande efter pipet". Utan detta steg kom
// inget pip alls och uppringaren mottogs av tystnad.
test("beep step plays 46elks built-in beep before recording", async () => {
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_TEST_NOW: OPEN_NOW }, async () => {
    const response = await voiceSimple(request("?step=beep"));
    const action = await response.json();
    assert.equal(action.play, "sound/beep");
    assert.match(action.next, /voice-simple\?step=record&caller=%2B46700000000$/);
  });
});

test("record step starts a recording that reports back to the saved step", async () => {
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_TEST_NOW: OPEN_NOW }, async () => {
    const response = await voiceSimple(request("?step=record"));
    const action = await response.json();
    assert.match(action.record, /voice-simple\?step=saved&caller=%2B46700000000$/);
    assert.equal(action.timelimit, 90);
  });
});

test("saved step acknowledges without exposing errors even when SMS is unconfigured", async () => {
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_TEST_NOW: OPEN_NOW }, async () => {
    const response = await voiceSimple(request("?step=saved"));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {});
  });
});

test("isOfficeHours: helgdagar och helger är stängda, vardagar 9-18 öppna", () => {
  assert.equal(isOfficeHours(new Date("2026-07-20T10:00:00+02:00")), true); // måndag förmiddag
  assert.equal(isOfficeHours(new Date("2026-07-20T08:59:00+02:00")), false); // före öppning
  assert.equal(isOfficeHours(new Date("2026-07-20T18:00:00+02:00")), false); // efter stängning
  assert.equal(isOfficeHours(new Date("2026-07-18T12:00:00+02:00")), false); // lördag
  assert.equal(isOfficeHours(new Date("2026-12-24T12:00:00+01:00")), false); // julafton
});

test("VOICE_TIMEOUT_SECONDS overrides the default and stays inside 46elks 10-60 s", async () => {
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_TEST_NOW: OPEN_NOW, VOICE_TIMEOUT_SECONDS: "20" }, async () => {
    const action = await (await voiceSimple(request())).json();
    assert.equal(action.timeout, 20);
  });
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_TEST_NOW: OPEN_NOW, VOICE_TIMEOUT_SECONDS: "3" }, async () => {
    const action = await (await voiceSimple(request())).json();
    assert.equal(action.timeout, 10, "under golvet ska klampas till 10");
  });
});

// Röstassistenten (docs/VOICE_AGENT.md): med VOICE_AGENT_SIP satt kopplas
// samtalet till assistenten när ingen människa svarat; svarar inte den
// heller går det vidare till den vanliga telefonsvararen. Utan variabeln
// ska kedjan vara exakt som förut (testerna ovan).
test("voicemail step connects the voice agent when VOICE_AGENT_SIP is configured", async () => {
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_AGENT_SIP: "sip:agent@example.test", VOICE_TEST_NOW: OPEN_NOW }, async () => {
    const response = await voiceSimple(request("?step=voicemail"));
    const action = await response.json();
    assert.equal(action.connect, "sip:agent@example.test");
    assert.equal(action.timeout, 20);
    assert.match(action.next, /voice-simple\?step=voicemail-play&caller=%2B46700000000$/);
  });
});

test("fallback without fallback number goes to the voice agent when configured, and voicemail-play is the old voicemail", async () => {
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_AGENT_SIP: "sip:agent@example.test", VOICE_TEST_NOW: OPEN_NOW }, async () => {
    const fallback = await (await voiceSimple(request("?step=fallback"))).json();
    assert.equal(fallback.connect, "sip:agent@example.test");
    const play = await (await voiceSimple(request("?step=voicemail-play"))).json();
    assert.equal(play.play, "https://www.nordicemobility.se/audio/voicemail-prompt.mp3");
    assert.match(play.next, /voice-simple\?step=beep&caller=%2B46700000000$/);
  });
});

test("outside office hours the voice agent answers first; closed-play is the old closed prompt", async () => {
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_AGENT_SIP: "sip:agent@example.test", VOICE_TEST_NOW: CLOSED_NOW }, async () => {
    const first = await (await voiceSimple(request(""))).json();
    assert.equal(first.connect, "sip:agent@example.test");
    assert.match(first.next, /voice-simple\?step=closed-play&caller=%2B46700000000$/);
    const closed = await (await voiceSimple(request("?step=closed-play"))).json();
    assert.equal(closed.play, "https://www.nordicemobility.se/audio/outside-hours-prompt.mp3");
    assert.match(closed.next, /voice-simple\?step=beep&caller=%2B46700000000$/);
  });
});

test("testsamtal: Sebastians eget nummer kopplas direkt till röstassistenten under telefontid", async () => {
  const own = (from) => new Request("https://www.example.test/.netlify/functions/voice-simple", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `direction=incoming&callid=test-call&from=${encodeURIComponent(from)}&to=%2B46100000000`,
  });
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_AGENT_SIP: "sip:agent@example.test", VOICE_TEST_NOW: OPEN_NOW }, async () => {
    for (const from of ["+46700000001", "0700000001"]) {
      const action = await (await voiceSimple(own(from))).json();
      assert.equal(action.connect, "sip:agent@example.test", from);
      assert.match(action.next, /step=voicemail-play/);
    }
    // Andra uppringare ringer Sebastian först, som förut.
    assert.equal((await (await voiceSimple(request())).json()).connect, "+46700000001");
  });
  // Utan assistent konfigurerad ändras ingenting.
  await withEnv({ VOICE_PRIMARY_NUMBER: "+46700000001", VOICE_TEST_NOW: OPEN_NOW }, async () => {
    assert.equal((await (await voiceSimple(own("+46700000001"))).json()).connect, "+46700000001");
  });
});
