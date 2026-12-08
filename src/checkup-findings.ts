const activeStatus = "('active', 'approved', 'proposed')"
const overdueKey = "'overdue:' || r.id || ':' || r.revision || ':' || due.review_on"
const issueIdSql = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4'
  || substr(hex(randomblob(2)), 2) || '-8' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`

export function automaticFindings(db: D1Database, sessionId: string, reporterId: string, now: string) {
  return [
    db.prepare(`
      UPDATE issues AS i SET status = 'resolved', closed_at = ?2, closed_by = ?3
      WHERE i.space_id = (SELECT space_id FROM checkups WHERE id = ?1)
        AND i.status IN ('open', 'deferred') AND i.finding_key IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM issue_record_revisions evidence
          LEFT JOIN records r ON r.id = evidence.record_id AND r.space_id = i.space_id
          LEFT JOIN record_review_dates due ON due.record_id = r.id
          WHERE evidence.issue_id = i.id AND (
            r.id IS NULL OR r.revision <> evidence.revision OR r.status NOT IN ${activeStatus}
            OR (i.origin = 'overdue_review' AND (${overdueKey}) IS NOT i.finding_key)
          )
        )
    `).bind(sessionId, now, reporterId),
    db.prepare(`
      WITH scope AS (SELECT space_id FROM checkups WHERE id = ?1),
      reviewable AS MATERIALIZED (
        SELECT r.id, r.revision, r.type, r.status,
               rtrim(replace(replace(r.markdown, char(13, 10), char(10)), char(13), char(10)), char(10)) AS body
        FROM records r JOIN scope USING (space_id) WHERE r.status IN ${activeStatus}
      ),
      duplicates AS (
        SELECT id, revision, first_value(id) OVER matching AS first_id,
               first_value(revision) OVER matching AS first_revision
        FROM reviewable WHERE trim(body, char(9) || char(10) || ' ') <> ''
        WINDOW matching AS (PARTITION BY type, status, body ORDER BY id)
      ),
      candidates AS (
        SELECT 'exact_duplicate' AS origin, 'duplicate' AS kind, json_array(first_id, id) AS record_ids,
               'These revisions have identical Markdown.' AS reason,
               'duplicate:' || first_id || ':' || first_revision || ':' || id || ':' || revision AS finding_key
        FROM duplicates WHERE id <> first_id
        UNION ALL
        SELECT 'overdue_review', 'stale', json_array(r.id),
               'The review date for this revision has arrived.', ${overdueKey}
        FROM reviewable r JOIN record_review_dates due ON due.record_id = r.id
        WHERE due.review_on <= date(?2)
      )
      INSERT INTO issues (id, space_id, origin, kind, record_ids, reason, finding_key, status, reported_at, reporter_id)
      SELECT ${issueIdSql}, scope.space_id, candidate.origin, candidate.kind, candidate.record_ids,
             candidate.reason, candidate.finding_key, 'open', ?2, ?3
      FROM scope CROSS JOIN candidates candidate WHERE NOT EXISTS (
        SELECT 1 FROM issues i WHERE i.space_id = scope.space_id AND i.finding_key = candidate.finding_key
      )
      ORDER BY candidate.origin, candidate.finding_key LIMIT 50
      ON CONFLICT DO NOTHING
    `).bind(sessionId, now, reporterId),
  ]
}

export type ReviewRevision = {
  record_id: string
  title: string | null
  revision: number
  current_revision: number | null
}

export const issueColumns = `i.id, i.kind, i.origin, i.record_ids, i.reason, i.status, i.reported_at, (
  SELECT json_group_array(json_object(
    'record_id', evidence.record_id, 'title', v.title, 'revision', evidence.revision, 'current_revision', r.revision
  ) ORDER BY evidence.record_id)
  FROM issue_record_revisions evidence
  JOIN records r ON r.id = evidence.record_id AND r.space_id = i.space_id
  JOIN revisions v ON v.record_id = r.id AND v.revision = evidence.revision
  WHERE evidence.issue_id = i.id
) AS affected_revisions`

export type StoredIssue = {
  id: string
  kind: string
  origin: string
  record_ids: string
  reason: string
  status: string
  reported_at: string
  affected_revisions: string
}

export function reviewIssue(row: StoredIssue) {
  return {
    ...row,
    record_ids: JSON.parse(row.record_ids) as string[],
    affected_revisions: JSON.parse(row.affected_revisions) as ReviewRevision[],
  }
}

export function recentOutcomes(db: D1Database, spaceId: string, sessionId: string | null = null) {
  return db.prepare(`
    SELECT o.id, o.summary, o.completed_at, json_array_length(o.examined_sequences) AS examined,
           (
             SELECT json_group_array(json_object(
               'record_id', j.record_id, 'title', v.title, 'revision', j.revision, 'current_revision', r.revision
             ) ORDER BY j.sequence)
             FROM json_each(o.examined_sequences) item
             JOIN changes j ON j.sequence = item.value AND j.space_id = c.space_id
             LEFT JOIN records r ON r.id = j.record_id AND r.space_id = c.space_id
             LEFT JOIN revisions v ON v.record_id = r.id AND v.revision = j.revision
           ) AS examined_revisions,
           (
             SELECT json_group_array(json_object(
               'issue_id', i.id, 'status', json_extract(item.value, '$.status'), 'kind', i.kind, 'reason', i.reason
             ))
             FROM json_each(o.issue_outcomes) item
             JOIN issues i ON i.id = json_extract(item.value, '$.issue_id') AND i.space_id = c.space_id
           ) AS issue_outcomes
    FROM checkup_outcomes o JOIN checkups c ON c.id = o.checkup_id
    WHERE c.space_id = ?1 AND (?2 IS NULL OR c.id = ?2)
    ORDER BY o.completed_at DESC, o.id LIMIT 10
  `).bind(spaceId, sessionId)
}

export type StoredOutcome = {
  id: string
  summary: string
  completed_at: string
  examined: number
  examined_revisions: string
  issue_outcomes: string
}

export function reviewOutcome(row: StoredOutcome) {
  return {
    ...row,
    examined_revisions: JSON.parse(row.examined_revisions) as ReviewRevision[],
    issue_outcomes: JSON.parse(row.issue_outcomes) as { issue_id: string; status: string; kind: string; reason: string }[],
  }
}
