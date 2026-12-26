-- One payment may settle several invoices. A group holds the decision; its lines say how
-- much goes to each invoice. Cents are conserved by the database, not by application code:
--   lines are written first, then their group, and the group is refused unless
--   sum(lines) = allocated  and  allocated + credit = the payment.
-- Once its group exists, no line can be added, changed or reversed on its own.
CREATE TABLE allocation_groups (
  id uuid PRIMARY KEY,
  -- The payment's own key already ties a group to a workspace that exists.
  workspace_id uuid NOT NULL,
  payment_id text NOT NULL,
  payment_amount bigint NOT NULL CHECK(payment_amount>0),
  allocated bigint NOT NULL CHECK(allocated>0),
  credit bigint NOT NULL DEFAULT 0 CHECK(credit>=0),
  line_count integer NOT NULL CHECK(line_count BETWEEN 1 AND 20),
  source text NOT NULL CHECK(source IN ('automatic','manual')),
  rule_version text,
  explanation text NOT NULL,
  run_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  reversed_at timestamptz,
  reversal_note text,
  UNIQUE(workspace_id,id),
  FOREIGN KEY(workspace_id,payment_id) REFERENCES payments(workspace_id,id),
  FOREIGN KEY(workspace_id,run_id) REFERENCES runs(workspace_id,id),
  CONSTRAINT group_conserves_cents CHECK(allocated+credit=payment_amount),
  CONSTRAINT credit_needs_a_person CHECK(credit=0 OR source='manual'),
  CONSTRAINT group_reversal_explanation CHECK((reversed_at IS NULL AND reversal_note IS NULL) OR (reversed_at IS NOT NULL AND reversal_note IS NOT NULL AND length(trim(reversal_note))>0))
);

-- Every earlier allocation, reversed or not, becomes a group with one line and the same id.
ALTER TABLE allocations ADD COLUMN group_id uuid;
ALTER TABLE allocations DISABLE TRIGGER allocation_guard;
UPDATE allocations SET group_id=id;
ALTER TABLE allocations ENABLE TRIGGER allocation_guard;
INSERT INTO allocation_groups(id,workspace_id,payment_id,payment_amount,allocated,line_count,source,rule_version,explanation,run_id,created_at,reversed_at,reversal_note)
  SELECT a.id,a.workspace_id,a.payment_id,p.amount,a.amount,1,a.source,a.rule_version,a.explanation,a.run_id,a.created_at,a.reversed_at,a.reversal_note
  FROM allocations a JOIN payments p ON p.workspace_id=a.workspace_id AND p.id=a.payment_id;
ALTER TABLE allocations ALTER COLUMN group_id SET NOT NULL;
ALTER TABLE allocations ADD CONSTRAINT allocations_group_fk FOREIGN KEY(workspace_id,group_id) REFERENCES allocation_groups(workspace_id,id) DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX one_active_group ON allocation_groups(workspace_id,payment_id) WHERE reversed_at IS NULL;
DROP INDEX one_active_payment_allocation;
CREATE UNIQUE INDEX one_active_line ON allocations(workspace_id,payment_id,invoice_id) WHERE reversed_at IS NULL;
CREATE INDEX allocation_lines ON allocations(group_id);

ALTER TABLE decisions ADD COLUMN group_id uuid;
ALTER TABLE decisions ADD CONSTRAINT decisions_group_fk FOREIGN KEY(workspace_id,group_id) REFERENCES allocation_groups(workspace_id,id);

