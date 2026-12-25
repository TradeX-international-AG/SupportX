<p align="center">
  <img src="docs/screenshots/posteingang.webp" alt="SupportX inbox with an Amazon case, the matched weclapp order and the reply area" width="100%">
</p>

<h1 align="center">SupportX</h1>

<p align="center">
  The open-source support inbox for marketplace sellers.
  <br>
  <a href="#quick-start-demo-no-credentials"><strong>Try the demo »</strong></a>
  <br><br>
  <a href="docs/SETUP.de.md">Setup</a>
  ·
  <a href="docs/THEMING.de.md">Theming</a>
  ·
  <a href="docs/CONNECTORS.md">Connectors</a>
  ·
  <a href="docs/ROADMAP.md">Roadmap</a>
  ·
  <a href="https://github.com/tradex-ag/SupportX/issues">Issues</a>
  ·
  <a href="https://tradexag.ch/termin/">Hosted version</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPLv3-111111" alt="License: AGPLv3"></a>
  <img src="https://img.shields.io/badge/self--hosted-Docker%20Compose-111111" alt="Self-hosted with Docker Compose">
  <img src="https://img.shields.io/badge/node-%E2%89%A522.12-111111" alt="Node.js 22.12 or newer">
  <img src="https://img.shields.io/badge/PostgreSQL-16-111111" alt="PostgreSQL 16">
</p>

## About the project

Sellers on several marketplaces answer the same questions in five portals and look up every order in their ERP to do it. SupportX puts both side by side: customer mails and marketplace messages land in one inbox, the matching order is looked up read-only in weclapp, and a reply draft is written that may only cite facts from that order. A person checks it and sends it with one click, through the route the question came in on.

It is **self-hosted** (your server, your Microsoft tenant, your weclapp, your AI key), **open source** under AGPLv3, and **yours to restyle**: name, logo, colours, fonts and corner radius live in a file, not in the code.

