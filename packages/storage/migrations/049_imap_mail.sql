-- Plugin "IMAP-Postfächer" (#764F): mailboxes over IMAP/SMTP next to Microsoft.
-- Password encrypted in secrets (purpose imap_password), never returned.
ALTER TABLE channel_connections DROP CONSTRAINT channel_connections_kind_check;
ALTER TABLE channel_connections ADD CONSTRAINT channel_connections_kind_check
  CHECK (kind IN ('microsoft_graph', 'ebay_messages', 'kaufland_tickets', 'mirakl_inbox', 'imap_mail'));
