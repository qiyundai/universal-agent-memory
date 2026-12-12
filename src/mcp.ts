import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { meteredSearch, quotaError } from './billing'
import { Checkups } from './checkups'
import {
  completeReview, createRecord, issueInput, recordId, recordPatch, recordPath, revisionNumber, shortText, VaultError,
} from './contracts'
import { entityClaim, proposeEntity } from './entities'
import { evidenceEnabled, evidenceInput, evidenceSpaceEnabled, searchEvidence } from './evidence'
import type { EvidenceEnvironment } from './evidence-index'
import { proposeRelationship, recordRelationships } from './graph'
import { memoryGuidance, spaceWriteGuidance } from './memory-guidance'
import { memoryChangeGroupsInput, memoryChangeInput, readMemoryChangeGroups, readMemoryChanges } from './portable-changes'
import { readSeedReceipt, seedMemory, seedMemoryInput, seedReceiptInput } from './seed'
import { oauthScopes, spaceActor, type Vault } from './vault'

const [readScope, writeScope] = oauthScopes

function response(data: Record<string, unknown>, isError = false) {
  return { isError, structuredContent: data, content: [{ type: 'text' as const, text: JSON.stringify(data) }] }
}

async function runTool(action: () => Promise<Record<string, unknown>>) {
  try {
    return response(await action())
  } catch (error) {
    const quota = quotaError(error)
    if (quota) return response({ code: quota.code, message: quota.message }, true)
    if (error instanceof VaultError) return response({ code: error.code, message: error.message, ...error.details }, true)
    console.error({ event: 'memory_tool_failed', error: error instanceof Error ? error.name : 'UnknownError' })
    return response({ code: 'unavailable', message: 'The memory operation could not complete.' }, true)
  }
}

