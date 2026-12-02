-- 0.33.0: system mails get their own category next to advertising ("Werbung & Infos").
-- Order notifications, sync/import errors of connected systems, bounces and marketplace
-- notices to the seller: no reply draft, no deadline, own tab "Systemmails".
ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_category_check;
ALTER TABLE conversations ADD CONSTRAINT conversations_category_check CHECK (category IN ('support','info','system'));
ALTER TABLE category_rules DROP CONSTRAINT IF EXISTS category_rules_category_check;
ALTER TABLE category_rules ADD CONSTRAINT category_rules_category_check CHECK (category IN ('support','info','system'));

-- Subject rules an operator saved as "Werbung/Info" for order notifications or sync errors
-- ("Neuer Auftrag auf dem … Marktplatz: *", "Fehler bei … Synchronisation") are system rules.
UPDATE category_rules SET category = 'system'
 WHERE category = 'info' AND match_type = 'subject_pattern'
   AND (pattern ~* '(neue[rs]?\s+(auftrag|bestellung)|(auftrag|bestellung)\s+(erhalten|eingegangen)|new\s+order|order\s+received|you\s+(have\s+)?sold|you.ve\s+sold|(artikel|bestellung)\s+(wurde\s+)?verkauft|bestellung\s+#?\S*\s*aufgegeben|order\s+#?\S*\s*placed)' OR pattern ~* '((fehler|error|fehlgeschlagen|failed|failure|warnung|warning|störung).{0,60}(synchroni|sync|abgleich|import|export|schnittstelle|cron|feed|upload|übertragung|übermittlung)|(synchroni[a-zäöü]*|sync|abgleich|import|export|schnittstelle|feed|upload|übertragung|übermittlung).{0,60}(fehler|error|fehlgeschlagen|failed|failure|abgebrochen))');

-- Cases filed as information that are system mails: what the inbox already showed under
-- "Auftragsbenachrichtigungen", plus sync and import errors.
UPDATE conversations c SET category = 'system', updated_at = now()
 WHERE c.category = 'info'
   AND (c.category_reason IS NOT DISTINCT FROM 'Systemmeldung des Marktplatzes'
        OR coalesce(c.subject, '') ~* '(neue[rs]?\s+(auftrag|bestellung)|(auftrag|bestellung)\s+(erhalten|eingegangen)|new\s+order|order\s+received|you\s+(have\s+)?sold|you.ve\s+sold|(artikel|bestellung)\s+(wurde\s+)?verkauft|bestellung\s+#?\S*\s*aufgegeben|order\s+#?\S*\s*placed)'
        OR coalesce(c.subject, '') ~* '((fehler|error|fehlgeschlagen|failed|failure|warnung|warning|störung).{0,60}(synchroni|sync|abgleich|import|export|schnittstelle|cron|feed|upload|übertragung|übermittlung)|(synchroni[a-zäöü]*|sync|abgleich|import|export|schnittstelle|feed|upload|übertragung|übermittlung).{0,60}(fehler|error|fehlgeschlagen|failed|failure|abgebrochen))');

-- Sync and import errors that were filed automatically as customer requests and never answered.
WITH sorted AS (
  UPDATE conversations c SET category = 'system', category_source = 'auto', category_reason = 'Fehlermeldung eines Systems', updated_at = now()
   WHERE c.category = 'support' AND c.category_source = 'auto'
     AND coalesce(c.subject, '') ~* '((fehler|error|fehlgeschlagen|failed|failure|warnung|warning|störung).{0,60}(synchroni|sync|abgleich|import|export|schnittstelle|cron|feed|upload|übertragung|übermittlung)|(synchroni[a-zäöü]*|sync|abgleich|import|export|schnittstelle|feed|upload|übertragung|übermittlung).{0,60}(fehler|error|fehlgeschlagen|failed|failure|abgebrochen))'
     AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.workspace_id = c.workspace_id AND o.conversation_id = c.id)
  RETURNING c.id, c.workspace_id
), drafts_closed AS (
  UPDATE drafts d SET status = 'superseded', updated_at = now()
    FROM sorted WHERE d.workspace_id = sorted.workspace_id AND d.conversation_id = sorted.id AND d.status IN ('proposed','edited')
  RETURNING d.id
)
UPDATE approvals a SET invalidated_at = now(), invalidation_reason = 'als Systemmail aussortiert'
  FROM sorted WHERE a.workspace_id = sorted.workspace_id AND a.conversation_id = sorted.id AND a.invalidated_at IS NULL;
