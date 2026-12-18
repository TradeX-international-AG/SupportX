# SupportX Ticket-Board

Nummern kommen aus der gemeinsamen TradeX-Zählung (Ticketnummer + Typbuchstabe).
Neue Tickets oben anfügen, Status hier pflegen.

| # | Ticket | Status | Rest / Anmerkung |
|---|---|---|---|
| 726F | Amazon-Bestellstatus per API lesen | ⏳ | Chat: #726F. Nur Plan `docs/plans/amazon-bestellstatus-726F-plan.md`: Live-Status/Versand je Amazon-Nummer per SP-API Orders v0 in SupportX (Beim Marktplatz nachsehen, SendX-Spalte, später MCP). Anlass #562O. Wartet auf: Lars – Ja zum Bau, E1 Crontab #612B, E2 Kontra-Konto/Rolle. |
| 609F | SendX: DHL-Labels per API | ⏳ | Chat: #609F. Neuer Menüpunkt „SendX“: Plenty-Auftrag (Kontra p26911) per Amazon-Nummer suchen, Versandprofil „versichertes Paket“, Paket anlegen, Versand anmelden (offiziell `POST /rest/orders/{id}/shipping/register_shipment`), Label-PDF holen, Mail per Resend an Sperrgutlogistik erst nach Lars’ Klick. Vorarbeit #562O. UX-Entwurf `docs/plans/sendx-609F-ux-entwurf.png`. 07.12.: S1–S3 gebaut (0.36.0, Branch `claude/609F-sendx`), nur gegen Testdoubles getestet. Wartet auf: Lars – plenty-Rechte, Resend-Key eintragen, Schalter, OK für ersten echten Auftrag. |