-- Lines are checked a statement at a time, so 1,000 allocations cost one pass and not 1,000.
-- The workspace lock comes first: the query after it sees everything committed before it.
CREATE FUNCTION check_new_allocations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid; bad text;
BEGIN
  FOR target IN SELECT DISTINCT workspace_id FROM added ORDER BY 1 LOOP
    PERFORM 1 FROM workspaces WHERE id=target FOR UPDATE;
  END LOOP;
  IF EXISTS (SELECT 1 FROM added n JOIN allocation_groups g ON g.id=n.group_id) THEN RAISE EXCEPTION 'This allocation is already complete'; END IF;
  SELECT n.payment_id INTO bad FROM added n
    LEFT JOIN invoices i ON i.workspace_id=n.workspace_id AND i.id=n.invoice_id
    LEFT JOIN payments p ON p.workspace_id=n.workspace_id AND p.id=n.payment_id
    WHERE i.id IS NULL OR p.id IS NULL OR n.reversed_at IS NOT NULL OR i.currency<>p.currency OR n.amount>p.amount OR (p.customer_id IS NOT NULL AND p.customer_id<>i.customer_id) LIMIT 1;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Allocation violates workspace, currency, customer or payment amount constraint'; END IF;
  SELECT t.invoice_id INTO bad FROM (SELECT DISTINCT workspace_id,invoice_id FROM added) t
    JOIN invoices i ON i.workspace_id=t.workspace_id AND i.id=t.invoice_id
    CROSS JOIN LATERAL (SELECT sum(a.amount) AS total FROM allocations a WHERE a.workspace_id=t.workspace_id AND a.invoice_id=t.invoice_id AND a.reversed_at IS NULL) x
    WHERE x.total>i.amount LIMIT 1;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Allocation exceeds invoice outstanding balance'; END IF;
  RETURN NULL;
END $$;
DROP TRIGGER allocation_guard ON allocations;
CREATE OR REPLACE FUNCTION guard_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.reversed_at IS NOT NULL OR NEW.reversed_at IS NULL OR (to_jsonb(NEW)-'reversed_at'-'reversal_note') IS DISTINCT FROM (to_jsonb(OLD)-'reversed_at'-'reversal_note') THEN
    RAISE EXCEPTION 'Allocation evidence is immutable; only a first reversal is allowed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM allocation_groups WHERE id=NEW.group_id AND reversed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Reverse the whole allocation, not one of its lines';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER allocation_guard BEFORE UPDATE ON allocations FOR EACH ROW EXECUTE FUNCTION guard_allocation();
CREATE TRIGGER allocation_check AFTER INSERT ON allocations REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION check_new_allocations();

CREATE FUNCTION seal_allocation_groups() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bad uuid;
BEGIN
  SELECT g.id INTO bad FROM added g
    JOIN payments p ON p.workspace_id=g.workspace_id AND p.id=g.payment_id
    LEFT JOIN (SELECT a.group_id,count(*) AS n,sum(a.amount) AS amount,bool_and(a.workspace_id=x.workspace_id AND a.payment_id=x.payment_id AND a.source=x.source AND a.reversed_at IS NULL) AS consistent FROM added x JOIN allocations a ON a.group_id=x.id GROUP BY a.group_id) l ON l.group_id=g.id
    WHERE g.reversed_at IS NOT NULL OR p.amount<>g.payment_amount OR l.n IS DISTINCT FROM g.line_count OR l.amount IS DISTINCT FROM g.allocated OR l.consistent IS NOT TRUE LIMIT 1;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Allocation % does not account for every cent of its payment',bad; END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER allocation_group_seal AFTER INSERT ON allocation_groups REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION seal_allocation_groups();

CREATE FUNCTION guard_allocation_group() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.reversed_at IS NOT NULL OR NEW.reversed_at IS NULL OR (to_jsonb(NEW)-'reversed_at'-'reversal_note') IS DISTINCT FROM (to_jsonb(OLD)-'reversed_at'-'reversal_note') THEN
    RAISE EXCEPTION 'Allocation evidence is immutable; only a first reversal is allowed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER allocation_group_guard BEFORE UPDATE ON allocation_groups FOR EACH ROW EXECUTE FUNCTION guard_allocation_group();
CREATE FUNCTION reverse_allocation_lines() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE allocations SET reversed_at=NEW.reversed_at,reversal_note=NEW.reversal_note WHERE group_id=NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER allocation_group_reversal AFTER UPDATE ON allocation_groups FOR EACH ROW EXECUTE FUNCTION reverse_allocation_lines();
CREATE TRIGGER allocation_group_no_delete BEFORE DELETE ON allocation_groups FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

CREATE OR REPLACE FUNCTION purge_workspace(target uuid) RETURNS boolean LANGUAGE plpgsql AS $$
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
  DELETE FROM allocation_groups WHERE workspace_id=target;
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
