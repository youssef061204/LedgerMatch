-- Support for a public demo: expired workspaces can be removed whole, requests are
-- counted per visitor, and the worker reports that it is alive.
CREATE TABLE request_counts (bucket text NOT NULL, client text NOT NULL, window_start timestamptz NOT NULL, count integer NOT NULL, PRIMARY KEY(bucket,client,window_start));
CREATE INDEX request_counts_window ON request_counts(window_start);
CREATE TABLE worker_heartbeats (id uuid PRIMARY KEY, started_at timestamptz NOT NULL DEFAULT now(), seen_at timestamptz NOT NULL DEFAULT now());

-- Evidence stays immutable inside a workspace. The only permitted delete is purge_workspace
-- removing every record of a workspace that nobody can open any more.
CREATE OR REPLACE FUNCTION reject_evidence_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' AND current_setting('ledgermatch.purging',true)=OLD.workspace_id::text
    AND NOT EXISTS (SELECT 1 FROM sessions WHERE workspace_id=OLD.workspace_id AND expires_at>now()) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Historical evidence cannot be changed or deleted';
END $$;

CREATE FUNCTION purge_workspace(target uuid) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE people uuid[];
BEGIN
  PERFORM 1 FROM workspaces WHERE id=target FOR UPDATE;
  IF NOT FOUND
    OR EXISTS (SELECT 1 FROM sessions WHERE workspace_id=target AND expires_at>now())
    OR EXISTS (SELECT 1 FROM runs WHERE workspace_id=target AND status IN ('queued','running')) THEN
    RETURN false;
  END IF;
  SELECT array_agg(principal_id) INTO people FROM memberships WHERE workspace_id=target;
  PERFORM set_config('ledgermatch.purging',target::text,true);
  DELETE FROM decisions WHERE workspace_id=target;
  DELETE FROM allocations WHERE workspace_id=target;
  DELETE FROM audit_events WHERE workspace_id=target;
  DELETE FROM payments WHERE workspace_id=target;
  DELETE FROM invoices WHERE workspace_id=target;
  DELETE FROM import_rows WHERE import_id IN (SELECT id FROM imports WHERE workspace_id=target);
  DELETE FROM imports WHERE workspace_id=target;
  DELETE FROM runs WHERE workspace_id=target;
  DELETE FROM sessions WHERE workspace_id=target;
  DELETE FROM memberships WHERE workspace_id=target;
  DELETE FROM principals p WHERE p.id=ANY(people) AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.principal_id=p.id);
  DELETE FROM workspaces WHERE id=target;
  PERFORM set_config('ledgermatch.purging','',true);
  RETURN true;
END $$;
