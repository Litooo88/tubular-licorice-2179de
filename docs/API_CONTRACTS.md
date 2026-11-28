# API Contracts

## Kontraktsregler

- Detta dokument skiljer mellan **nuvarande** och **framtida** kontrakt.
- Kunddata och admin-actions ska hanteras server-side.
- Admin- och AI-endpoints ska vara auth-skyddade.
- Sidoeffekter ska stödja idempotency key och helst `dryRun`.
- Fel ska returnera JSON: `{ "error": "..." }` med korrekt HTTP-status.
- Inga secrets eller interna providerfel får exponeras till publik klient.

## Nuvarande API-inventering

Publika intake/webhook-endpoints:

- `POST /api/bookings`
- `POST /api/workshop-chat`
- `/api/voice-start` för 46elks-flow
- `POST /.netlify/functions/create-checkout`
- `POST /.netlify/functions/stripe-webhook`

Adminskyddade endpoints med `x-admin-token`:

- `GET|POST|PATCH|DELETE /api/cases` och `/api/cases/:id`
- `GET|POST|DELETE /api/cases/:id/media`
- `POST /api/cases/:id/analyze`
- `GET|PUT|POST /api/price-catalog`
- `GET|POST /api/call-dashboard`
- `POST /api/calendar-self-test`

Övrigt:

- `GET /api/case-media/:caseId/:mediaId` kräver `x-admin-token`; ärendebilder
  är interna och får inte serveras publikt.
- `GET /api/booking-env-status` kräver `x-admin-token` och får inte exponera
  integrationsdiagnostik eller publicConfig utan admin-auth.
- `netlify/functions/cases.mjs` använder avsiktligt disabled rescue-routes.
- Cloudflare Worker-routes dokumenteras i `nemob-callflow/README.md`.

Lokala NEMOB OS-endpoints (endast på den lokala Node-servern):

- `GET /api/repair-intelligence/status` visar kanonversion, SHA-256, antal
  enheter och antal lokala feedbackposter. Den visar aldrig kanonsökvägen.
- `GET /api/repair-intelligence/search?q=...&limit=20` söker en konfigurerad
  lokal kanonkälla. Svaret innehåller endast sanerade tekniska fält och
  evidensreferenser, aldrig evidensutdrag eller priser.
- `POST /api/repair-intelligence/feedback` skriver enbart till en separat
  lokal, gitignorerad JSONL-logg. Tillåtna fält är `query`,
  `selectedKnowledgeUnits`, `assessment`, `technicalComment` och
  `proposedKnowledge`.

Repair Intelligence-routes ligger bakom samma lokala/PIN-baserade NEMOB
OS-skydd som övriga lokala routes. De anropar inte Nordic-admin, ändrar inga
kundärenden och kan inte skriva till kanonfilen. Sökning returnerar ett
explicit fel vid saknad fil, ogiltig JSON eller SHA-256-avvikelse.

## Framtida: POST /api/bookings

Status: **finns idag**, men ska senare anpassas till gemensam datamodell.

Syfte: skapa bokning och kundärende.

Minsta request:

```json
{
  "name": "Kundnamn",
  "phone": "+467...",
  "email": "kund@example.se",
  "service": "Punktering / däck",
  "preferredDate": "2026-06-16T10:00:00+02:00",
  "brand": "Xiaomi",
  "scooter": "Pro 2",
  "message": "Bakdäcket är platt",
  "ownershipConfirm": "yes",
  "termsConfirm": "yes"
}
```

`brand` (fabrikat) och `scooter` (exakt modellbeteckning) är obligatoriska
för service- och inlämningsbokningar. Ett generiskt värde eller bara ett
varumärke som modell avvisas. Produktbeställningar (`Beställning av ...`) och
upphämtning av ett redan färdigt fordon (`logistics: pickup-ready`) är undantagna.
I det skapade ärendet lagras värdena bakåtkompatibelt som
`vehicle.brand` respektive `vehicle.model`.

Response `201`: `{ "ok": true, "id": "...", "case": { ... } }`.

## Framtida: POST /api/ai/sms-draft

Auth: admin/operator. Ingen direkt SMS-sändning.

```json
{
  "caseId": "case_...",
  "intent": "status_update",
  "dryRun": true
}
```

Response innehåller `draft`, `riskLevel`, `requiresApproval`,
`approvalReasons` och `missingData`.

## Framtida: POST /api/ai/daily-brief

Auth: admin/operator.

Request kan innehålla datum, operatör och filter. Response ska prioritera
ärenden, risker, väntande godkännanden, reservdelar, klara jobb och
betalningsuppföljning. Endpointen får inte ändra data.

## Framtida: POST /api/ai/quote

Auth: admin/operator. Ska endast skapa prisförslag.

Request ska innehålla `caseId`, diagnos, föreslagna åtgärder och eventuella
reservdelar. Response ska innehålla prisintervall, källor från `price_rules`,
osäkerhet, risknivå och godkännandekrav. Får aldrig skicka förslaget direkt.

## Framtida: POST /api/elks/sms-inbound

Auth: verifierad 46elks-webhook via IP-allowlist/signatur.

Ska:

- normalisera avsändare
- matcha kund/ärende
- skapa `case_event`
- spara inbound SMS
- markera oläst svar
- aldrig automatiskt tolka `JA` som bindande godkännande utan dokumenterad
  regel och audit trail

## Framtida: POST /api/elks/call-event

Auth: verifierad 46elks-webhook.

