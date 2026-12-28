# #764F Plugins je Arbeitsbereich

Stand 25.12.2026. Auftrag Lars: die Funktionen, die SupportX im Vergleich zu
Resolvia fehlen, als zuschaltbare Plugins bauen, „gern mehr einbinden“, das
Rückgabeportal zuerst.

## Plugin-System (0.42.0, gebaut)

- Liste der Plugins im Code (`packages/core/plugins.ts`): Gruppe, Name, Satz,
  Status `available` oder `planned`, Voraussetzung.
- Tabelle `workspace_plugins`: eine Zeile je eingeschaltetem Plugin. Standard aus.
- Nur Inhaber schalten (`setPluginEnabled`), geplante Plugins lehnt der Server ab.
- Jedes Plugin prüft `pluginEnabled` auf dem Server, bevor es etwas tut.
  Ausschalten stoppt sofort, Einstellungen und Fälle bleiben.
- Reiter „Plugins“ in den Einstellungen, gruppiert nach Rückgaben, Kanäle, Anbindungen.

## Plugin 1: Rückgabeportal mit Umtausch (0.42.0, gebaut)

- Öffentliche Seite `/rueckgabe/<Zufallsschlüssel>`; „Neuen Link erzeugen“ macht den alten ungültig.
- Prüfung wie bei der Telefon-Hotline: Bestellnummer + PLZ oder Nachname aus der
  Warenwirtschaft; unbekannte Bestellung und falsche Angabe antworten gleich;
  höchstens 8 Fehlversuche je Client und Stunde, 60 je Arbeitsbereich.
- Wählbar: versendete minus zurückgegebene Stück, Set-Teile nur mit dem Set.
- Umtausch nur gegen denselben Artikel; Bestand aus der Warenwirtschaft beim
  erneuten Lesen, Anzeige nur „vorrätig / nicht vorrätig“, keine Reservierung.
- Ergebnis: ein Fall (Plattform „Rückgabeportal“) mit geprüften Fakten, Frist,
  Kundennachricht. Antwort als neue Mail an die Adresse aus der Warenwirtschaft,
  erst nach geprüftem Antwortweg „Rückgabeportal“.
- Nicht automatisch: Erstattung, Ersatzversand, Retourenlabel (Label im Fall per Klick).

## Reihenfolge der nächsten Plugins (Vorschlag)

1. **Gmail/IMAP-Postfächer** – gebaut in 0.43.0 (Lars „Ja passt“ 25.12.2026). Privates Gmail mit App-Passwort; Google Workspace braucht OAuth, noch nicht gebaut.
2. **Live-Chat** – gebaut in 0.44.0: eigenes Fenster per Script-Zeile, kein Fremdkonto. 0.45.0: Antwort zusätzlich per Mail, wenn der Besucher gegangen ist (Lars 28.12.2026 „dann bitte einbauen“). Offen: Dateien im Chat.
3. **WhatsApp Business** (Meta Cloud API), danach **Instagram** und **Facebook
   Messenger** (gleiche Meta-App, App-Prüfung bei Meta nötig).
4. **JTL** und **Xentral** als weitere Warenwirtschaft hinter `OrderProvider`
   (braucht ein Testkonto je System).
5. **Lexware Office**, **easybill** (Rechnungen/Gutschriften), **Klaviyo** (Kundenprofil).

Für jedes Plugin vor dem Bau: aktuelle offizielle API-Doku prüfen, Testkonto
klären; ohne Konto nur gegen Testdoubles und so gekennzeichnet.
