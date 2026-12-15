# SupportX Ticket-Board

Nummern kommen aus der gemeinsamen TradeX-Zählung (Ticketnummer + Typbuchstabe).
Neue Tickets oben anfügen, Status hier pflegen.

| # | Ticket | Status | Rest / Anmerkung |
|---|---|---|---|
| 699F | Paketverlust/Schaden bei DHL reklamieren (Fristen, Empfängererklärung, Nachforschung) | ⏳ nur Plan | Chat: #699F. Anlass wortfilter.de 15.12.2026, Lars „ja bitte“. Plan `docs/plans/paketverlust-699F-plan.md`. Baut auf DHL-Sendungsstatus, KI-Absichten und SendX auf. · Stichwort: Paketverlust, DHL, Nachforschung, Empfängererklärung, Schadensanzeige · Wartet auf: Lars – E1/E2 und Bau-Freigabe |
| 609F | SendX: DHL-Labels per API | ⏳ | Chat: #609F. Neuer Menüpunkt „SendX“: Plenty-Auftrag (Kontra p26911) per Amazon-Nummer suchen, Versandprofil „versichertes Paket“, Paket anlegen, Versand anmelden (offiziell `POST /rest/orders/{id}/shipping/register_shipment`), Label-PDF holen, Mail per Resend an Sperrgutlogistik erst nach Lars’ Klick. Vorarbeit #562O. UX-Entwurf `docs/plans/sendx-609F-ux-entwurf.png`. 07.12.: S1–S3 gebaut (0.36.0, Branch `claude/609F-sendx`), nur gegen Testdoubles getestet. Wartet auf: Lars – plenty-Rechte, Resend-Key eintragen, Schalter, OK für ersten echten Auftrag. |
