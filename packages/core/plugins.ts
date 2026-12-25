/**
 * Plugins (#764F): extra functions an owner switches on per workspace. Pure list,
 * shared by API, worker and UI. A plugin is off until an owner switches it on; its
 * settings and data stay when it is switched off again, it just stops working.
 *
 * "planned" plugins are listed so merchants see what is coming, but cannot be
 * switched on: the server refuses them. A plugin becomes "available" only once its
 * code, tests and setup text exist. Nothing here claims a live account test.
 */

export type PluginGroup = "returns" | "channels" | "systems";
export type PluginStatus = "available" | "planned";

export interface PluginInfo {
  id: string;
  group: PluginGroup;
  name: string;
  /** One line: what the merchant gets. */
  summary: string;
  status: PluginStatus;
  /** What it needs before it works (shown on the card). */
  needs?: string;
}

export const PLUGIN_GROUP_NAMES: Readonly<Record<PluginGroup, string>> = {
  returns: "Rückgaben und Umtausch",
  channels: "Weitere Kanäle",
  systems: "Weitere Anbindungen",
};

export const PLUGINS: ReadonlyArray<PluginInfo> = [
  {
    id: "return_portal",
    group: "returns",
    name: "Rückgabeportal mit Umtausch",
    summary: "Kunden melden Rücksendung oder Umtausch selbst an: Bestellnummer und Postleitzahl, Artikel wählen, Grund nennen. Beim Umtausch prüft SupportX den Bestand in der Warenwirtschaft. Jede Anmeldung wird ein Fall im Posteingang, das DHL-Retourenlabel erstellt ihr dort per Klick.",
    status: "available",
    needs: "Verbundene Warenwirtschaft (weclapp oder plentymarkets) und ein Postfach für Antworten.",
  },
  {
    id: "live_chat",
    group: "channels",
    name: "Live-Chat auf der Website",
    summary: "Chat-Fenster für den Shop, eingebunden mit einer Zeile. Jedes Gespräch wird ein Fall im Posteingang; freigegebene Antworten erscheinen im Fenster. Kein fremdes Konto nötig.",
    status: "available",
    needs: "Zugriff auf den Shop-Code (eine Script-Zeile einfügen). Besucher sehen Antworten nur, solange sie die Seite offen haben oder wiederkommen; eine Benachrichtigung per Mail gibt es noch nicht.",
  },
  { id: "whatsapp", group: "channels", name: "WhatsApp Business", summary: "WhatsApp-Nachrichten über die offizielle WhatsApp Business Platform (Meta Cloud API).", status: "planned", needs: "Meta-Geschäftskonto und verifizierte Nummer." },
  { id: "instagram", group: "channels", name: "Instagram-Direktnachrichten", summary: "Direktnachrichten des Instagram-Geschäftskontos über die Meta-API.", status: "planned", needs: "Instagram-Geschäftskonto, verknüpft mit einer Facebook-Seite." },
  { id: "facebook", group: "channels", name: "Facebook Messenger", summary: "Nachrichten an die Facebook-Seite über die Meta-API.", status: "planned", needs: "Facebook-Seite mit Admin-Zugang." },
  {
    id: "imap_mail",
    group: "channels",
    name: "IMAP-Postfächer (auch Gmail)",
    summary: "Weitere Postfächer neben Microsoft über IMAP und SMTP: Hosting-Postfächer (z. B. IONOS, Strato, all-inkl), GMX/Web.de und private Gmail-Konten mit App-Passwort. Mails werden Fälle wie beim Microsoft-Postfach, Antworten gehen per SMTP raus.",
    status: "available",
    needs: "IMAP- und SMTP-Zugang des Postfachs. Google-Workspace-Konten nehmen seit Mai 2025 kein Passwort mehr an; dafür ist eine Google-Anmeldung (OAuth) nötig, die noch nicht gebaut ist.",
  },
  { id: "jtl", group: "systems", name: "JTL-Wawi", summary: "Aufträge, Lieferungen und Bestand aus JTL als dritte Warenwirtschaft.", status: "planned" },
  { id: "xentral", group: "systems", name: "Xentral", summary: "Aufträge, Lieferungen und Bestand aus Xentral.", status: "planned" },
  { id: "lexware", group: "systems", name: "Lexware Office", summary: "Rechnungen und Gutschriften aus Lexware Office (früher lexoffice).", status: "planned" },
  { id: "easybill", group: "systems", name: "easybill", summary: "Rechnungen und Gutschriften aus easybill.", status: "planned" },
  { id: "klaviyo", group: "systems", name: "Klaviyo", summary: "Kundenprofil und letzte Kampagnen aus Klaviyo im Fall.", status: "planned" },
];

export type PluginId = (typeof PLUGINS)[number]["id"];

export function pluginInfo(id: string): PluginInfo | null {
  return PLUGINS.find((p) => p.id === id) ?? null;
}

/** May an owner switch this plugin on? Only known, available plugins. */
export function canEnablePlugin(id: string): boolean {
  return pluginInfo(id)?.status === "available";
}
