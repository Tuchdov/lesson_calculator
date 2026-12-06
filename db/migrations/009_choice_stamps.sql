-- One counter per owner for the choice conflict stamp: it equals the number of
-- operation and conflict rows (the earlier COUNT-based stamp), so stamps keep
-- increasing across the upgrade, and reading it is one primary-key lookup.
CREATE TABLE invoice_choice_stamps (
  owner_id TEXT PRIMARY KEY,
  stamp INTEGER NOT NULL
);
INSERT INTO invoice_choice_stamps(owner_id,stamp)
SELECT owner_id,COUNT(*) FROM (
  SELECT owner_id FROM invoice_choice_operations UNION ALL SELECT owner_id FROM invoice_choice_conflicts
) GROUP BY owner_id;
CREATE TRIGGER choice_operation_stamp AFTER INSERT ON invoice_choice_operations BEGIN
  INSERT INTO invoice_choice_stamps(owner_id,stamp) VALUES(NEW.owner_id,1)
  ON CONFLICT(owner_id) DO UPDATE SET stamp=stamp+1;
END;
CREATE TRIGGER choice_conflict_stamp AFTER INSERT ON invoice_choice_conflicts BEGIN
  INSERT INTO invoice_choice_stamps(owner_id,stamp) VALUES(NEW.owner_id,1)
  ON CONFLICT(owner_id) DO UPDATE SET stamp=stamp+1;
END;