Ska normalisera start, route, svarat, missat, voicemail och hangup till
`call_logs` och `case_events`. Event ska vara idempotenta på provider-event-ID.

## Framtida: POST /api/elks/delivery-report

Auth: verifierad 46elks-webhook.

Ska uppdatera leveransstatus för ett tidigare SMS utan att ändra meddelandets
innehåll. Tillåtna statusar bör vara `queued`, `sent`, `delivered`, `failed`
och `unknown`.

## Nuvarande: POST /.netlify/functions/stripe-webhook

Auth: verifierad Stripe-signatur via `STRIPE_WEBHOOK_SECRET`.

Status: finns idag för produkt-checkout. Endpointen returnerar `503` om
`STRIPE_WEBHOOK_SECRET` saknas, `400` vid ogiltig signatur och skriver endast
betalningspost till `payments` efter verifierad `checkout.session.completed`.
Den tidigare dokumentationen om inga utskick var inaktuell: webhooken försöker skicka orderbekräftelse via Resend och verkstadsavisering. Se nedan.

## Rekommenderad auth-migrering

Nuvarande `x-admin-token` är en enkel MVP-lösning. Framtida API bör använda
server-side session/JWT med roller, RLS och audit-logg. Behåll kompatibilitet
under migreringen men skapa inte fler klientlagrade mastertokens.

## Nuvarande AI-kontrakt

Alla AI-endpoints kräver `x-admin-token` mot `ADMIN_TOKEN` och fungerar med
deterministisk fallback utan `OPENAI_API_KEY`. Ingen av dem skickar SMS.

`POST /api/ai/sms-draft` returnerar `smsDraft`, `riskLevel`,
`requiresApproval`, `suggestedNextStatus`, `suggestedPriceRange` och
`internalSummary`.

`GET|POST /api/ai/daily-brief` returnerar `summary`, `topPriorities`,
`cashToday`, `riskCases`, `missedCallsToFollowUp`, `partsToOrder`,
`readyForPayment`, `salesOpportunities` och `socialMediaSuggestion`.

`POST /api/ai/quote` använder `price_rules` och fallback-regler från
`netlify/functions/_shared/business-rules.js`. Den returnerar alltid
prisintervall/startpris, `finalPrice: null` och besked om att slutpris
bekräftas före arbete.


## Kundärenden och produktorder (2026-10-18)

- `POST /api/cases` med `action: create_internal`, `idempotencyKey` (16–120
  alfanumeriska tecken/bindestreck/underscore), `customerName` och valfria
  `customerEmail`, `customerPhone`, `vehicleModel`, `caseType` (`service` eller
  `product_order`), `totalCost`, `note`. Kräver admin-auth. Kräver ingen prisrad.
  `dryRun: true` validerar utan skrivningar. Ger `{ok, case, created, dryRun?}`.
  Manuell registrering sätter aldrig betalstatus till betald och skickar ingenting.
- `GET /api/product-orders?sessionId=cs_live_...` hämtar Checkout-sessionen
  server-side från sajtens Stripe-konto och visar preview, befintligt kort och
  bekräftelsestatus. Betald SEK-produktorder med produktmetadata krävs.
- `POST /api/product-orders` med `sessionId`, valfri `note`, `operatorName`
  skapar/återanvänder verifierat orderkort. `dryRun: true` är skrivfri.
  Återhämtning skickar ALDRIG mail/SMS. Resultat har `sentNow:false`.
  En beständig `recovered_without_send`-reservation hindrar även senare webhook-
  replay från att skicka en extra bekräftelse efter manuell kundkontakt.
  Upprepad återhämtning skriver inte över personalens ändringar; anteckningen
  sparas en gång som separat case-event. Ändrad anteckning efter första importen
  läggs via kundkortets vanliga anteckningsfunktion.
- Webhooken hanterar både `checkout.session.completed` och
  `checkout.session.async_payment_succeeded`, alltid med signaturverifiering och
  `payment_status=paid`. Samma session skapar exakt ett orderkort även vid
  samtidiga händelser. Den utför inga leverantörsköp och avslutar inte ärendet.
- Orderbekräftelser har en beständig create-if-absent-reservation i
  `stripe-order-notifications`. `processing` efter avbrott kräver manuell
  granskning; osäker leverans skickas inte om automatiskt. `sent` betyder att
  Resend accepterade meddelandet, inte att kunden läst eller mottagit det.
  Äldre `payments.notifications` läses som fallback. Saknad logg = okänd status.
- Alla ovanstående admin-svar är privata (`Cache-Control: no-store` för nya
  product-orders-routen). Kunduppgifter finns endast server-side.

## Kundkortssynk via AI Gateway

[Verktyg, scopes, fel och körordning](NEMOB_AI_GATEWAY.md#kundkortssynk). Adminskyddad granskning använder `GET /api/task-inbox/case-sync/:syncId` följt av `POST /api/task-inbox/case-sync/:syncId/approve|retry|reject` med det lästa svarets `reviewVersion` i JSON-kroppen. Klienter med direkt stöd för villkorshuvuden kan även skicka `If-Match`. Granskningsversionen tillhör köposten och hålls separat från kundkortets `baseVersion`. Endast GET för den enskilda kön läser förslagstexterna. Listningen från `GET /api/task-inbox` innehåller metadata och synktillstånd. Konflikt ger 409 och kan bara lösas genom granskning mot den nya kortversionen. Den publika statusportalen fortsätter läsa befintliga `customerUpdates`.
