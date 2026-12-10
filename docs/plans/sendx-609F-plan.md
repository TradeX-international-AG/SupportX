# #609F SendX: DHL-Labels per plentymarkets-API (Plan, 04.12.2026)

Status: UX-Bild von Lars freigegeben (07.12.), **S1–S3 gebaut (0.36.0, Branch `claude/609F-sendx`)**,
nur gegen Testdoubles getestet. Erster echter register_shipment und erste echte Mail erst auf
Lars' ausdrückliches Wort. Board: `docs/TICKETS.md`.

## Ziel

Neuer Reiter **„SendX“** in SupportX. Für einen plenty-Auftrag (Mandant Kontra, p26911)
wird ein DHL-Label komplett per plentymarkets-REST-API erstellt und per Mail an
Sperrgutlogistik geschickt. Später dieselbe Funktion als MCP-Werkzeug, darum liegt die
Fachlogik in `packages/services` (geteilt von API, Worker und künftigem MCP).

Ablauf (Vorarbeit #562O, dort halb per Browser):

1. Anmelden (`POST /rest/login`).
2. Auftrag per Amazon-Bestellnummer suchen (externe Auftragsnummer).
3. Versandprofil auf „versichertes Paket“ setzen, Paket anlegen.
4. Versand bei DHL anmelden (register_shipment).
5. Sendungsnummer und Label-PDF holen, Auftragsstatus auf 5.3.
6. Mail per Resend von `lars@tradexag.ch` an `versand@sperrgutlogistics.de` und
   `lager@sperrgutlogistics.de`, Betreff
   `Versandauftrag Dachbox – DHL-Label <Sendungsnr> (Amazon <Nr>)`, PDF im Anhang.

## Was es schon gibt (nutzen, nicht doppelt bauen)

| Baustein | Wo | Nutzen für SendX |
| --- | --- | --- |
| plenty-Anbindung (nur lesend): Login + Token-Cache, Auftrag per `externalOrderId` (geprüft auf Eigenschaft Typ 7), Auftrag per ID, Pakete, Adressen (`returnAddress`), Bestand | `packages/connectors/plentymarkets/adapter.ts` (`PlentyOrderProvider`) | Schritte 1 und 2 fertig. Schreibende Methoden hier ergänzen (gleicher Token, gleicher 401-Neuversuch nur für Login) |
| DHL-Retourenlabel: Mensch klickt, Adresse bestätigen, zweites Label nur mit `again`, 30-s-Sperre, Timeout/5xx = „vielleicht erstellt, prüfen“ statt Wiederholung, Audit-Events, PDF am Fall | `packages/services/dhl-returns.ts`, `packages/connectors/dhl/returns.ts`, Migration `033_dhl_returns.sql`, UI `apps/web/src/DhlReturns.tsx` | **Vorlage** für Reservierung, Doppel-Schutz, unsichere Ergebnisse, Settings-Karte, Tests |
| Auftrag stornieren (schreibend in weclapp, nur Mensch, Pending-Reservierung mit Ablauf) | `packages/services/order-cancel.ts`, Migration `038_erp_order_cancellations.sql` | Vorlage für schreibende ERP-Aktion mit `humanOnly` |
| Mail weiterleiten an freie Empfänger (uncertain → nie automatisch neu senden) | `packages/services/forwards.ts` | Vorlage für „Mail an Dritte“ mit Bestätigung |
| Verschlüsselte Zugangsdaten je Verbindung (`ctx.secrets.store(tx, ws, purpose, secret)`), maskierte Anzeige, „Ändern“-Muster | `packages/services/connections.ts`, `packages/storage/secrets.ts` | Neuer Zweck `resend` (API-Key) |
| Menü/Reiter | `apps/web/src/App.tsx` (`view`-State, `<nav>`) | Reiter „SendX“ zwischen Erstattungen und Auswertung |
| Audit | `packages/services/audit.ts` | Events `sendx.*` |
| Testdoubles | `packages/testing/` (`fake-dhl.ts` u. a.; plenty-Testdouble per `grep -rn plenty packages/testing tests` finden) | plenty-Schreibrouten im Testdouble ergänzen |

Kein MCP-Server vorhanden (`apps/mcp` existiert nicht). SupportX verschickt Mails heute
nur über ein verbundenes Microsoft-Postfach (Graph), **Resend gibt es noch nicht**.
Resend-Domain `tradexag.ch` ist laut Resend verifiziert und sendefähig (geprüft 04.12.).

## plentymarkets-REST: offizielle Routen

Quelle: offizielle OpenAPI-Datei
`https://developers.plentymarkets.com/rest-api/openApiV2WithExamples.min.json` (gelesen 04.12.2026).

| Schritt | Route | Notiz |
| --- | --- | --- |
| Login | `POST /rest/login` | vorhanden |
| Auftrag suchen | `GET /rest/orders?externalOrderId=…` | vorhanden |
| Versandprofile listen | `GET /rest/orders/shipping/presets` | lesend; ID von „versichertes Paket“ ermitteln |
| Versanddienstleister | `GET /rest/orders/shipping/active_shipping_service_providers` | lesend; exakten Code für DHL ermitteln (vermutlich `DHLShipping`, **unbestätigt**) |
| Versandprofil setzen | `PUT /rest/orders/{orderId}` | Profil steckt als Auftragseigenschaft; Eigenschaftstyp (vermutlich Typ 2 = Versandprofil) **auf Live-Daten lesend bestätigen**, bevor geschrieben wird |
| Paket anlegen | `POST /rest/orders/{orderId}/shipping/packages` | Body `{ packageId, weight, … }`; Antwort `OrderShippingPackage` (`packageNumber`, `labelPath`) |
| Versand anmelden | `POST /rest/orders/{orderId}/shipping/register_shipment?shippingProviderCode=…` | **ein Auftrag je Aufruf**, Antwort `SimpleRestResponse` |
| Status prüfen | `GET /rest/orders/{orderId}/shipping/shipping_information` | `shippingStatus`, `shippingServiceProvider`, `registrationAt` → Abgleich bei unsicherem Ergebnis |
| Label + Sendungsnummer | `GET /rest/orders/{orderId}/shipping/packages?with=labelBase64` | `packageNumber` + Base64-PDF |
| Status 5.3 | `PUT /rest/orders/{orderId}` mit `statusId` | getrennter Aufruf; register_shipment setzt keinen Status |
| Notfall | `DELETE /rest/orders/{orderId}/shipping/cancel_shipment` | nur dokumentieren, **nicht** automatisch aufrufen |

**Wichtig:** Die in #562O aus dem UI-Code abgeleitete Route
`POST /rest/shipping_center/register_shipment` steht **nicht** in der öffentlichen
Doku (dort nur `DELETE /rest/shipping_center/reset_shipments`). Nicht verwenden.

## Nötige Rechte des plenty-REST-Benutzers (Kontra)

Aufträge anzeigen + bearbeiten (Versandprofil, Status) · Aufträge › Versand: Pakete
anlegen/anzeigen, Versand anmelden, Versandinformationen anzeigen · Aufträge › Dokumente
anzeigen/herunterladen · Einrichtung › Versand: Versandprofile und Versanddienstleister
anzeigen. Freigabe: Einrichtung » Konto » Benutzer » REST-Benutzer (Typ „Variabler
Benutzer“) » Rechte » REST-API. Die exakten Rechte-Namen stehen nicht in der OpenAPI-Datei.
Lesende Rechte dürfen geprüft werden; schreibende erst beim ersten echten Auftrag.

## Entwurf

### Daten (Migration `040_sendx_shipments.sql`)

Tabelle `sendx_shipments` (workspace-scoped, zusammengesetzte Workspace-FKs wie die übrigen):
`id, workspace_id, connection_id, external_order_id (Amazon), plenty_order_id,
state, shipping_profile_id, provider_code, package_number, label_pdf (bytea oder
Datei-Referenz wie bei Retourenlabels), mail_state, mail_message_id, error_detail,
created_by, created_at, updated_at`.

`state`: `reserved → profile_set → package_created → registered → label_fetched → done`
plus `uncertain` und `failed`. `mail_state`: `none → draft → sending → sent | uncertain | failed`.

Eindeutigkeit: höchstens **ein** offener/erfolgreicher Eintrag je `(workspace_id,
plenty_order_id)`; ein zweites Label nur mit ausdrücklichem `again` (wie Retourenlabel).

### Service `packages/services/sendx.ts`

- `findOrder(ctx, actor, amazonOrderId)`: liest Auftrag, Adresse, Positionen, Gewicht,
  aktuelles Versandprofil, vorhandene Pakete/Sendungsinfo (nur lesend).
- `createLabel(ctx, actor, plentyOrderId, { again? })`: nur Mensch (`owner|agent`), atomare
  Reservierung (INSERT … ON CONFLICT), dann Schritte nacheinander, jeder Fortschritt
  gespeichert. Vor `register_shipment` immer `shipping_information` lesen: schon
  registriert → nicht erneut anmelden, nur Label holen. Timeout/5xx nach einem
  schreibenden Aufruf → `uncertain`, Abgleich über `shipping_information`/`packages`,
  **nie blind wiederholen**.
- `previewMail(...)` / `sendMail(ctx, actor, shipmentId, { subject?, text? })`: Empfänger
  fest aus der Konfiguration (nicht frei, nicht von KI), Anhang = gespeichertes Label,
  Versand per Resend mit Idempotency-Key = `sendx-<shipmentId>`, Reservierung wie bei
  Forwards; Timeout → `uncertain`, Abgleich über Resend-Log statt Neuversand.
- Audit: `sendx.label.created|failed|uncertain`, `sendx.mail.sent|failed|uncertain`.

### Connectors

- `packages/connectors/plentymarkets/adapter.ts`: schreibende Methoden ergänzen
  (`#put`, `#post` mit gleichem Token-Handling; **kein** automatischer Neuversuch bei
  Schreibaufrufen außer nach 401 vor dem Senden). Erlaubte Hosts wie bisher
  (`validatePlentyBaseUrl`).
- `packages/connectors/resend/mail.ts` (neu): `POST https://api.resend.com/emails` mit
  `Authorization: Bearer`, `Idempotency-Key`, Anhang Base64. Nur Host `api.resend.com`
  außerhalb des Testmodus.

### Einstellungen

Karte „SendX“ unter Einstellungen › Anbindungen: Resend-API-Key (Zweck `resend`,
verschlüsselt, maskiert, „Ändern“), Absender, Empfängerliste (Standard die zwei
Sperrgut-Adressen), Betreffvorlage, Versandprofil-ID und DHL-Code (aus den lesenden
Abfragen auswählbar), Status nach Erfolg (Standard 5.3). Prüfknopf: nur lesende Aufrufe
(presets, active providers) + Resend `GET /domains`. Zugangsdaten trägt Lars selbst ein
(„Zugang eingerichtet“), nie im Code, Chat oder Gedächtnis.

### UI

Reiter „SendX“ wie im Bild: (1) Auftrag suchen, (2) Label erstellen mit Vorschau und
„Label als PDF“, (3) Mailvorschau mit „An Sperrgut senden“ und „Text ändern“, rechts
„Letzte Sendungen“ und „Voraussetzungen“. Alle Zustände: leer, laden, nicht gefunden,
mehrere Treffer, schon registriert, unsicher, Fehler mit nächstem Schritt, Recht fehlt
(403 von plenty klar benennen).

### MCP (später)

Nur vorbereiten: Service-Funktionen ohne UI-Abhängigkeit, gleiche `humanOnly`-Regel.
Kein MCP-Server in diesem Ticket.

## Schnitte

- **S1** Connector + Service + Migration + Testdouble-Routen + Tests (kein UI).
- **S2** Resend-Connector, Mail-Vorschau/-Versand, Einstellungen-Karte.
- **S3** Reiter SendX im Web, Doku (README, `docs/CONNECTORS.md`), Version hochzählen.

Arbeitsteilung je Schnitt: Umsetzung (Codex, falls eingerichtet, sonst Subagent) →
getrennter Opus-Review mit Gates `npm run typecheck`, `npm test` (auf Lars' Mac über
`mac-heavy-run`). Push auf `claude/609F-sendx` nach PASS und grünen Gates.

## Akzeptanzkriterien

- Amazon-Nummer eingeben → genau ein plenty-Auftrag mit Adresse, Positionen, Gewicht, Profil.
- „Label erstellen“ erzeugt höchstens ein Label je Auftrag; ein zweites nur mit Bestätigung.
- Nach einem unsicheren Ergebnis wird abgeglichen, nie blind wiederholt.
- Sendungsnummer und PDF stehen in SendX, plenty-Status ist 5.3.
- Mail geht nur nach Klick, nur an die konfigurierten Empfänger, höchstens einmal.
- `npm run typecheck` und `npm test` grün; README/CONNECTORS nennen den Stand ehrlich
  („nur gegen Testdouble getestet“, bis ein echter Auftrag gelaufen ist).

## Tests (Pflicht)

Falscher Workspace, Amazon-Nummer ohne/mit mehreren Treffern, Doppelklick (zwei
gleichzeitige `createLabel` → genau eine Reservierung), schon registrierter Auftrag
(kein zweites register_shipment), Timeout nach register_shipment → `uncertain` + Abgleich
ohne Neuversand, 403 (Recht fehlt), Label fehlt nach Registrierung, Mail-Timeout →
`uncertain`, zweiter Mailversand blockiert, Empfänger nicht manipulierbar, Worker/KI
dürfen nichts davon auslösen.

## Harte Regeln

- **Keine schreibenden plenty-Aufrufe zum Testen.** Erster echter register_shipment erst
  beim nächsten echten Auftrag und mit Lars' ausdrücklichem Wort.
- Vor jedem echten Versand an Sperrgut Mail (Empfänger, Betreff, Text, Anhang) Lars
  zeigen und sein OK abwarten.
- Secrets nie im Chat, Code oder Gedächtnis.
- Kein Deploy, kein force-push, kein Merge in fremde Branches ohne Lars' Wort.
- Testdoubles nie als „funktioniert live“ ausgeben.

## Offen bei Lars

1. OK zum UX-Bild.
2. Rechte des plenty-REST-Benutzers freigeben (siehe oben).
3. Läuft SupportX schon live mit Kontra als plenty-Verbindung? (Im Code nicht sichtbar.)
4. Resend-API-Key für SupportX selbst eintragen, sobald die Karte da ist.

## Umsetzung (07.12.2026, 0.36.0)

- Routen gegen die offizielle OpenAPI-Datei geprüft (über den Browser gelesen, 07.12.): Typ 2 =
  SHIPPING_PROFILE bestätigt; `PUT /rest/orders/{id}/properties/{typeId}` ist veraltet, darum
  `PUT /rest/orders/{id}` mit `properties`. `packageId` beim Paket ist die Pakettyp-ID
  (`GET /rest/orders/shipping/package_types`), Gewicht in Gramm. `active_shipping_service_providers`
  liefert „mixed“, Form unbekannt: Code wird defensiv gelesen, im Zweifel per Hand eintragen.
- Abweichungen vom Entwurf: Label-PDF als `bytea` in `sendx_shipments` (kein Fall dazu);
  Absender, Empfänger, Betreff, Text, Logistiker-Name sind Einstellungen (generisches Repo, keine
  festen Adressen im Code); zwei Schalter „Echte Labels“ und „Echter Mailversand“, beide aus bis
  der Inhaber sie einschaltet; Paketgewicht bestätigt die Person (vorbelegt aus `weightG` der
  Varianten); `SEND_MODE` gilt nicht für SendX (betrifft nur Kundenantworten).
- Mail-Abgleich: gleiche Anfrage mit gleichem Idempotency-Key binnen 23 h, sonst Klärung per Hand.
- Review: getrennter Claude-Subagent (kein Codex in der Cloud), Ergebnis unten.

### Review-Ergebnis

- Runde 1 (FAIL): doppeltes register_shipment nach unklarer Antwort möglich, zweite Mail über
  den Weg „fehlgeschlagen“, „again“ konnte erneut mailen, hängende Läufe, Auftragstyp, Mailschalter.
  Alles behoben.
- Runde 2 (FAIL): „Versand prüfen“ nahm die Mail nicht sauber in Beschlag (Stale-Test lief auf
  `mail_started_at`), die Hand-Klärung hatte keinen Zustands-Schutz. Behoben mit `mail_claimed_at`
  und geschütztem UPDATE (409, wenn schon geklärt). Dazu: Zustands-Schutz in „In plenty prüfen“,
  fehlender Auftragstyp wird abgelehnt, Tests für echte 409, 2xx ohne JSON, Freigabe nach Wartezeit,
  angemeldet → unklar und gleichzeitige Prüfung. Offen (P3, niedriges Risiko): Doppel-Check der
  Sendungsnummer läuft vor der Reservierung, nicht in derselben Anweisung.
- Gates: `npm run typecheck` grün, `npm test` grün (volle Suite vor Runde 2, danach SendX- und
  plenty-Tests erneut). Alles nur gegen Test-Doubles.

## GEL Express direkt (10.12.2026, 0.37.0)

Lars 08.12.: „bitte sendx mit gel express verbinden. ich will das per api anbinden“. Doku: GEL Daten
Import API 3.3 (von Sperrgut/GEL). Umsetzung siehe docs/CONNECTORS.md „SendX: GEL Express direct“.
Wahl je Label (DHL über plenty oder GEL), Vorauswahl in der GEL-Karte. Nur gegen Test-Double
getestet; der erste echte GEL-Auftrag läuft erst auf Lars' Wort. Offen von Lars: Depot- und
Kundennummer, Abholadresse (Absender), Leistung, ob Versicherungswert gesetzt werden soll.
