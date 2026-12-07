CREATE TRIGGER remove_vault_data BEFORE DELETE ON vaults BEGIN
    DELETE FROM owner_invites WHERE email = lower(OLD.owner_email);
    DELETE FROM checkup_outcomes WHERE checkup_id IN (
        SELECT c.id FROM checkups c JOIN spaces s ON s.id = c.space_id WHERE s.vault_id = OLD.id
    );
    DELETE FROM reviewed_changes WHERE checkup_id IN (
        SELECT c.id FROM checkups c JOIN spaces s ON s.id = c.space_id WHERE s.vault_id = OLD.id
    );
    DELETE FROM checkups WHERE space_id IN (SELECT id FROM spaces WHERE vault_id = OLD.id);
    DELETE FROM issues WHERE space_id IN (SELECT id FROM spaces WHERE vault_id = OLD.id);
    DELETE FROM changes WHERE space_id IN (SELECT id FROM spaces WHERE vault_id = OLD.id);
    DELETE FROM records WHERE space_id IN (SELECT id FROM spaces WHERE vault_id = OLD.id);
    DELETE FROM note_sources WHERE space_id IN (SELECT id FROM spaces WHERE vault_id = OLD.id);
    DELETE FROM review_preferences WHERE space_id IN (SELECT id FROM spaces WHERE vault_id = OLD.id);
    DELETE FROM record_removals WHERE space_id IN (SELECT id FROM spaces WHERE vault_id = OLD.id);
    DELETE FROM connection_spaces WHERE vault_id = OLD.id;
    DELETE FROM spaces WHERE vault_id = OLD.id;
    DELETE FROM connections WHERE vault_id = OLD.id;
END;
