import { z } from 'zod'

export const recordId = z.uuid()
export const revisionNumber = z.int().positive()
export const recordType = z.enum(['note', 'decision', 'state', 'lesson', 'topic'])
export const recordPath = z.string().trim().min(4).max(240).refine((path) =>
  path.toLowerCase().endsWith('.md') &&
  path.split('/').every((part) => {
    const stem = part.split('.')[0] ?? ''
    return Boolean(part) && !part.startsWith('.') && !/[ .]$/.test(part) &&
      !/[<>:"\\|?*\x00-\x1f]/.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)
  }), 'Use a portable relative Markdown path.')
export const sourceReference = z.object({
  label: z.string().trim().min(1).max(160),
  url: z.url({ protocol: /^https?$/ }).max(2048),
})
export const sources = z.array(sourceReference).max(12)
export const title = z.string().trim().min(1).max(160)
export const projectTitleLimit = 160
export const projectTitle = z.string().trim()
  .min(1, 'Enter a memory space name.')
  .max(projectTitleLimit, `Use ${projectTitleLimit} characters or fewer.`)
  .refine((name) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name), 'Use a single line for the memory space name.')
export const markdown = z.string().max(24_000)
export const shortText = z.string().trim().min(1).max(400)

export const createRecord = z.object({
  space_id: recordId,
  path: recordPath,
  title,
  type: recordType,
  markdown,
  sources: sources.default([]),
})

export const recordPatch = z.object({
  path: recordPath.optional(),
  title: title.optional(),
  markdown: markdown.optional(),
  sources: sources.optional(),
}).refine((patch) => Object.values(patch).some((value) => value !== undefined),
  'Provide at least one field to update.')

export const issueKind = z.enum(['ambiguous', 'stale', 'duplicate', 'revision_conflict', 'broken_link'])
export const issueStatus = z.enum(['resolved', 'dismissed', 'deferred'])
export const issueInput = z.object({
  space_id: recordId,
  kind: issueKind,
  record_ids: z.array(recordId).min(1).max(10),
  reason: shortText,
})

export const examinedChange = z.object({
  sequence: z.int().positive(),
  record_id: recordId,
  revision: revisionNumber,
})

export const completeReview = z.object({
  session_id: recordId,
  examined: z.array(examinedChange).max(40),
  issue_outcomes: z.array(z.object({ issue_id: recordId, status: issueStatus })).max(20).default([]),
  summary: z.string().trim().min(1).max(1200),
})

export class VaultError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, string | number> = {},
  ) {
    super(message)
    this.name = 'VaultError'
  }
}
