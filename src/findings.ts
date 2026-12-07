import type { ReviewMetadata } from './contracts'

export type ReviewCounts = { pending: number; new_records: number; updated_records: number; overdue_reviews: number }

export function encodeReviewMetadata(value: ReviewMetadata | undefined) {
  return JSON.stringify(value ?? {}, (_key, part: unknown) => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return part
    const object = part as Record<string, unknown>
    return Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]))
  })
}

export function reviewCounts(db: D1Database, spaceId: string, through: number | null = null) {
  return db.prepare(`
    WITH pending AS (
      SELECT j.record_id, count(*) AS changes, max(j.kind = 'created') AS created, max(j.kind = 'updated') AS updated
      FROM changes j LEFT JOIN reviewed_changes examined ON examined.sequence = j.sequence
      WHERE j.space_id = ?1 AND (?2 IS NULL OR j.sequence <= ?2) AND examined.sequence IS NULL
      GROUP BY j.record_id
    )
    SELECT coalesce(sum(changes), 0) AS pending, coalesce(sum(created), 0) AS new_records,
           coalesce(sum(updated AND NOT created), 0) AS updated_records,
           (SELECT count(*) FROM records_for_review r WHERE r.space_id = ?1
             AND json_extract(r.review_metadata, '$.review_on') <= date(?3)
             AND NOT EXISTS (
               SELECT 1 FROM issues e WHERE e.space_id = r.space_id
                 AND e.finding_key = 'overdue:' || r.id || ':' || r.revision
                 AND e.status IN ('resolved', 'dismissed')
             )) AS overdue_reviews
    FROM pending
  `).bind(spaceId, through, new Date().toISOString())
}

const uuidSql = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4'
  || substr(hex(randomblob(2)), 2) || '-8' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`

export function checkupFindingStatements(db: D1Database, sessionId: string, reporterId: string, now: string) {
  return [
    db.prepare(`
      UPDATE issues AS e SET status = 'resolved', closed_at = ?2
      WHERE e.space_id = (SELECT space_id FROM checkups WHERE id = ?1)
        AND e.status IN ('open', 'deferred') AND e.origin IN ('exact_duplicate', 'subject_collision', 'overdue_review')
        AND EXISTS (
          SELECT 1 FROM issue_record_revisions affected LEFT JOIN records_for_review r
            ON r.id = affected.record_id AND r.space_id = e.space_id AND r.revision = affected.revision
          WHERE affected.issue_id = e.id AND r.id IS NULL
        )
    `).bind(sessionId, now),
    db.prepare(`
      WITH scope AS (SELECT space_id FROM checkups WHERE id = ?1),
      reviewable AS MATERIALIZED (
        SELECT r.id, r.revision, r.type, r.status, r.markdown, r.review_metadata
        FROM scope JOIN records_for_review r ON r.space_id = scope.space_id
      ), bodies AS (
        SELECT id, revision, type, status,
               nullif(rtrim(replace(replace(markdown, char(13, 10), char(10)), char(13), char(10)), char(10)), '') AS body
        FROM reviewable
      ), duplicates AS (
        SELECT id, revision, first_value(id) OVER matches AS first_id, first_value(revision) OVER matches AS first_revision
        FROM bodies WHERE body IS NOT NULL
        WINDOW matches AS (PARTITION BY type, status, body ORDER BY id)
      ), subjects AS (
        SELECT id, revision, review_metadata ->> '$.subject_key' AS subject,
               review_metadata -> '$.structured_value' AS value,
               coalesce(review_metadata ->> '$.effective_from', '0001-01-01') AS effective_from,
               coalesce(review_metadata ->> '$.effective_until', '9999-12-31') AS effective_until
        FROM reviewable WHERE status IN ('active', 'approved')
          AND json_type(review_metadata, '$.structured_value') IS NOT NULL
          AND coalesce(review_metadata ->> '$.effective_until', '9999-12-31') >= date(?2)
      ), candidates AS (
        SELECT 'exact_duplicate' AS origin, 'duplicate' AS kind, json_array(first_id, id) AS record_ids,
               'These revisions have identical Markdown.' AS reason,
               'duplicate:' || first_id || ':' || first_revision || ':' || id || ':' || revision AS finding_key
        FROM duplicates WHERE id <> first_id
        UNION ALL
        SELECT 'subject_collision', 'ambiguous', json_array(a.id, b.id),
               'These revisions give different structured values for the same subject during an overlapping period.',
               'subject:' || a.id || ':' || a.revision || ':' || b.id || ':' || b.revision
        FROM subjects a JOIN subjects b ON a.subject = b.subject AND a.id < b.id AND a.value <> b.value
          AND a.effective_from <= b.effective_until AND b.effective_from <= a.effective_until
        UNION ALL
        SELECT 'overdue_review', 'stale', json_array(id), 'This record reached its review date.',
               'overdue:' || id || ':' || revision
        FROM reviewable WHERE review_metadata ->> '$.review_on' <= date(?2)
      )
      INSERT INTO issues (id, space_id, origin, kind, record_ids, reason, finding_key, status, reported_at, reporter_id)
      SELECT ${uuidSql}, scope.space_id, c.origin, c.kind, c.record_ids, c.reason, c.finding_key, 'open', ?2, ?3
      FROM scope CROSS JOIN candidates c
      WHERE NOT EXISTS (SELECT 1 FROM issues e WHERE e.space_id = scope.space_id AND e.finding_key = c.finding_key)
      ORDER BY c.origin, c.finding_key LIMIT 50
      ON CONFLICT DO NOTHING
    `).bind(sessionId, now, reporterId),
  ]
}

export async function recordRejectedRevision(db: D1Database, spaceId: string, id: string, expected: number, writer: string) {
  await db.prepare(`
    INSERT INTO issues (id, space_id, origin, kind, record_ids, reason, finding_key, expected_revision, status, reported_at, reporter_id)
    SELECT ?1, r.space_id, 'rejected_revision', 'revision_conflict', json_array(r.id),
           'An edit based on revision ' || ?2 || ' was rejected when revision ' || r.revision || ' was current.',
           'rejected:' || r.id || ':' || ?2 || ':' || r.revision, ?2, 'open', ?3, ?4
    FROM records r JOIN revisions prior ON prior.record_id = r.id AND prior.revision = ?2
    WHERE r.space_id = ?5 AND r.id = ?6 AND r.revision > ?2
    ON CONFLICT DO NOTHING
  `).bind(crypto.randomUUID(), expected, new Date().toISOString(), writer, spaceId, id).run()
}