export function memoryMcp(vault: Vault, oauth = false, env: EvidenceEnvironment & { TRIAL_MODE?: string } = {}) {
  const checkups = new Checkups(vault)
  const security = (scope: typeof readScope | typeof writeScope) => oauth
    ? { securitySchemes: [{ type: 'oauth2', scopes: [scope] }] }
    : undefined
  return createMcpHandler(() => {
    const server = new McpServer({ name: 'UAM', version: '0.1.0' }, { instructions: memoryGuidance })

    server.registerTool('list_spaces', {
      title: 'List memory spaces',
      description: 'Find the memory spaces authorized for this connection.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      _meta: security(readScope),
    }, async () => response({ spaces: vault.principal.spaces.map(({ id, title, access }) => ({ id, title, access })) }))

    server.registerTool('list_files', {
      title: 'List Markdown files',
      description: 'List current Markdown files by path in a memory space. Use next_after to continue listing files.',
      inputSchema: z.object({ space_id: recordId, after: recordPath.optional(), limit: z.int().min(1).max(100).default(30) }),
      annotations: { readOnlyHint: true },
      _meta: security(readScope),
    }, async ({ space_id, after, limit }) => runTool(() => vault.listFiles(space_id, after ?? null, limit)))

    server.registerTool('read_file', {
      title: 'Read Markdown file',
      description: 'Open a Markdown file by its path in a memory space. Includes the record ID and revision for edits.',
      inputSchema: z.object({ space_id: recordId, path: recordPath }),
      annotations: { readOnlyHint: true },
      _meta: security(readScope),
    }, async ({ space_id, path }) => runTool(() => vault.readFile(space_id, path)))

    server.registerTool('search_memory', {
      title: 'Search memory',
      description: 'Consult shared memory about past work, decisions, or preferences even when native memory has a relevant answer. Search the authorized space and read current notes before relying on matches. A partial result omits one query word.',
      inputSchema: z.object({
        space_id: recordId,
        query: z.string().trim().max(200),
        limit: z.int().min(1).max(20).default(10),
        include_related: z.boolean().default(true),
      }),
      annotations: { readOnlyHint: true },
      _meta: security(readScope),
    }, async ({ space_id, query, limit, include_related }) => runTool(async () => {
      await vault.assertSpaceAccess(space_id)
      return meteredSearch(vault.db, space_id, () => vault.search(space_id, query, limit, include_related))
    }))

    if (evidenceEnabled(vault, env, env.TRIAL_MODE === 'enabled')) {
      server.registerTool('search_evidence', {
        title: 'Search for evidence',
        description: 'Retrieve compact quotations from current memories in one authorized space. Each quote includes its exact record revision and character offsets.',
        inputSchema: evidenceInput,
        annotations: { readOnlyHint: true },
        _meta: security(readScope),
      }, async (input) => runTool(() => searchEvidence(vault, env, input, env.TRIAL_MODE === 'enabled')))

      server.registerTool('propose_entity_claim', {
        title: 'Propose an entity claim',
        description: 'Suggest an entity, an alternate name, or a relationship with an exact quote from the current memory revision.',
        inputSchema: entityClaim,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        _meta: security(writeScope),
      }, async (input) => runTool(async () => {
        if (env.TRIAL_MODE !== 'enabled' && !evidenceSpaceEnabled(vault, env, input.space_id)) {
          throw new VaultError('not_found', 'This space is unavailable.')
        }
        return proposeEntity(vault, input)
      }))
    }

    server.registerTool('read_memory', {
      title: 'Read memory',
      description: 'Read Markdown, sources, and the current revision, or a specific historical revision for a checkup.',
      inputSchema: z.object({ record_id: recordId, revision: revisionNumber.optional() }),
      annotations: { readOnlyHint: true },
      _meta: security(readScope),
    }, async ({ record_id, revision }) => runTool(() => vault.read(record_id, revision)))

    server.registerTool('check_memory_revisions', {
      title: 'Check current memory revisions',
      description: 'Check whether copies of memories can still be used in one authorized space. Returns current revisions for active or approved records. Provide known_revisions for new or newer copies, or include_cursor for the change cursor from the same snapshot. With include_cursor, pass witness to require one prior cursor, or witnesses to return the supplied cursors that still belong to this space. Set include_body_digests to true with include_cursor to return a SHA-256 digest for each available record. Use a single witness with body digests.',
      inputSchema: z.object({
        space_id: recordId,
        record_ids: z.array(recordId).min(1).max(100),
        known_revisions: z.array(z.object({ record_id: recordId, revision: revisionNumber })).max(100).optional(),
        include_cursor: z.boolean().optional(),
        include_body_digests: z.literal(true).optional(),
        witness: z.string().optional(),
        witnesses: z.array(z.string()).max(100).optional(),
      }).refine(({ include_body_digests, include_cursor, witnesses }) =>
        include_body_digests === undefined || (include_cursor === true && witnesses === undefined),
      'Body digests require include_cursor and support only a single witness.'),
      annotations: { readOnlyHint: true },
      _meta: security(readScope),
    }, async ({ space_id, record_ids, known_revisions, include_cursor, include_body_digests, witness, witnesses }) =>
      runTool(() => vault.checkRevisions(space_id, record_ids, known_revisions,
        { includeCursor: include_cursor, includeBodyDigests: include_body_digests, witness, witnesses })))

    server.registerTool('read_memory_changes', {
      title: 'Read memory change notices',
      description: 'Read ordered record IDs and revision numbers in one authorized space. Omit after to obtain the current cursor without reading changes, or pass null to read from the start. Pass the returned through cursor when continuing a page series. Pass a prior witness cursor to verify it still belongs to this space. Set record_ids to receive notices for selected records only. The final filtered cursor reaches through even if there are no matching notices. Use pipeline without record_ids to verify copies from the preceding page alongside the next page.',
      inputSchema: memoryChangeInput,
      annotations: { readOnlyHint: true },
      _meta: security(readScope),
    }, async (input) => runTool(() => readMemoryChanges(vault, input)))

    server.registerTool('read_memory_change_groups', {
      title: 'Read grouped memory change notices',
      description: 'Read change notices for up to eight selected record groups in one authorized space. Each group uses its own after and through cursors and returns up to 40 notices with the exact sorted selection. Set latest_per_record to true to return only the last notice for each selected record in the frozen range. Restart a group whose response requires a cursor reset.',
      inputSchema: memoryChangeGroupsInput,
      annotations: { readOnlyHint: true },
      _meta: security(readScope),
    }, async (input) => runTool(() => readMemoryChangeGroups(vault, input)))

    server.registerTool('get_related_memory', {
      title: 'Follow memory links',
      description: 'Find directly linked records and backlinks in the shared space, with evidence and unresolved paths.',
      inputSchema: z.object({ record_id: recordId }),
      annotations: { readOnlyHint: true },
      _meta: security(readScope),
    }, async ({ record_id }) => runTool(() => recordRelationships(vault, record_id)))

    server.registerTool('propose_relationship', {
      title: 'Propose a memory relationship',
      description: 'Suggest an evidenced citation, relationship, or supersession of two current records for owner review.',
      inputSchema: z.object({
        space_id: recordId,
        source_id: recordId,
        target_id: recordId,
        source_revision: revisionNumber,
        target_revision: revisionNumber,
        kind: z.enum(['cites', 'relates_to', 'supersedes']),
        evidence: shortText,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: security(writeScope),
    }, async (input) => runTool(async () => {
      await vault.assertSpaceAccess(input.space_id, 'write')
      return proposeRelationship(vault.db, { ...input, proposed_by: spaceActor(vault.principal, input.space_id) })
    }))

    server.registerTool('create_memory', {
      title: 'Create memory',
      description: `Save a meaningful decision, correction, durable preference, verified change, or reusable lesson with provenance when authorized. ${spaceWriteGuidance} Search for an existing record first. Keep new decisions proposed until the owner approves them.`,
      inputSchema: createRecord,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: security(writeScope),
    }, async (input) => runTool(() => vault.create(input)))

    server.registerTool('update_memory', {
      title: 'Update memory',
      description: `Record a durable change to an existing active note or proposed decision when authorized. ${spaceWriteGuidance} Read its latest revision and supply the fields to change.`,
      inputSchema: z.object({ record_id: recordId, expected_revision: revisionNumber, patch: recordPatch }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: security(writeScope),
    }, async ({ record_id, expected_revision, patch }) => runTool(() => vault.update(record_id, expected_revision, patch)))

    server.registerTool('seed_memory', {
      title: 'Seed initial memories',
      description: `When the user asks to seed UAM, submit a batch of durable notes to the authorized writable space. ${spaceWriteGuidance} Use stable run, batch, and entry IDs for retries. Include provenance and identify existing matches or conflicts with evidence.`,
      inputSchema: seedMemoryInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: security(writeScope),
    }, async (input) => runTool(() => seedMemory(vault, input)))

    server.registerTool('read_seed_receipt', {
      title: 'Read a seed receipt',
      description: 'Verify or recover the result of a seed batch. Use the receipt record IDs and revisions to check the saved notes.',
      inputSchema: seedReceiptInput,
      annotations: { readOnlyHint: true },
      _meta: security(readScope),
    }, async (input) => runTool(() => readSeedReceipt(vault, input)))

    server.registerTool('flag_issue', {
      title: 'Flag a memory issue',
      description: 'Report a suspected stale fact, ambiguity, duplicate, revision conflict, or broken link with evidence.',
      inputSchema: issueInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: security(writeScope),
    }, async (input) => runTool(() => checkups.flag(input)))

    server.registerTool('get_checkup', {
      title: 'Read delegated checkup',
      description: 'Load a review session selected by the owner. Use next_after to page through unreviewed changes.',
      inputSchema: z.object({
        session_id: recordId,
        after: z.int().nonnegative().default(0),
        limit: z.int().min(1).max(20).default(10),
      }),
      annotations: { readOnlyHint: true },
      _meta: security(readScope),
    }, async ({ session_id, after, limit }) => runTool(() => checkups.read(session_id, after, limit)))

    server.registerTool('complete_checkup', {
      title: 'Record checkup findings',
      description: 'Record the exact reviewed sequences and revisions, any issue outcomes, and a concise summary.',
      inputSchema: completeReview,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: security(writeScope),
    }, async (input) => runTool(() => checkups.complete(input)))

    return server
  })
}
