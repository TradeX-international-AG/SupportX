# #699F Paketverlust und Schäden bei DHL reklamieren (Plan, 15.12.2026)

Status: nur Ticket und Kurzplan, **kein Bau**. Bau erst auf Lars' Wort.
Anlass: wortfilter.de, 15.12.2026, „Paketverlust: So schlagt ihr DHL & Co. mit KI“
(https://wortfilter.de/paketverlust-dhl-ki-agent/). Lars: „ja bitte“ (Ticket für SupportX/SendX).

## Ziel

SupportX erkennt verlorene, beschädigte oder „zugestellt, aber nicht da“-Pakete,
überwacht die Fristen und bereitet die Reklamation bei DHL so vor, dass ein Mensch
nur noch prüft und absendet. Der Kunde bekommt passende Entwürfe (Empfängererklärung,
Hinweise zur Schadensanzeige). Erstattungen führt SupportX nie selbst aus.

## Fachliche Eckpunkte (aus dem Artikel, Gesetze verlinkt dort)

- Verbraucher: Händler trägt das Versandrisiko (§ 475 Abs. 2 BGB), erstattet ohne auf DHL zu warten.
- Verdeckter Schaden: 7 Tage nach Zustellung in Textform melden (§ 438 HGB); Verspätung 21 Tage.
- Verlust gilt nach Lieferfrist + gleich langem Zeitraum, mindestens 20 Tage (Ausland 30) (§ 424 HGB).
- Verjährung 1 Jahr (§ 439 HGB). DHL haftet je Paket bis 500 € (AGB), darüber Transportversicherung.
- Nachforschungsauftrag stellt nur der Absender; DHL-Geschäftskunden im GKP, wenn der Status
  seit mehr als 6 Arbeitstagen unverändert ist.
- Empfängererklärung (DHL) belegt bei „zugestellt, aber nicht da“, dass der Kunde nichts bekam.
- Schadensanzeige: Kunde bringt Sendung samt Karton in eine Filiale.

## Was es schon gibt (SupportX `main`, Stand 0.37.2)

| Baustein | Ort | Nutzen für #699F |
|---|---|---|
| DHL-Sendungsstatus je Fall (lesend, Statuscodes inkl. `failure`, `deliveredAt`) | `packages/services/dhl-tracking.ts`, `packages/core/carrier-tracking.ts`, Tabelle `parcel_tracking` | Grundlage für „6 Arbeitstage ohne Änderung“ und Fristbeginn 7 Tage |
| Sendungsnummern aus weclapp/plenty am Fall | `order_links`, Adapter weclapp/plenty | richtige Paketzuordnung, mehrere Pakete |
| KI-Absichten `parcel_status`, `damaged_item`, Foto-Bewertung | `packages/ai/prompt.ts`, `rules.ts` | Fall als Verlust/Schaden erkennen, Fotos als Beleg |
| DHL-Retourenlabel mit Doppel-Schutz | `packages/services/dhl-returns.ts` | Muster für Reservierung, Audit, „unsicheres Ergebnis“ |
| SendX (Labels über plenty und GEL) | `packages/services/sendx.ts`, Branch `claude/609F-sendx` | Absender, Sendungsnummer, Wert, Gewicht bereits bekannt |
| Antwortfristen, Wiedervorlage (`snooze_until`) | `packages/core/deadline.ts`, `conversations` | Muster für Fristen und Erinnerungen |
| Entwürfe/Freigabe/Outbox | `packages/services/replies.ts` | Kundenmails nur nach Klick |

In ASEIO gibt es nur DHL-Zugangsdaten für Kosten (#105); Versand bleibt außerhalb von ASEIO.

## Was fehlt

1. **Wächter:** Paket ohne Statusänderung seit 6 Arbeitstagen → Fall bekommt „Nachforschung fällig“.
2. **Reklamation je Paket** (neue Tabelle, `workspace_id`-gebunden): Art (Verlust / Schaden /
   zugestellt-nicht-da), Fristen (7 Tage ab `deliveredAt`, 20/30 Tage Verlust, 1 Jahr Verjährung),
   Warenwert, Status (vorbereitet → gemeldet → Antwort DHL → bezahlt/abgelehnt), Belege.
3. **Fristen-Anzeige und Erinnerung** im Fall und als Liste „Reklamationen“ (Reiter in SendX).
4. **Kunden-Entwürfe:** Empfängererklärung als Anhang mit Bitte um Unterschrift;
   Schadens-Hinweis (Filiale, Karton behalten, Fotos). Versand nur über Entwurf + Freigabe.
5. **Nachforschungsauftrag vorbereiten:** alle Felder fertig (Sendungsnummer, Absender, Empfänger,
   Inhalt, Wert, Rechnung) zum Übertragen ins GKP. Eine öffentliche DHL-API dafür wurde nicht
   gefunden (developer.dhl.com: Tracking, Shipping, Returns). Zu prüfen: „Parcel DE CSE“-API.
   Kein Browser-Steuern (Lars 15.12.).
6. **Hinweis „Kunde jetzt erstatten“** (§ 475 BGB) als Vorschlag, nie ausgeführt.
7. **Wert über 500 €:** Hinweis Haftungsgrenze bzw. Versicherung.

## Grenzen

- Open Source, selbst gehostet: Kundendaten bleiben in der Instanz des Händlers, nichts bei TradeX.
- Nichts geht ohne Klick an DHL oder Kunden; keine automatische Erstattung.
- Erst DHL; DPD/GEL später über dieselbe Reklamations-Tabelle.

## Offene Fragen an Lars (vor Bau)

- E1: Nur DHL zuerst? (Empfehlung: ja)
- E2: Nachforschung erst als „fertig ausgefüllt zum Abtippen im GKP“, API später? (Empfehlung: ja)

## Schnitte (Vorschlag)

- S1 Wächter + Reklamations-Tabelle + Fristen (Kern, Tests).
- S2 Reiter „Reklamationen“ + Fall-Hinweis.
- S3 Kunden-Entwürfe (Empfängererklärung, Schadens-Hinweis).
- S4 Datenpaket Nachforschungsauftrag; API, falls DHL eine anbietet.
