# SupportX Ticket-Board

Nummern kommen aus der gemeinsamen TradeX-Zählung (Ticketnummer + Typbuchstabe).
Neue Tickets oben anfügen, Status hier pflegen.

| # | Ticket | Status | Rest / Anmerkung |
|---|---|---|---|
| 763F | Automatik wie Resolvia: Storno vor Versand, Erstattung unter Grenze, Quote „automatisch gelöst“, alle Paketdienste | ⏳ | Chat: #763F. Lars „das bitte alles umsetzen“ 24.12.2026. 0.41.0: Automatiken je Arbeitsbereich (Standard aus, Inhaber schaltet ein), Auswertung „Automatisch gelöst“, 0.41.1: statt 17TRACK UPS und GLS direkt (kostenlos, Lars „Ok lass uns 17karries nehmen“ 25.12., gelesen als karrio), DPD/Hermes nur mit Vertrag. Nur gegen Testdoubles; Wartet auf: Lars – UPS- und GLS-Entwicklerkonto, Deploy |
| 762R | DHL-Schlüssel vom Betreiber statt vom Händler | ⏳ | Chat: #762R. Wie bei eBay: `DHL_API_KEY` der Installation, sonst eigener Schlüssel; Retourenlabel braucht dann nur DHL-Login und Empfänger-ID. Lars „Ja“ 24.12.2026. 0.40.0, nur gegen Testdoubles; am 25.12. auf `live`; offen: Schlüssel von Lars. 0.40.1: SendX nur noch bei Arbeitsbereichen mit plentymarkets sichtbar (Lars 25.12.) |
| 609F | SendX: DHL-Labels per API | ⏳ | Chat: #609F. Neuer Menüpunkt „SendX“: Plenty-Auftrag (Kontra p26911) per Amazon-Nummer suchen, Versandprofil „versichertes Paket“, Paket anlegen, Versand anmelden (offiziell `POST /rest/orders/{id}/shipping/register_shipment`), Label-PDF holen, Mail per Resend an Sperrgutlogistik erst nach Lars’ Klick. Vorarbeit #562O. UX-Entwurf `docs/plans/sendx-609F-ux-entwurf.png`. 07.12.: S1–S3 gebaut (0.36.0, Branch `claude/609F-sendx`), nur gegen Testdoubles getestet. Wartet auf: Lars – plenty-Rechte, Resend-Key eintragen, Schalter, OK für ersten echten Auftrag. |
