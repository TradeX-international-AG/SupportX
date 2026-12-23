# SupportX Ticket-Board

Nummern kommen aus der gemeinsamen TradeX-Zählung (Ticketnummer + Typbuchstabe).
Neue Tickets oben anfügen, Status hier pflegen.

| # | Ticket | Status | Rest / Anmerkung |
|---|---|---|---|
| 726F | Amazon-Bestellstatus per API lesen | ✅ | Chat: #726F. S1 Connector+Service, S2 Anzeige (Beim Marktplatz nachsehen, SendX „Bei Amazon prüfen“), 0.40.0 (mit main 0.39.0 zusammengeführt), nur gegen Testdoubles getestet, nicht deployt. S3 MCP-Werkzeug `amazon_order_status` notiert, nicht gebaut. Offen: E1 Crontab #612B (ASEIO), E2 Kontra-Amazon-Konto + Rolle „Inventory and Order Tracking“. Plan `docs/plans/amazon-bestellstatus-726F-plan.md`. |
| 609F | SendX: DHL-Labels per API | ⏳ | Chat: #609F. Neuer Menüpunkt „SendX“: Plenty-Auftrag (Kontra p26911) per Amazon-Nummer suchen, Versandprofil „versichertes Paket“, Paket anlegen, Versand anmelden (offiziell `POST /rest/orders/{id}/shipping/register_shipment`), Label-PDF holen, Mail per Resend an Sperrgutlogistik erst nach Lars’ Klick. Vorarbeit #562O. UX-Entwurf `docs/plans/sendx-609F-ux-entwurf.png`. 07.12.: S1–S3 gebaut (0.36.0, Branch `claude/609F-sendx`), nur gegen Testdoubles getestet. Wartet auf: Lars – plenty-Rechte, Resend-Key eintragen, Schalter, OK für ersten echten Auftrag. |
