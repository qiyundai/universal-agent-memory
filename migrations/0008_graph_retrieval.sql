CREATE INDEX records_scoped_source_note ON records(space_id, connected_note_id, id)
WHERE connected_source_id IS NOT NULL;

CREATE INDEX relationships_replacement ON relationships(space_id, target_id, reviewed_at DESC, id DESC)
WHERE kind = 'supersedes' AND status = 'accepted';

CREATE VIEW notion_note_targets AS
SELECT r.id, r.space_id, r.connected_note_id
FROM records r JOIN note_sources s ON s.id = r.connected_source_id AND s.space_id = r.space_id
WHERE r.connected_source_id IS NOT NULL AND s.kind = 'notion';

DROP TRIGGER refresh_record_links;
CREATE TRIGGER refresh_record_links AFTER INSERT ON revisions BEGIN
    DELETE FROM note_links
    WHERE source_id = NEW.record_id AND target_path NOT IN (
        SELECT p.value FROM records r JOIN json_each(r.linked_paths) p WHERE r.id = NEW.record_id
    );
    INSERT INTO note_links (space_id, source_id, target_path, target_id)
    SELECT r.space_id, r.id, p.value, COALESCE(
        (SELECT target.id FROM records target WHERE target.space_id = r.space_id AND target.path = p.value AND target.id <> r.id),
        (SELECT target.id FROM notion_note_targets target
         WHERE p.value GLOB 'https://www.notion.so/*' AND target.space_id = r.space_id AND target.id <> r.id
           AND target.connected_note_id = substr(p.value, length('https://www.notion.so/') + 1)
         ORDER BY target.id LIMIT 1)
    )
    FROM records r JOIN json_each(r.linked_paths) p
    WHERE r.id = NEW.record_id
    ON CONFLICT (source_id, target_path) DO NOTHING;
    UPDATE note_links
    SET target_id = NEW.record_id
    WHERE target_id IS NULL AND source_id <> NEW.record_id
      AND space_id = (SELECT space_id FROM records WHERE id = NEW.record_id)
      AND (target_path = NEW.path OR target_path = (
        SELECT 'https://www.notion.so/' || connected_note_id FROM notion_note_targets WHERE id = NEW.record_id
      ));
END;

CREATE TRIGGER rebind_notion_links AFTER DELETE ON records
WHEN OLD.connected_source_id IS NOT NULL AND json_extract(OLD.connected_origin, '$.kind') = 'notion' BEGIN
    UPDATE note_links SET target_id = (
        SELECT target.id FROM notion_note_targets target
        WHERE target.space_id = OLD.space_id AND target.connected_note_id = OLD.connected_note_id
          AND target.id <> note_links.source_id
        ORDER BY target.id LIMIT 1
    )
    WHERE space_id = OLD.space_id AND target_id IS NULL
      AND target_path = 'https://www.notion.so/' || OLD.connected_note_id;
END;
