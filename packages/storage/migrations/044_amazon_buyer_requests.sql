-- Amazon buyer messages (<id>@marketplace.amazon.<tld>) carry Amazon's List-Unsubscribe
-- and Feedback-ID headers. Without an order number in the text ("Ist da Alkohol drin?"
-- with only an ASIN) they were filed under "Werbung & Infos". Amazon's notice "Kunde möchte
-- Bestellung … stornieren" from the bare amazon.<tld> sender was filed as a system mail.
-- Both are requests (core/category.ts). Sort existing cases like new mails are sorted now:
-- only automatic decisions, never a person's.
WITH first_in AS (
  SELECT c.id, c.workspace_id, c.status, m.from_address, coalesce(m.subject, c.subject, '') AS subject
    FROM conversations c
    JOIN LATERAL (SELECT from_address, subject FROM messages WHERE conversation_id = c.id AND direction = 'inbound' ORDER BY received_at LIMIT 1) m ON true
   WHERE c.category_source = 'auto'
     AND c.category IN ('info', 'system')
), wrong AS (
  SELECT id, workspace_id, status,
         CASE WHEN lower(from_address) ~ '@marketplace\.amazon\.[a-z.]+$' THEN 'Käufernachricht über Amazon' ELSE 'Stornierungswunsch des Käufers' END AS reason
    FROM first_in f
   WHERE (lower(from_address) ~ '@marketplace\.amazon\.[a-z.]+$'
          AND (SELECT category_reason FROM conversations WHERE id = f.id) IS DISTINCT FROM 'Kopie einer eigenen Nachricht an den Käufer')
      OR (lower(from_address) ~ '@amazon\.[a-z.]+$'
          AND subject ~* 'möchte (die |seine |ihre )?bestellung [[:alnum:]-]* ?stornieren|stornierungsanfrage|cancellation request')
), sorted AS (
  UPDATE conversations c
     SET category = 'support', category_source = 'auto', category_reason = wrong.reason,
         -- Closed only by "Alle erledigt" / the tab summary, never answered: open again.
         status = CASE WHEN c.status = 'closed'
                        AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.conversation_id = c.id AND o.direction = 'outbound')
                        AND (SELECT a.details ? 'bulk' FROM audit_events a
                              WHERE a.workspace_id = c.workspace_id AND a.target_type = 'conversation' AND a.target_id = c.id::text AND a.action = 'conversation.status'
                              ORDER BY a.created_at DESC LIMIT 1) IS TRUE
                       THEN 'open' ELSE c.status END,
         updated_at = now()
    FROM wrong
   WHERE c.id = wrong.id
  RETURNING c.id, c.workspace_id, c.status
)
-- Order lookup, topic and reply draft for every request that is open now.
INSERT INTO jobs (workspace_id, type, payload, dedupe_key)
SELECT workspace_id, 'case.enrich', jsonb_build_object('conversationId', id), 'case.enrich:' || id::text
  FROM sorted WHERE status = 'open'
ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running') DO NOTHING;
