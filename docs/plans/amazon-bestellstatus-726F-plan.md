# #726F Amazon-Bestellstatus per API lesen (Plan)

Stand 18.12.2026. Nur Plan, Bau erst auf Lars' Ja.

## Anlass

Bei der Sperrgut-Prüfung (#562O) war per API nicht zu klären, ob Amazon-Bestellungen
(Kontra, Dachboxen über GEL) schon versendet sind. Seller Central soll dafür nicht
mehr nötig sein (Regel „API zuerst“, Lars 16.12.).

## Was es schon gibt (geprüft im Code)

| Ort | Was | Lücke |
|---|---|---|
| ASEIO MCP `list_orders` (#611F S2/S8) | Amazon-Aufträge mit Status, Versandfristen, `overdue`, Paketen samt Carrier und Sendungsnummer | Liest nur **gespeicherte** Daten. Letzter Abgleich am Konto von Lars' MCP-Mandant: **04.12.2026 11:23 UTC**. Der Nachtlauf `/api/cron/amazon-profit-sync` (#612B) ist gebaut, die Crontab-Zeile in Prod fehlt offenbar. Kontra-Konto dort nicht sicher verbunden. |
| ASEIO MCP `amazon_read` | Katalog, Listings | keine Bestellungen |
| SupportX `packages/connectors/amazon/refunds.ts` | SP-API Orders v0 `getOrder` + `orderItems` (für Erstattungen), Test `getOrders` | nur Einzelauftrag im Fall, kein Status-/Versandblick |
| SupportX 0.38.0 | mehrere Amazon-Konten je Arbeitsbereich | – |
| SupportX `marketplace-orders.ts` | „Beim Marktplatz nachsehen“ live für Kaufland, Mirakl, OTTO | **Amazon fehlt** |
| SupportX SendX (#609F) | Plenty-Status 5.61 → Label → 5.81 | weiß nicht, ob Amazon den Versand schon kennt |
| OrderX | nur Grobplan, Amazon zuletzt (PII-Rolle) | nichts gebaut |

Lars' Regel (04.12., [[sendx-in-supportx]]): Versand und Bestellungen nicht in ASEIO.
Deshalb gehört der Live-Blick in **SupportX**; ASEIO behält nur den Gewinn-Abgleich.

## Vorschlag

**Sofort, ohne Bau (E1):** Crontab-Zeile #612B in Prod eintragen (nur Lars):
`30 5 * * * /opt/aseio/deploy/cron/worker-call.sh /api/cron/amazon-profit-sync >> /var/log/aseio-amazon-profit-sync.log 2>&1`.
Dann liefert `list_orders` jeden Morgen frische Daten. Für die 13-Uhr-Prüfung reicht ein
Stand von 05:30 aber nicht ganz, daher S1–S3.

**S1 Connector (SupportX):** `AmazonOrdersClient` neben `refunds.ts`, gleiche LWA-Anmeldung
und Kontowahl. Nur lesend: `getOrders` (`LastUpdatedAfter`, `OrderStatuses`, Seiten mit
`NextToken`), `getOrder`, `getOrderItems`. Felder: `OrderStatus` (Pending, Unshipped,
PartiallyShipped, Shipped, Canceled), `FulfillmentChannel`, `LatestShipDate`,
`LatestDeliveryDate`, `ShipServiceLevel`, Positionen mit `QuantityShipped`.
Keine Käuferadresse (keine PII-Rolle nötig). Ratenlimit beachten (getOrders 0,0167 rps,
Burst 20). Vertragstests mit synthetischen Antworten in `packages/testing/fake-amazon.ts`.

**S2 Anzeige:** Amazon in „Beim Marktplatz nachsehen“ (`marketplace-orders.ts`), und in
SendX je Auftrag eine Spalte „Amazon: versendet ja/nein“ (Plenty-Auftrag trägt die
Amazon-Nummer). Ein Klick liest live, nichts wird automatisch geändert.

**S3 MCP/Prüfung:** dieselbe Abfrage als lesendes Werkzeug (z. B. `amazon_order_status`
mit Liste von Amazon-Nummern), damit die Sperrgut-Routine ohne Seller Central prüft.
Kommt mit dem SupportX-MCP; bis dahin über die SupportX-API.

Nicht im Umfang: Versandbestätigung an Amazon senden (`confirmShipment`), Adressen,
Labels über Amazon.

## Offene Entscheidungen

- **E1** Crontab-Zeile #612B jetzt eintragen? (Lars, Prod)
- **E2** Kontra-Amazon-Konto (Dachboxen) in SupportX verbinden: welche SP-API-App? Die
  ASEIO-App liest Orders schon erfolgreich; SupportX-Doku verlangt dafür „Inventory and
  Order Tracking“. Prüfen, ob die App die Rolle hat, sonst Rolle beantragen.
- **E3** Reihenfolge: erst S1+S2 (Anzeige), S3 danach?

## Akzeptanz

- Für eine Liste Amazon-Nummern zeigt SupportX je Nummer Status, Versandfrist und ob
  versendet, live aus der SP-API, im richtigen Amazon-Konto des Arbeitsbereichs.
- Falsches Konto, fehlende Rolle (403), Ratenlimit (429) und unbekannte Nummer sind
  unterscheidbare Meldungen.
- Tests: Vertragstests Orders v0, Arbeitsbereich-Trennung, zwei Konten mit gleicher
  Nummer, Seitenwechsel `NextToken`, 429 mit Wiederholung.
- Nur lesend; kein Schreibaufruf an Amazon.
