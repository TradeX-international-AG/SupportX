-- "Erstattung/Storno als erledigt" is a hint now, not a send block (0.37.2).
-- Open drafts that were saved with the old block become sendable after confirming the hint.
UPDATE drafts
SET issues = (
  SELECT jsonb_agg(
    CASE WHEN i->>'code' = 'COMPLETED_ACTION_CLAIM'
      THEN i || jsonb_build_object('severity', 'warn', 'message', 'Der Text sagt, dass eine Erstattung, Ersatzlieferung, Stornierung oder Retoure erledigt ist. Bitte nur senden, wenn das wirklich passiert ist.')
      ELSE i END)
  FROM jsonb_array_elements(issues) AS i
)
WHERE issues @> '[{"code": "COMPLETED_ACTION_CLAIM"}]';