**An open-source product of [ASEIO](https://aseio.app)**, owned by TradeX International AG.

| | |
| --- | --- |
| ![Reply area: decision buttons, draft, cited facts and the reason sending is still locked](docs/screenshots/antwort.webp) | ![Report: reply time, topics, channels and problems per article](docs/screenshots/auswertung.webp) |
| **Decide, then SupportX writes.** Server-side checks block unbacked facts, foreign links and "refund done" claims. | **See where it hurts.** Reply times, deadlines kept, and damage or wrong-item cases per article. |

### Make it look like your shop

| | |
| --- | --- |
| ![The same inbox restyled green as "Kundenservice"](docs/screenshots/theme-gruen.webp) | ![The same inbox restyled blue as "Apotheken-Service"](docs/screenshots/theme-blau.webp) |

Upload a `DESIGN.md` under Settings → Design (live preview before saving), or drop a `theme.json` with logo and font files on the server. Beyond that, change the source: it is all here. Details in [docs/THEMING.de.md](docs/THEMING.de.md).

### Built with

TypeScript · Node.js · Fastify · React (Vite) · PostgreSQL · Claude (optional; deterministic German templates without a key) · Docker Compose with Caddy

### Channels

Microsoft 365 mail (with Amazon buyer-seller relay, DocMorris, Shopify and OTTO mails) · eBay · Kaufland · Shop Apotheke, Douglas, MediaMarkt/Saturn, Conrad and Decathlon (Mirakl) · order data from weclapp or plentymarkets

### Status

**Version 0.20.** The Microsoft mailbox runs in production with a first merchant (drafts only). eBay, Kaufland, Mirakl, weclapp and the other integrations are tested against local test doubles and a real PostgreSQL only, **not yet against live accounts**. Sending is off by default, and this is not a production-ready helpdesk. See [Implementation status](docs/CONNECTORS.md#implementation-status-version-020-2026-10-22). Screenshots show the demo installation with synthetic data.

### Editions

| Community | Hosted by TradeX | Enterprise |
| --- | --- | --- |
| AGPLv3, free, self-hosted. Everything described in this README. Amazon and eBay need your own developer app (SP-API, eBay Developer Program). | Uses our Amazon and eBay apps, no own registration. We set up mailbox, marketplaces and weclapp and run it for you. [Book a call](https://tradexag.ch/termin/). | `packages/ee/` under the SupportX Commercial License. Planned, nothing there yet. |

## What works

- **Ingestion:** Microsoft Graph delta sync of Inbox and Sent Items (shared mailboxes via application permissions), idempotent storage, expired-cursor recovery, optional change notifications. Own replies are recognised as echoes; replies sent manually in Outlook are recognised and withdraw a queued reply.
- **Routing:** per-connection rules on sender/recipient/subject decide platform (DocMorris, Amazon relay, Shopify mail, …) and seller account. Message text can never select an account.
- **Matching:** order references (Amazon/eBay formats, labelled numbers) are looked up read-only in weclapp, first within the case's seller account (e.g. `salesChannel`), then in all of weclapp; a unique hit fills in the fitting seller account. Results are *eindeutig*, *unklar* (several candidates to pick from), *nicht gefunden*, *keine Bestellnummer* or *Fehler*, all visible for manual review. All shipments and parcels are kept.
- **Drafts:** `AiProvider` with Claude (`claude-opus-5-5`, structured output) or deterministic German templates. Drafts may only use facts from weclapp; a server-side check blocks unknown facts, unapproved links, unsupported dispatch/delivery claims and “refund done”-style statements. Health questions are flagged for qualified review. Internal notes never reach the model.
- **Review and sending:** editable drafts and one "Senden" button (no separate approval step since 0.9.4). The click records exactly the shown draft revision and is void if the text or the case changed before dispatch (new customer message, edit); an outbox with exactly one live reply per customer message, and explicit `delivery_uncertain` handling with reconciliation in Sent Items instead of retries. Sending needs `SEND_MODE=enabled`, a per-connection switch and a recorded reply-route verification per platform.
- **Isolation:** workspaces and seller accounts on every row (composite foreign keys), encrypted connector secrets (AES-256-GCM), session cookies with CSRF header, roles owner/agent/viewer.
- **Web UI** (German): case list with filters, case view with history, order/shipments/parcels/invoices, account and manual order assignment, notes, draft editor with "Senden", outbox status, audit log; settings for accounts, weclapp, Microsoft mailboxes, routing rules, verified reply routes and connector status.

- **Marketplace channels:** eBay Commerce Message API (OAuth per seller account), Kaufland Seller API tickets (HMAC), Shop Apotheke via the Mirakl inbox (read on demand unless the operator allowed background reads). Same drafts, send checks and outbox as mail; not yet tested against live accounts.

- **Invoices and files (0.5.0):** "Rechnung senden" fetches the invoice PDF of the linked order from weclapp (read-only, `downloadLatestSalesInvoicePdf`) and attaches it to a template reply (no AI cost); "Datei anhängen" adds a PDF/JPG/PNG to one reply. Optional per workspace: recognise invoice requests on arrival and prepare or send the invoice reply on its own (narrow rule `invoice-v1`; never when the order is unclear, the channel takes no files, the customer names an own address, or any check warns). Tested against local test doubles only.

- **Everyday basics (0.6.0):** reply deadline per platform (Amazon 24 h by default, editable, 0 = none) as a traffic light in the list, open cases sorted by the deadline that runs out first; the clock starts at the first unanswered customer message and also stops for Amazon's copy of a reply sent in Seller Central. Search over all cases (order and parcel numbers, name, address, text). Text blocks with placeholders filled from the case and weclapp (`{Name}`, `{Bestellnummer}`, `{Sendungsnummer}`, `{Trackinglink}` …), as a reply or inserted into a draft, no AI cost; an unfilled placeholder blocks sending. Marketplace messaging rules in the draft check (warnings: e-mail addresses or phone numbers, advertising, on Amazon also review requests and links the order does not need). "Who has the case open / is writing" for two or more people. "Wartet" with a follow-up date that reopens the case.
- **Topics and automation per topic (0.7.0):** every case is sorted by topic on arrival (keyword rules, no AI; an AI draft may refine it, a person can change it and the choice is never overruled), the list filters by topic. Automation for "Wo ist mein Paket?" (off / prepare / send): a fixed template with delivery state and tracking links from weclapp, no AI cost. It only sends when the order is unique, every shipment has a tracking link, the message has no sensitive topic, the draft check has no hint and sending is enabled for the channel; otherwise the reply waits in the case with the reason. Only messages after switching it on are handled.
- **Team tools (0.8.0):** customer history in the case (earlier cases of the same address or weclapp customer, with what was done: refund, replacement, return). Send several ready replies at once on one page with their full text; drafts with hints or a closed send route are shown but only sent one by one. "Auswertung": cases per topic and channel, first reply time, deadline kept, outcomes, and damage/wrong-item/return cases per weclapp article (7/30/90 days, own data only). Cases with a red deadline in the inbox and the tab title, optional browser notification. Evidence PDF per case for Amazon A-to-z or eBay claims: order, shipments with tracking, invoices and the whole conversation incl. Seller Central replies.
- **One-click sending (0.9.4):** the separate „Freigeben“ step before „Senden“ is gone; a reply goes out with one click on „Senden“ (also for several replies at once). Everything that prevents a wrong send stays: sending switched on per connection and verified reply route in the settings, recipient taken from the original customer message, at most one reply per customer message, blocking draft issues, hints to tick, version check against edits and newer customer messages.

- **Forward a mail (0.11.0):** "Weiterleiten" under every mail of a case from the Microsoft mailbox: several recipients (suggestions from earlier forwards), optional own text, a confirmation step, then the mailbox forwards the original with its attachments (`Fwd:` subject). Marketplace relay mails (Amazon, eBay, Kaufland, Shop Apotheke, or a relay sender) go out as a new mail with the text only, all e-mail addresses removed, attachments up to 3 MB. Logged in the history ("Weitergeleitet an … am …"); the sent copy confirms it without counting as a reply; a timeout stays "ungeklärt" until checked in Sent Items, never resent on its own. Needs `SEND_MODE=enabled` and sending switched on for the mailbox. Tested against local test doubles only; whether Exchange keeps the attachments and the marker header on a real forward is still to verify.
- **Forward the whole case (0.22.0):** "Weiterleiten" in the case header, next to "Keine Kundenanfrage": one new mail with the case facts, the order from the ERP (order number, status, positions, shipments with tracking numbers, invoices and credit notes, returns), the full history oldest first (customer messages and our replies, also ones written outside SupportX) and the files of all messages plus the case files (together up to 3 MB, the rest named). Internal notes only when ticked. Marketplace relay cases lose every e-mail address. Sent through the case's mailbox, or for marketplace API cases through a connected Microsoft mailbox; same once-only reservation, Sent Items confirmation and "ungeklärt" handling as a single forward. Tested against local test doubles only.
- **Amazon offer from the case (0.10.0):** if the customer is right because the Amazon listing is wrong, a person can read the offer (title, ASIN, price, stock) and close it after a confirmation dialog, via the Selling Partner API Listings Items API (`purchasable_offer` end date in the past; price and stock stay). Needs an SP-API app with the role "Product Listing" and the seller's authorisation, entered under Settings → "Amazon-Konten" (stored encrypted, shown masked). Never automatic; every attempt is logged in the case. Tested against a local test double only. See [docs/CONNECTORS.md](docs/CONNECTORS.md#amazon-listings-close-a-wrong-offer-0100).
- **DHL parcel status in the case (0.16.0):** the case shows per parcel whether DHL reports it as delivered, in transit or with a problem, read from the DHL Shipment Tracking – Unified API for the parcel numbers in weclapp and numbers the customer wrote (e.g. a return). Asked when the case is opened (cached, delivered parcels are not asked again) and on click; never by the worker or the AI. A DHL delivery scan may back "zugestellt" in a draft. Needs a free API key from developer.dhl.com, entered under Settings → Anbindungen → "DHL-Sendungsstatus" (stored encrypted, shown masked). Tested against a local test double only. See [docs/CONNECTORS.md](docs/CONNECTORS.md#dhl-parcel-status-0160).
- **Refund at Amazon from the case (0.16.1):** a person loads the Amazon order in the case, enters per item what to give back (item and shipping, never more than paid minus earlier refunds), picks a reason and confirms the total in a dialog; SupportX sends an order adjustment (SP-API Feeds, `POST_PAYMENT_ADJUSTMENT_DATA`) and fetches Amazon's result on click. Off until the owner switches it on under "Amazon-Konten"; needs the SP-API role "Inventory and Order Tracking". An accepted refund puts the case on the refund list with the amount; the credit note in weclapp stays manual. eBay, Kaufland and Shop Apotheke are researched, not built. Tested against a local test double only. See [docs/CONNECTORS.md](docs/CONNECTORS.md#refunds-at-the-marketplace-from-a-case-0161).
- **Several Amazon seller accounts (0.38.0):** a workspace can connect any number of Amazon seller accounts (e.g. two or three brands answered from one inbox), each with its own name, marketplaces, credentials, test and refund switch. "Bei Amazon anmelden" with another seller adds an account, the same seller renews it. In a case the person picks the account to close an offer in; for a refund SupportX finds the account that has the order (order numbers are unique at Amazon) and sends and checks the refund with that account. Buyer messages of every account still arrive by e-mail (buyer-seller relay to the connected mailboxes). Tested against local test doubles only.
- **Amazon buyer questions and product data (0.39.0):** every buyer message relayed by Amazon (`…@marketplace.amazon.<tld>`) is a request, even without an order number and despite Amazon's List-Unsubscribe/Feedback-ID headers (before, product questions such as "Ist da Alkohol drin?" could land in "Werbung & Infos"). Amazon's "Kunde möchte Bestellung … stornieren" notice from `donotreply@amazon.<tld>` is a request too; no reply is written ahead or sent to a no-reply address. For a question naming an ASIN, the reply draft cites the product data from the Amazon Catalog Items API (bullet points, description, ingredients, allergens, use, warnings) of a connected seller account for that marketplace; what the data does not say stays open in the draft. Migration 044 re-sorts wrongly filed cases and reopens those closed only in bulk. Read only; tested against local test doubles only, no live catalog call yet.
- **Credit note draft in weclapp (0.17.0):** after a refund the case proposes the credit note per invoice line (from the Amazon refund or the amount on the refund list); after confirmation SupportX creates it in weclapp as a draft (status NEW, not booked). Also: percentage refunds at Amazon (0.16.2). Off until the owner switches it on under weclapp; needs a token with rights for sales invoices. Tested against a local test double only. See [docs/CONNECTORS.md](docs/CONNECTORS.md#credit-note-draft-in-weclapp-0170).
- **More marketplaces (0.19.0):** Douglas, MediaMarkt/Saturn, Conrad and Decathlon as Mirakl inboxes next to Shop Apotheke (one card each, same adapter); OTTO Market customer mails through the mailbox plus an optional OTTO API key for the order status. New case card "Bei … nachsehen": the order as Kaufland, a Mirakl marketplace or OTTO shows it (status per item, tracking, refunds), read live on click only and never used in drafts. Temu is not built (no confirmed message API). Apps still to apply for: [docs/MARKTPLATZ-APPS.md](docs/MARKTPLATZ-APPS.md). Tested with local test doubles only.
- **Cases that run on their own (0.41.0, #763F):** two owner cards in Settings next to the parcel-status automation, both off by default, each "Aus / Automatisch ausführen, Antwort prüfe ich / Automatisch ausführen und Antwort senden". *Storno vor Versand*: a customer asks to cancel ("stornieren", "cancel", not "nicht stornieren"), the weclapp order has no invoice and no shipped delivery → SupportX cancels it in weclapp (same path as the click "Storno in weclapp") and writes the fixed reply. *Erstattung unter Betragsgrenze*: a damaged or wrong item case on Amazon whose whole order is at most the limit (default 20 €, max 200 €), first refund for this customer in 90 days, at most 20 a day → full refund at Amazon (same path as the refund dialog). Health, legal, abusive, disputed delivery or unclear identity, several orders, or any doubt hand the case to a person with a note why. A reply is sent automatically only when the draft check and the send checks pass. Needs the weclapp refund switch resp. the Amazon refund switch. The report shows the share "automatisch gelöst" (parcel status, invoice, cancel, refund; a case stops counting once a person answers). Tested only against local test doubles.
- **Parcel status at UPS and GLS (0.41.1, #763F):** besides DHL, SupportX asks UPS (Tracking API) and GLS (Track and Trace V1) directly with free developer apps of the installation (`UPS_CLIENT_ID`/`UPS_CLIENT_SECRET`, `GLS_CLIENT_ID`/`GLS_CLIENT_SECRET` in `.env`); no paid aggregator. The carrier comes from the tracking address in weclapp or the number format (UPS "1Z…"); a 11–12 digit number DHL does not know is tried at GLS. DPD and Hermes give parcel status only to their contract customers and are not asked. Merchants enter nothing for tracking: the card "Sendungsverfolgung" shows "über SupportX". Own DHL credentials are only needed for return labels (business customer portal). Request shapes follow the official docs and the open-source project karrio (no code taken). Tested only against local test doubles; no live UPS or GLS app yet.
- **SendX only with plentymarkets (0.40.1, #762R):** the SendX tab and its settings cards show only in workspaces whose order system is plentymarkets, because SendX works on plenty orders. Workspaces with weclapp or without an order system no longer see it; stored SendX data is kept.
- **DHL key of the installation (0.40.0, #762R):** with `DHL_API_KEY` in `.env` merchants need no own DHL API key: parcel status is one click, return labels need only the DHL business customer login and receiver ID. Own keys keep working. Tested only against local test doubles.
- **DHL return label per click (0.26.0):** in the case, "Retourenlabel erstellen" reads the customer's delivery address fresh from the order (weclapp or plentymarkets), the person checks or corrects it and confirms, and only then SupportX asks the DHL Parcel DE Returns API for one label. The PDF stays with the case ("Label als PDF"), can go out with the next reply (ticked by default where the channel takes files) and its number shows up in "Zustellung laut DHL". A second label for the same case needs an extra confirmation. Germany and other EU countries with a receiver ID; non-EU returns (customs) are refused. Set up under Settings → Anbindungen → "DHL-Retourenlabel" (business customer portal user and password, API key or the tracking key, receiver IDs; all stored encrypted and never shown again; optional DHL sandbox). Tested against a local test double only; request and answer shapes come from DHL's official PHP SDK, no live DHL account yet. See [docs/CONNECTORS.md](docs/CONNECTORS.md#dhl-return-labels-0260).
- **SendX: DHL label from plentymarkets (0.36.0, #609F):** a tab "SendX" next to "Erstattungen". A person searches a plentymarkets order by its Amazon (marketplace) number, checks address, articles and package weight, and clicks "Label erstellen": SupportX sets the shipping profile (e.g. "versichertes Paket"), creates a package, registers the shipment with the carrier in plenty (`POST /rest/orders/{id}/shipping/register_shipment`), reads package number and label PDF and sets the order status (default 5.3). Then "An … senden" sends one mail with the label through Resend to the recipients fixed in the settings (subject and text from a template, text editable before sending). Every step reads plenty first, so an order is never registered twice; an unclear answer stops as "unklar" and is only reconciled from plenty ("In plenty prüfen"); an unclear mail is checked with the same idempotency key, never sent twice. Only owner/agent users, never the worker or the AI. Set up under Settings → Anbindungen → "SendX" (Resend key stored encrypted and never shown again; real labels and real mails each need their own switch). **Tested only against local test doubles (plenty and Resend); no live plenty registration or real mail has run yet.** See [docs/CONNECTORS.md](docs/CONNECTORS.md#sendx-dhl-labels-from-plentymarkets-0360).
- **SendX: GEL Express direct (0.37.0, #609F):** next to DHL via plenty, SendX can create the label directly at GEL Express through the GEL Daten Import API (spec 3.3, from GEL, not public). The person picks "GEL Express" as Versandweg in the tab; SupportX creates the shipment at GEL (number + label PDF, without status), stores the label, sets it "abholbereit" at GEL, writes the GEL number as a package into the plenty order and sets the order status. An unclear create is never repeated: "Bei GEL prüfen" sends the same data as `modify` on the same reference, which returns number and label when the shipment exists. Set up under Settings → "GEL Express" (API key, depot and customer number stored server-side and never shown again; pickup address as sender; GEL service). "Prüfen" runs a GEL calculation only, which stores nothing. **Tested only against a local GEL test double; no live GEL shipment has been created yet.**
- **Not connected stands out (0.20.3):** in Einstellungen every connection or marketplace card that is not connected yet is grey and faded with a red frame; only its buttons (e.g. "Jetzt eintragen") keep full strength. This includes DHL and the phone hotline. While a form is open in the card nothing is faded. Connected cards keep the green inner frame.
- **Decision buttons never silent (0.20.1):** after a click on "Kunde hat recht" (and the other decisions) the answer box says right at the buttons that the reply is being written, locks the buttons until it is there and refreshes every 3 seconds; a spinner on the clicked button and in the note shows it is working (0.20.2). A failed attempt (e.g. the Claude key or credit) shows its reason in the case, as does a reply that was not written because a newer customer message arrived.
- **Phone hotline (0.18.0):** a voice agent (e.g. ElevenLabs Agents on a SIP number such as sipgate) answers calls about delivery status and invoices. It asks SupportX through two tool endpoints; answers come only after the order number and the postal code or last name match weclapp, and contain the same facts a written reply may cite (weclapp bookings, DHL scans). Invoices go only to the address weclapp keeps for the order, through a case in the inbox. Every call becomes a case (summary; spoken text only if switched on; audio never stored). Set up under Settings → Anbindungen → "Telefon-Hotline". Tested with local test doubles and synthetic webhooks only, no live call yet. See [docs/TELEFON.de.md](docs/TELEFON.de.md).

- **Shop Apotheke read while the inbox is open (0.15.0):** Mirakl documents its inbox reads as "synchronous only, at each page that includes an inbox display". The SupportX inbox counts as that page: Shop Apotheke is read automatically when SupportX is opened and then at most every 10 minutes while the inbox is open in a visible tab; around the clock only after the owner records the operator's permission on the card ("Freigabe eintragen"). The inbox shows when Shop Apotheke was last read, a "Jetzt abrufen" link, and a red warning for any connection not read for more than 4 hours (also on the settings card).
- **Summarise and close (0.35.0):** in "Werbung & Infos" and "Systemmails" the button "Zusammenfassung erstellen und schließen" writes one overview of the open mails of the tab (what was reported, grouped, how often), closes them and leaves open what needs a person (repeated sync errors, account or listing warnings, deadlines, payment reminders, a customer request sorted there by mistake). With Claude (workspace key or installation) Claude writes it from sender, subject and the first 700 characters of each mail, seeing only short refs, no ids; without Claude, or if Claude fails, rules group by subject pattern and keep errors, bounces and mails asking to act open. Mails the model leaves out stay open. At most 150 mails per run; every overview is kept (`tab_digests`, migration 039) and the latest one is shown in the tab.
- **Refund before invoicing: cancel order and shipment in weclapp (0.34.0):** some orders (e.g. Shop Apotheke) have no invoice yet when the customer gets the money back, so no credit note is possible. With the same owner switch as credit notes ("Erstattungen aus dem Fall"), the case card "Storno in weclapp" reads the order fresh and, after the person confirms the order number, sets every shipment that has not left to `CANCELLED` (`PUT /shipment/id/{id}` with the fresh full entity) and then calls `POST /salesOrder/id/{id}/cancelOrManuallyClose`. It refuses before writing when the order has an invoice (also `salesOrder.invoiced`), is already cancelled or closed, or a shipment is shipped, in route or delivered. A status other than `CANCELLED` afterwards is shown as "in weclapp prüfen"; a lost answer blocks a retry until a person settles it. The case goes on the refund list with the note "in weclapp storniert"; the money itself goes back through the marketplace. Migration 038 (`erp_order_cancellations`). Since 0.35.1 the check before cancelling reads only the order, its shipments and its invoices (three small requests) instead of the full order lookup with articles, stock and returns, which timed out on the live tenant after 15 s. Tested only against the local weclapp test double; the live weclapp behaviour for a shipment with a printed delivery note is not verified yet.
- **Advertising and system mails (0.33.0):** besides advertising ("Werbung & Infos") SupportX now recognises system mails by itself and files them under their own tab "Systemmails", without draft or deadline: sync and import errors of connected systems ("Fehler bei … Synchronisation", "Import fehlgeschlagen"), order notifications from an automatic sender (noreply address or `Auto-Submitted` header) and bounces. A customer who writes about an order stays a request. In a case, "Keine Kundenanfrage" asks for Werbung/Info or Systemmail; the settings card "Werbung und Systemmails erkennen" lets the owner switch each saved rule between Werbung/Info, Systemmail and Kundenanfrage, and the cases the rule sorted move along (not those a person decided or that were answered). Migration 037 adds the category and moves existing order-notice and sync-error cases and subject rules from Werbung/Info to Systemmail.
- **Stock and article link per position (0.32.0):** in the case's order card every position shows the stock of its ERP article and a link "Artikel ↗" to the article. weclapp: `GET /warehouseStock?articleId-in=[…]`, summed over all storage places (no row = 0, as ASEIO reads it), only for `STORABLE` articles ("kein Lagerartikel" otherwise); link `/webapp/view/products/articles/ArticleDetail.page?entityId=<id>` as ASEIO uses it. plentymarkets: `GET /rest/items/variations?id=<variation>&with=stock`, available stock (`netStock`) over all warehouses with physical stock beside it; link `/plenty/terra/item/item/<item>/variation/<variation>` (path not yet confirmed on a live system). The value is the stock at retrieval time ("Neu aus … abrufen" reads it again); a stock change alone does not mark the order as changed. A failed read shows "Bestand nicht lesbar", never a guessed number. Tested against the local test doubles only.
- **plentymarkets returns and credit notes (0.31.0):** with plentymarkets as order system the case now shows the order's returns (order type 3) and credit notes (order type 4), found by the marketplace order number they share with the sales order (else by the customer contact) and checked on the record (`orderReferences` → origin order). The return status is shown as plenty names it; SupportX does not guess from merchant-defined statuses whether goods arrived and says so. A customer quoting the number of a return or credit note gets its sales order. Coupons, gift cards, surcharges and other non-goods positions no longer appear as order lines; bundle and set components point to their bundle. Order types and the "returns/credit notes carry the marketplace number" behaviour come from ASEIO's live plenty reads; `orderReferences` and item `references` from plenty's developer guide. Tested against the local test double only.
- **Partial refund in percent (0.30.0):** in the case's "Ergebnis", with "Erstattet"/"Teilweise erstattet", the buttons "25 %" and "50 %" and a free percent field fill the refunded amount with that share of the weclapp order total (rounded to the cent) and prefill the note ("25 % vom Bestellwert"); below 100 % the outcome becomes "Teilweise erstattet". The same row is in "Fall erledigen". Saved with "Speichern" as before.
- **Reply ready on opening, learning from sent replies (0.29.0):** every open customer request gets a neutral reply proposal on arrival (and a catch-up for open requests of the last 14 days), so the text is already in the reply field when someone opens the case; the decision buttons rewrite it, nothing is sent without a click. Switch per workspace ("Antwortvorschläge und Lernen"). With Claude each proposal costs one model call (typically 3 to 6 cents on Opus 5.5 at medium effort, more with customer photos). Every reply a person sends is kept per topic and decision, with the information whether the proposal was changed; up to three of these earlier replies go into later drafts of the same topic as examples (corrected ones first). Names, addresses, e-mail addresses, phone, order and parcel numbers, links and the signature are replaced before storing; facts still come only from the current order. The owner can delete what was learned. Tested against local test doubles only.
- **Refund list (0.14.0):** menu point "Erstattungen": every case with the outcome "Erstattet"/"Teilweise erstattet", every marketplace refund notice (e.g. Amazon "… Rückerstattung veranlasst") and cases added by hand, once per order (customer case and notice of the same order are one entry). Shows weclapp order number, marketplace order number, articles (returned ones when weclapp has a return), amount (typed in or read from the notice) and links to the cases. A person creates the credit note in weclapp and ticks the entry off (date, person, optional credit note number); filter open/done, open count in the menu. SupportX does not refund and does not write to weclapp.

Not yet: MCP server, refund/replacement workflows beyond the ones above, free-form automatic replies.

## Quick start (demo, no credentials)

Requires Node.js ≥ 22.12 and PostgreSQL 16 with a database `supportx` for user `supportx`/`supportx` (or set `DATABASE_URL`).

```bash
npm ci
npm run demo
```

Open http://localhost:3000 and sign in as `service@demo-haendler.example.invalid` / `demo-passwort-nur-lokal` (owner: `inhaber@…`). The demo starts local stand-ins for weclapp and Graph with **synthetic** data; the real adapters talk to them over HTTP. The UI shows a DEMO banner.

## Real setup

German guide: [docs/SETUP.de.md](docs/SETUP.de.md) (environment, first admin, weclapp read-only user, Entra app + Exchange RBAC scoping, routing rules, Claude, enabling replies). Configuration template: [.env.example](.env.example). Docker: `docker compose -f deploy/docker-compose.prod.yml --env-file .env up -d --build` (single-server production setup with Caddy, optional pull-based auto-updates, see the German guide).

| Command | Purpose |
| --- | --- |
| `npm run db:migrate` | Apply SQL migrations |
| `npm run admin:create -- --email … --workspace …` | First owner + workspace (`SUPPORTX_ADMIN_PASSWORD` env) |
| `npm run start:server` / `npm run start:worker` | Web/API and background worker (separate processes) |
| `npm run dev` | Server + worker with reload, Vite dev server on :5173 |
| `npm run typecheck` | `tsc` for server and web |
| `npm test` | Unit, adapter-contract, DB integration and API tests (needs `TEST_DATABASE_URL`, default `postgres://supportx:supportx@127.0.0.1:5432/supportx_test`) |

## Layout

```
apps/server   Fastify HTTP API, serves the built UI
apps/worker   job loop: mail sync, matching, drafts, outbox dispatch/reconcile
apps/web      React UI (Vite)
packages/core        contracts (MessageChannel, OrderProvider, AiProvider), references, routing, facts, draft checks
packages/connectors  Microsoft Graph mail, weclapp v2 (read-only), connector catalog
packages/ai          Claude provider, rules provider, prompt and proposal schema
packages/services    application services shared by API, worker and a future MCP server
packages/storage     config, PostgreSQL, migrations, secret encryption
packages/testing     test doubles and synthetic demo data
```

## Documentation

| File | Purpose |
| --- | --- |
| [Setup (German)](docs/SETUP.de.md) | Installation and account configuration |
| [Build brief (German)](docs/BUILD_PLAN.de.md) | Product scope and decisions |
| [Architecture](docs/ARCHITECTURE.md) | Identity, ingestion, evidence, policy, delivery, AI boundaries |
| [Phone hotline (German)](docs/TELEFON.de.md) | Voice agent setup: ElevenLabs tools, webhook, sipgate number |
| [Connectors](docs/CONNECTORS.md) | Implementation status, researched capabilities, account test gates |
| [Sources](docs/SOURCES.md) | Official references |
| [Roadmap](docs/ROADMAP.md) | Milestones |
| [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) | |

## Platform approach

weclapp is the only order-data source; there are no order imports from Shopify, Amazon, eBay, Kaufland or DocMorris. DocMorris, Amazon (Buyer-Seller relay) and Shopify enquiries arrive as email through Microsoft. eBay (Commerce Message API), Kaufland (tickets) and Shop Apotheke (Mirakl) are planned as native channels behind the same `MessageChannel` contract.

## License and self-hosting

GNU Affero General Public License v3.0 (AGPL-3.0-only), see [LICENSE](LICENSE), with the attribution term in [NOTICE](NOTICE). Copyright TradeX International AG, author Lars Orlamünde.

In short: anyone may use, change, run commercially and redistribute SupportX. In return:

- **Keep the attribution.** Every copy and every derived version keeps the copyright notice, the NOTICE file and the visible credit line in the user interface naming SupportX, ASEIO, TradeX International AG and Lars Orlamünde (AGPL section 7(b)).
- **Share your changes.** Whoever distributes a modified version, or lets other people use it over a network (for example a hosted support inbox), must offer them the complete source code of that version under the same license (AGPL section 13). Mark your changes.
- **Please send them back.** We ask that improvements come back as a pull request to [tradex-ag/SupportX](https://github.com/tradex-ag/SupportX), see [CONTRIBUTING.md](CONTRIBUTING.md). The license requires publishing changes, not sending them to us; the pull request is the way to get them into the original.

**Open core.** The directory `packages/ee/`, if it exists, holds SupportX Enterprise features under the [SupportX Commercial License](packages/ee/LICENSE): free for development and testing, production use needs a subscription with TradeX International AG. Today that directory holds no features; everything described above is AGPL. The AGPL core never depends on `packages/ee/`. Background and the proposal for what belongs there: [docs/LIZENZMODELL.de.md](docs/LIZENZMODELL.de.md).

Versions up to and including 0.9.1 were published under MIT; copies obtained under MIT keep those terms. The names „SupportX“ and „ASEIO“ and their logos are not covered by the license; forks please use their own name. Operators bring their own Microsoft tenant, weclapp account, AI provider key and hosting. The license does not grant platform access or waive platform terms. No proprietary application code or real customer records are included; demo data uses reserved `.invalid` domains.
