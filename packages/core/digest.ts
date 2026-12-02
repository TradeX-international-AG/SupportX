import type { Digest, DigestGroup, DigestInput } from "./contracts.ts";
import { isBounceSubject, isSystemErrorSubject } from "./order-notice.ts";
import { normalizeSubject, subjectPattern } from "./subject-pattern.ts";

/**
 * "Zusammenfassung erstellen und schließen" in "Werbung & Infos" and "Systemmails":
 * one overview of everything reported, and what needs a person stays open.
 * Claude writes the overview when available; without it these rules group by
 * subject pattern and flag what looks like it needs attention.
 */

/** Words that mean someone has to act: account warnings, deadlines, blocked listings, payment reminders. */
const NEEDS_ACTION = /(frist|deadline|gesperrt|sperrung|suspend|deaktiviert|deactivat|kündigung|mahnung|zahlungserinnerung|payment reminder|abgelehnt|rejected|verstoß|violation|handlungsbedarf|action required|aktion erforderlich|dringend|urgent|letzte erinnerung|final notice|überfällig|overdue)/i;

export function needsActionText(text: string): boolean {
  return NEEDS_ACTION.test(text);
}

/** Model-free overview: one group per subject pattern, important when it reports an error, a bounce or asks to act. */
export function ruleDigest(input: DigestInput): Digest {
  const groups = new Map<string, DigestGroup & { senders: Set<string> }>();
  for (const m of input.mails) {
    const key = subjectPattern(m.subject || "(ohne Betreff)") || "(ohne Betreff)";
    let g = groups.get(key);
    if (!g) {
      g = { title: normalizeSubject(m.subject || "(ohne Betreff)").slice(0, 120), summary: "", important: false, reason: "", refs: [], senders: new Set() };
      groups.set(key, g);
    }
    g.refs.push(m.ref);
    // Different subjects in one group: the pattern ("Neuer Auftrag … Marktplatz: *") names them all.
    if (normalizeSubject(m.subject || "(ohne Betreff)").slice(0, 120) !== g.title) g.title = key.slice(0, 120);
    g.senders.add(m.from.slice(m.from.lastIndexOf("@") + 1));
    if (!g.important) {
      if (isSystemErrorSubject(m.subject)) { g.important = true; g.reason = "Fehlermeldung eines angebundenen Systems"; }
      else if (isBounceSubject(m.subject)) { g.important = true; g.reason = "Mail konnte nicht zugestellt werden"; }
      else if (needsActionText(`${m.subject}\n${m.text}`)) { g.important = true; g.reason = "Fordert zum Handeln auf oder nennt eine Frist"; }
    }
  }
  const list = [...groups.values()].map(({ senders, ...g }) => ({
    ...g,
    summary: `${g.refs.length} ${g.refs.length === 1 ? "Mail" : "Mails"} von ${[...senders].slice(0, 3).join(", ")}.`,
  }));
  list.sort((a, b) => Number(b.important) - Number(a.important) || b.refs.length - a.refs.length);
  const important = list.filter((g) => g.important).reduce((n, g) => n + g.refs.length, 0);
  const total = input.mails.length;
  const overview = `${total} ${total === 1 ? "Mail" : "Mails"} in ${list.length} ${list.length === 1 ? "Gruppe" : "Gruppen"}.`
    + (important ? ` ${important} davon sehen nach Handlungsbedarf aus und bleiben offen.` : " Nichts davon sieht nach Handlungsbedarf aus.");
  return { overview, groups: list };
}

/**
 * Keeps a provider's answer honest: only refs that were sent, each mail in exactly one
 * group, mails the model forgot get their own group and stay open (better one look too many).
 */
export function cleanDigest(input: DigestInput, digest: Digest): Digest {
  const known = new Set(input.mails.map((m) => m.ref));
  const seen = new Set<string>();
  const groups: DigestGroup[] = [];
  for (const g of digest.groups) {
    const refs = g.refs.filter((r) => known.has(r) && !seen.has(r));
    refs.forEach((r) => seen.add(r));
    if (refs.length) groups.push({ title: g.title.slice(0, 200), summary: g.summary.slice(0, 1000), important: g.important, reason: g.important ? g.reason.slice(0, 300) : "", refs });
  }
  const missing = input.mails.filter((m) => !seen.has(m.ref)).map((m) => m.ref);
  if (missing.length) groups.push({ title: "Nicht zugeordnet", summary: "Diese Mails hat die Zusammenfassung nicht erfasst. Bitte selbst ansehen.", important: true, reason: "Nicht zusammengefasst", refs: missing });
  return { overview: digest.overview.slice(0, 2000), groups };
}
