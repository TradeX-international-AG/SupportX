import { fmtDate } from "./api.ts";

export interface TabDigest {
  id: string;
  tab: "info" | "orders";
  writtenBy: "claude" | "rules";
  overview: string;
  groups: Array<{ title: string; summary: string; important: boolean; reason: string; cases: Array<{ id: string; subject: string }> }>;
  mailCount: number;
  closedCount: number;
  keptOpenCount: number;
  leftOver: number;
  createdAt: string;
}

/** Result of "Zusammenfassung erstellen und schließen": what was reported, what stayed open and why. */
export function TabDigestView({ digest, latest, onOpen }: { digest: TabDigest; latest: boolean; onOpen: (caseId: string) => void }) {
  const important = digest.groups.filter((g) => g.important);
  const rest = digest.groups.filter((g) => !g.important);
  const name = digest.tab === "info" ? "Werbung & Infos" : "Systemmails";
  return (
    <div className="tab-digest">
      <h2>Zusammenfassung {name}</h2>
      <p className="small muted">
        {latest ? "Gerade erstellt" : `Erstellt ${fmtDate(digest.createdAt)}`} · {digest.writtenBy === "claude" ? "von Claude" : "ohne KI, nach Betreff gruppiert"} ·{" "}
        {digest.mailCount} {digest.mailCount === 1 ? "Mail" : "Mails"}, {digest.closedCount} erledigt, {digest.keptOpenCount} offen gelassen
        {digest.leftOver > 0 ? ` · ${digest.leftOver} weitere warten auf die nächste Zusammenfassung` : ""}
      </p>
      <p>{digest.overview}</p>
      {important.length > 0 && (
        <section className="digest-important">
          <h3>Bitte ansehen ({important.reduce((n, g) => n + g.cases.length, 0)} offen gelassen)</h3>
          {important.map((g) => <DigestGroupView key={g.title + g.cases[0]?.id} group={g} onOpen={onOpen} />)}
        </section>
      )}
      {rest.length > 0 && (
        <section>
          <h3>Erledigt</h3>
          {rest.map((g) => <DigestGroupView key={g.title + g.cases[0]?.id} group={g} onOpen={onOpen} />)}
        </section>
      )}
    </div>
  );
}

function DigestGroupView({ group, onOpen }: { group: TabDigest["groups"][number]; onOpen: (caseId: string) => void }) {
  return (
    <div className={`digest-group${group.important ? " important" : ""}`}>
      <div><strong>{group.title}</strong> <span className="muted small">{group.cases.length} ×</span></div>
      <p className="small">{group.summary}</p>
      {group.important && group.reason && <p className="small warn-text">Wichtig: {group.reason}</p>}
      <details className="small">
        <summary>{group.cases.length === 1 ? "Mail ansehen" : `${group.cases.length} Mails ansehen`}</summary>
        <ul>{group.cases.map((c) => <li key={c.id}><button className="link" onClick={() => onOpen(c.id)}>{c.subject || "(ohne Betreff)"}</button></li>)}</ul>
      </details>
    </div>
  );
}
