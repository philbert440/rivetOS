import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { contentTupleHash } from '@rivetos/capture-core'
import { cmdIngestPages, main, redactConnectionDetails, resolveMemoryPostgresEntry } from '../src/cli.js'
import { discoverModels, identityForSlug } from '../src/identity.js'
import type { GrokbotIngestInput } from '../src/ingest-rows.js'
import {
  applyBackfillTimestamps,
  attachBackfillMeta,
  BACKFILL_SOURCE,
  BACKFILL_SOURCE_IDS_SQL,
  backfillSession,
  backfillSourceId,
  parseBackfillRevision,
  compareParsedPages,
  contentHashForRow,
  sessionEntryHash,
  dropSystemMessages,
  filterOverlap,
  formatIngestPagesCounts,
  ingestPages,
  listPageSpoolFiles,
  liveV4Session,
  pageIngestSession,
  v4LiveSession,
  loadOverlapIndex,
  NEWEST_CREATED_SQL,
  OVERLAP_TIME_TOLERANCE_MS,
  parsePageFileName,
  parseReadTranscriptOmit,
  ROWS_SINCE_SQL,
  type OverlapIndex,
  type OverlapRow,
  type OverlapStore,
} from '../src/ingest-pages.js'
import { normalizeRecords } from '../src/normalize.js'
import { mergeParsedInputs } from '../src/pages.js'
import { parseInput, parsePageHeader } from '../src/parse.js'
import { assertReadOnlySql } from '../src/pg-readonly.js'
import { CONTENT_LIMIT, DEFAULT_BACKFILL_OVERLAP_HOURS, stripSessionSuffix } from '../src/types.js'
import { ALPHA_ID } from './ids.js'

function userTurn(text: string) {
  return { role: 'user', message: { content: [{ type: 'text', text }] } }
}

function assistantTurn(text: string) {
  return { role: 'assistant', message: { content: [{ type: 'text', text }] } }
}

function pageFile(
  dir: string,
  slug: string,
  before: number,
  a: number,
  records: unknown[],
  target = slug,
) {
  const b = a + records.length - 1
  const header = `Transcript of ${target}, positions ${String(a)}–${String(b)} of ${String(b + 1)}:`
  const body = [header, ...records.map((r) => JSON.stringify(r)), ''].join('\n')
  const name = `${slug}-${String(before)}.txt`
  writeFileSync(join(dir, name), body)
  return name
}

function sessionOverlap(
  bySession: Record<string, { newest?: Date; rows: OverlapRow[] }>,
): OverlapStore {
  return {
    newestCreatedAt: async (sessionKey) => bySession[sessionKey]?.newest,
    rowsSince: async (sessionKey, _agent, since) => {
      const rows = bySession[sessionKey]?.rows ?? []
      if (!since) return rows
      return rows.filter((r) => {
        if (!r.created_at) return false
        return new Date(r.created_at).getTime() >= since.getTime()
      })
    },
  }
}

function memoryOverlap(rows: OverlapRow[], newest?: Date): OverlapStore {
  return sessionOverlap({
    'grokbot-alpha-v4': { newest, rows },
    'grokbot-alpha-v4-backfill': { rows },
  })
}

function hashOf(role: string, content: string): string {
  return contentHashForRow({ role, content })
}

function msg(
  role: CaptureRole,
  content: string,
  sourceId: string,
  extras?: Record<string, unknown>,
) {
  const createdAt = typeof extras?.created_at === 'string' ? extras.created_at : undefined
  const meta = { ...(extras ?? {}) }
  delete meta.created_at
  return {
    event_id: sourceId,
    role,
    content,
    created_at: createdAt,
    metadata: { source_id: sourceId, ...meta },
  }
}

const WHEN = '2026-10-03T04:00:00.000Z'

type CaptureRole = 'user' | 'assistant' | 'system' | 'tool'

describe('ingest-pages helpers', () => {
  it('parses <bot-slug>-<before>.txt and a generic Transcript of <target> header', () => {
    expect(parsePageFileName('alpha-919.txt')).toEqual({ slug: 'alpha', before: 919 })
    expect(parsePageFileName('my-bot-2.txt')).toEqual({ slug: 'my-bot', before: 2 })
    expect(parsePageFileName('notes.txt')).toBeUndefined()
    const hdr = parsePageHeader('Transcript of alpha, positions 919–920 of 921:')
    expect(hdr).toMatchObject({ target: 'alpha', a: 919, b: 920, total: 921, thisConversation: false })
    expect(hdr?.id).toBeUndefined()
  })

  it('keeps -v4-backfill off the live -v4 session', () => {
    expect(backfillSession('grokbot-alpha')).toBe('grokbot-alpha-v4-backfill')
    expect(backfillSession('grokbot-alpha', undefined, 'r2')).toBe('grokbot-alpha-v4-backfill-r2')
    expect(liveV4Session('grokbot-alpha')).toBe('grokbot-alpha-v4')
    expect(v4LiveSession('grokbot-alpha')).toBe('grokbot-alpha-v4-live')
    expect(pageIngestSession('grokbot-alpha', { live: true })).toBe('grokbot-alpha-v4-live')
    expect(pageIngestSession('grokbot-alpha', { revision: 'r2' })).toBe('grokbot-alpha-v4-backfill-r2')
    expect(stripSessionSuffix('grokbot-alpha-v4-backfill')).toBe('grokbot-alpha-v4-backfill')
    expect(stripSessionSuffix('grokbot-alpha-v4-live')).toBe('grokbot-alpha-v4-live')
    expect(backfillSourceId('alpha', 919)).toBe('readtranscript:alpha:919')
    expect(backfillSourceId('alpha', 919, 0)).toBe('readtranscript:alpha:919:0')
    expect(backfillSourceId('alpha', 0, 1)).toBe('readtranscript:alpha:0:1')
    expect(parseBackfillRevision(undefined)).toBeUndefined()
    expect(parseBackfillRevision('r2')).toBe('r2')
    expect(() => parseBackfillRevision('R2')).toThrow(/lowercase alphanumeric/)
    expect(() => parseBackfillRevision('r-2')).toThrow(/lowercase alphanumeric/)
    expect(() => parseBackfillRevision('../x')).toThrow(/lowercase alphanumeric/)
    expect(() => parseBackfillRevision('')).toThrow(/lowercase alphanumeric/)
  })

  it('carries the user <timestamp> forward and skips rows before the first tag', () => {
    const records = [
      assistantTurn('too early'),
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 12:00 AM (UTC-4)</timestamp>\n<user_query>\nhello\n</user_query>',
      ),
      assistantTurn('after'),
      userTurn('<user_query>\nlater same stamp\n</user_query>'),
    ]
    const { messages } = normalizeRecords(records, {
      sessionKey: 'grokbot-alpha-v4-backfill',
      agent: 'grokbot-alpha',
      agentId: ALPHA_ID,
      format: 'page',
    })
    const tags = new Map<number, string>([[1, '2026-10-03T04:00:00.000Z']])
    const stamped = applyBackfillTimestamps(messages, tags)
    expect(stamped.skippedNoTimestamp).toBeGreaterThan(0)
    expect(stamped.kept.every((m) => m.metadata?.ts_approx === true)).toBe(true)
    expect(stamped.kept[0]?.created_at).toBe('2026-10-03T04:00:00.000Z')
    const times = stamped.kept.map((m) => Date.parse(m.created_at ?? ''))
    expect(times.every((t, i) => i === 0 || t > times[i - 1])).toBe(true)
    expect(stamped.kept.some((m) => m.content === 'too early')).toBe(false)
  })

  it('still skips rows before the first tagged user after numbering shifts', () => {
    const tagged = userTurn(
      '<timestamp>Saturday, Oct 3, 2026, 12:00 AM (UTC-4)</timestamp>\n<user_query>\nhello\n</user_query>',
    )
    const unshifted = normalizeRecords(
      [assistantTurn('too early'), tagged, assistantTurn('after')],
      {
        sessionKey: 'grokbot-alpha-v4-backfill',
        agent: 'grokbot-alpha',
        agentId: ALPHA_ID,
        format: 'page',
        positions: [0, 1, 2],
      },
    )
    const first = applyBackfillTimestamps(unshifted.messages, new Map([[1, WHEN]]))
    expect(first.kept.some((m) => m.content === 'too early')).toBe(false)
    expect(first.kept.map((m) => m.content)).toEqual(['hello', 'after'])

    const shifted = normalizeRecords(
      [
        userTurn('[SAND_HIDDEN_PROMPT]\n[first run]\nwelcome'),
        userTurn('[SAND_HIDDEN_PROMPT]\n[first run]\nagain'),
        assistantTurn('too early'),
        tagged,
        assistantTurn('after'),
      ],
      {
        sessionKey: 'grokbot-alpha-v4-backfill',
        agent: 'grokbot-alpha',
        agentId: ALPHA_ID,
        format: 'page',
        positions: [0, 1, 2, 3, 4],
      },
    )
    const withoutSystem = dropSystemMessages(shifted.messages)
    const second = applyBackfillTimestamps(withoutSystem.kept, new Map([[3, WHEN]]))
    expect(second.kept.some((m) => m.content === 'too early')).toBe(false)
    expect(second.kept.map((m) => m.content)).toEqual(['hello', 'after'])
    expect(second.kept[0]?.created_at).toBe(WHEN)
  })

  it('drops hidden system / agent-wake rows the normalizer classified as system', () => {
    const records = [
      userTurn('[SAND_HIDDEN_PROMPT]\n[first run]\nwelcome'),
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 1:00 AM (UTC+0)</timestamp>\n<user_query>\nreal ask\n</user_query>',
      ),
    ]
    const { messages, stats } = normalizeRecords(records, {
      sessionKey: 'grokbot-alpha-v4-backfill',
      agent: 'grokbot-alpha',
    })
    expect(stats.systemEvents).toBeGreaterThan(0)
    const dropped = dropSystemMessages(messages)
    expect(dropped.droppedSystem).toBeGreaterThan(0)
    expect(dropped.kept.every((m) => m.role !== 'system')).toBe(true)
    expect(dropped.kept.some((m) => m.content.includes('real ask'))).toBe(true)
  })

  it('hashes plain text like the normalizer tuple and matches reordered tool args', () => {
    const row = { role: 'assistant', content: 'hi', toolName: undefined, toolArgs: undefined }
    expect(contentHashForRow(row)).toBe(
      contentTupleHash({
        role: 'assistant',
        content: 'hi',
        toolName: undefined,
        toolArgs: undefined,
      }),
    )
    const left = { path: '/tmp/a', flag: true }
    const right = { flag: true, path: '/tmp/a' }
    const bare = contentHashForRow({
      role: 'assistant',
      content: '',
      toolName: 'shell',
      toolArgs: left,
    })
    const rewritten = contentHashForRow({
      role: 'assistant',
      content: 'synthesized prose that replaced the empty tool row',
      toolName: 'shell',
      toolArgs: right,
    })
    expect(bare).toBe(rewritten)
    expect(
      contentHashForRow({ role: 'user', content: 'ok', toolName: undefined, toolArgs: undefined }),
    ).not.toBe(
      contentHashForRow({ role: 'user', content: 'no', toolName: undefined, toolArgs: undefined }),
    )
    const hit = { hash: contentHashForRow(row), createdAtMs: Date.parse(WHEN) }
    const run = filterOverlap(
      [
        msg('assistant', 'hi', 'readtranscript:alpha:1:0', { position: 1, created_at: WHEN }),
        msg('assistant', 'hi', 'readtranscript:alpha:2:0', { position: 2, created_at: WHEN }),
      ],
      { sourceIds: new Map(), v4Hits: [hit, { ...hit }] },
    )
    expect(run.skippedOverlap).toBe(2)
    expect(run.kept).toHaveLength(0)
    const alone = filterOverlap(
      [msg('assistant', 'hi', 'readtranscript:alpha:1:0', { position: 1, created_at: WHEN })],
      { sourceIds: new Map(), v4Hits: [hit] },
    )
    expect(alone.skippedOverlap).toBe(0)
    expect(alone.kept).toHaveLength(1)
  })

  it('skips duplicate content at a different position by hash', () => {
    const ok = hashOf('assistant', 'ok')
    const index: OverlapIndex = {
      sourceIds: new Map([['readtranscript:alpha:5:0', ok]]),
      contentHashes: new Set([ok]),
      v4Hits: [],
    }
    const sameTextNewPos = filterOverlap(
      [msg('assistant', 'ok', 'readtranscript:alpha:6:0', { position: 6 })],
      index,
    )
    expect(sameTextNewPos.kept).toHaveLength(0)
    expect(sameTextNewPos.skippedDuplicateHash).toBe(1)
    expect(sameTextNewPos.skippedChanged).toBe(0)
    expect(sameTextNewPos.skippedOverlap).toBe(0)
    const samePos = filterOverlap(
      [msg('assistant', 'ok', 'readtranscript:alpha:5:0', { position: 5 })],
      index,
    )
    expect(samePos.kept).toHaveLength(0)
    expect(samePos.skippedOverlap).toBe(1)
    expect(samePos.skippedDuplicateHash).toBe(0)
  })

  it('keeps a second copy of the same text when the session only stored one', () => {
    const hi = hashOf('assistant', 'hi')
    const overlap = filterOverlap(
      [
        msg('assistant', 'hi', 'readtranscript:alpha:1:0', { position: 1 }),
        msg('assistant', 'hi', 'readtranscript:alpha:2:0', { position: 2 }),
      ],
      {
        sourceIds: new Map([['readtranscript:alpha:1:0', hi]]),
        contentHashes: new Set([hi]),
        v4Hits: [],
      },
    )
    expect(overlap.kept.map((m) => m.metadata?.source_id)).toEqual(['readtranscript:alpha:2:0'])
    expect(overlap.skippedOverlap).toBe(1)
    expect(overlap.skippedDuplicateHash).toBe(0)
    expect(overlap.skippedChanged).toBe(0)
  })

  it('suppresses at most k copies inside a confirmed overlap run', () => {
    const hi = hashOf('assistant', 'hi')
    const ms = Date.parse(WHEN)
    const overlap = filterOverlap(
      [
        msg('assistant', 'hi', 'readtranscript:alpha:10:0', { position: 10, created_at: WHEN }),
        msg('assistant', 'hi', 'readtranscript:alpha:11:0', { position: 11, created_at: WHEN }),
        msg('assistant', 'hi', 'readtranscript:alpha:12:0', { position: 12, created_at: WHEN }),
      ],
      {
        sourceIds: new Map(),
        v4Hits: [
          { hash: hi, createdAtMs: ms },
          { hash: hi, createdAtMs: ms + 1_000 },
        ],
      },
    )
    expect(overlap.skippedOverlap).toBe(2)
    expect(overlap.kept.map((m) => m.metadata?.source_id)).toEqual(['readtranscript:alpha:12:0'])
  })

  it('skips entries without a resolvable position and never invents :0', () => {
    const tagged = attachBackfillMeta(
      [
        { event_id: 'a', role: 'assistant', content: 'zero is real', metadata: { position: 0 } },
        { event_id: 'b', role: 'assistant', content: 'missing' },
        { event_id: 'c', role: 'assistant', content: 'nan', metadata: { position: Number.NaN } },
        { event_id: 'd', role: 'user', content: 'later', metadata: { position: 3 } },
      ],
      'alpha',
    )
    expect(tagged.skippedNoPosition).toBe(2)
    expect(tagged.kept.map((m) => m.metadata?.source_id)).toEqual([
      'readtranscript:alpha:0:0',
      'readtranscript:alpha:3:0',
    ])
    expect(tagged.kept.every((m) => m.metadata?.source === BACKFILL_SOURCE)).toBe(true)
    expect(tagged.kept.every((m) => m.metadata?.capture_source === BACKFILL_SOURCE)).toBe(true)
    expect(tagged.kept.every((m) => m.metadata?.backfill === true)).toBe(true)
    expect(tagged.kept.every((m) => m.metadata?.backfill_revision === undefined)).toBe(true)
    expect(tagged.kept.some((m) => m.content === 'missing' || m.content === 'nan')).toBe(false)
  })

  it('overlap SQL stays read-only, including the distinct source_id lookup', () => {
    expect(() => assertReadOnlySql(NEWEST_CREATED_SQL)).not.toThrow()
    expect(() => assertReadOnlySql(ROWS_SINCE_SQL)).not.toThrow()
    expect(() => assertReadOnlySql(BACKFILL_SOURCE_IDS_SQL)).not.toThrow()
    expect(BACKFILL_SOURCE_IDS_SQL).toMatch(/SELECT DISTINCT/i)
    expect(BACKFILL_SOURCE_IDS_SQL).toContain("metadata->>'source_id'")
    expect(BACKFILL_SOURCE_IDS_SQL).toContain("metadata->>'content_hash'")
    expect(BACKFILL_SOURCE_IDS_SQL).not.toMatch(/\bm\.content\b/i)
    expect(ROWS_SINCE_SQL).toContain('$4::timestamptz')
    expect(() => assertReadOnlySql('INSERT INTO ros_messages (content) VALUES (1)')).toThrow(
      /read-only/,
    )
  })

  it('loads backfill source ids without scanning row bodies, and not from -v4 newest', async () => {
    const calls: string[] = []
    const store: OverlapStore = {
      newestCreatedAt: async () => {
        calls.push('newest')
        return new Date('2020-01-01T00:00:00.000Z')
      },
      rowsSince: async (sessionKey) => {
        calls.push(`rows:${sessionKey}`)
        return []
      },
      sourceIds: async (sessionKey) => {
        calls.push(`ids:${sessionKey}`)
        return [{ sourceId: 'readtranscript:alpha:4:0', contentHash: 'abc' }]
      },
    }
    const index = await loadOverlapIndex(
      store,
      { id: ALPHA_ID, session: 'grokbot-alpha', agent: 'grokbot-alpha', persona: 'Alpha' },
      { overlapHours: 48, candidateCreatedAt: [WHEN] },
    )
    expect(index.sourceIds.get('readtranscript:alpha:4:0')).toBe('abc')
    expect(calls).toContain('ids:grokbot-alpha-v4-backfill')
    expect(calls).toContain('rows:grokbot-alpha-v4')
    expect(calls.some((c) => c.startsWith('rows:grokbot-alpha-v4-backfill'))).toBe(false)
    expect(calls).not.toContain('newest')
  })

  it('appends ISO created_at when present and omits it when absent', () => {
    const row = { role: 'assistant', content: 'hi' }
    expect(sessionEntryHash(row)).toBe(contentHashForRow(row))
    expect(sessionEntryHash({ ...row, createdAt: WHEN })).not.toBe(contentHashForRow(row))
    expect(sessionEntryHash({ ...row, createdAt: WHEN })).toBe(
      sessionEntryHash({ ...row, createdAt: new Date(WHEN) }),
    )
  })

  it('hashes a legacy stored row that has no metadata.content_hash', async () => {
    const ident = {
      id: ALPHA_ID,
      session: 'grokbot-alpha',
      agent: 'grokbot-alpha',
      persona: 'Alpha',
    }
    const index = await loadOverlapIndex(
      {
        newestCreatedAt: async () => undefined,
        rowsSince: async () => [
          { role: 'assistant', content: 'legacy', metadata: { source_id: 'readtranscript:alpha:5:0' } },
        ],
        sourceIds: async () => [{ sourceId: 'readtranscript:alpha:5:0' }],
      },
      ident,
      { overlapHours: 0 },
    )
    expect(index.contentHashes?.has(hashOf('assistant', 'legacy'))).toBe(true)
    const skipped = filterOverlap(
      [msg('assistant', 'legacy', 'readtranscript:alpha:9:0', { position: 9 })],
      index,
    )
    expect(skipped.kept).toHaveLength(0)
    expect(skipped.skippedDuplicateHash).toBe(1)
    expect(skipped.skippedChanged).toBe(0)
  })

  it('keeps a new content hash that is not already in the session', () => {
    const stored = hashOf('assistant', 'old')
    const kept = filterOverlap(
      [msg('assistant', 'fresh', 'readtranscript:alpha:6:0', { position: 6 })],
      {
        sourceIds: new Map([['readtranscript:alpha:5:0', stored]]),
        contentHashes: new Set([stored]),
        v4Hits: [],
      },
    )
    expect(kept.kept.map((m) => m.content)).toEqual(['fresh'])
    expect(kept.skippedDuplicateHash).toBe(0)
    expect(kept.skippedChanged).toBe(0)
  })
})

function writeSparsePage(
  dir: string,
  a: number,
  b: number,
  records: unknown[],
  total = b + 1,
) {
  const header = `Transcript of alpha, positions ${String(a)}–${String(b)} of ${String(total)}:`
  writeFileSync(
    join(dir, `alpha-${String(b + 1)}.txt`),
    [header, ...records.map((r) => JSON.stringify(r)), ''].join('\n'),
  )
}

describe('ingest-pages content-hash dedupe', () => {
  const stamp = (text: string) =>
    `<timestamp>Saturday, Oct 3, 2026, 3:00 AM (UTC+0)</timestamp>\n<user_query>\n${text}\n</user_query>`

  it('does not map a short page onto the wrong stored rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-sparse-'))
    writeSparsePage(dir, 10, 13, [
      userTurn(stamp('alpha')),
      assistantTurn('mid'),
      assistantTurn('last'),
    ])
    const written: string[] = []
    const result = await ingestPages(dir, {
      commit: true,
      deps: {
        overlap: {
          newestCreatedAt: async () => undefined,
          rowsSince: async () => [],
          sourceIds: async () => [
            { sourceId: 'readtranscript:alpha:10:0', contentHash: hashOf('user', 'alpha') },
            { sourceId: 'readtranscript:alpha:11:0', contentHash: hashOf('assistant', 'mid') },
            { sourceId: 'readtranscript:alpha:13:0', contentHash: hashOf('assistant', 'last') },
          ],
        },
        commit: async (input) => {
          written.push(...input.messages.map((row) => String(row.content)))
          return commitResult(input)
        },
      },
    })
    expect(result.bots[0]?.pagesFailed).toBe(0)
    expect(result.bots[0]?.skippedChanged).toBe(0)
    expect(result.bots[0]?.skippedDuplicateHash).toBeGreaterThan(0)
    expect(result.bots[0]?.new).toBe(0)
    expect(written).toEqual([])
    const dry = await ingestPages(dir, {
      commit: false,
      deps: {
        overlap: {
          newestCreatedAt: async () => undefined,
          rowsSince: async () => [],
          sourceIds: async () => [
            { sourceId: 'readtranscript:alpha:13:0', contentHash: hashOf('assistant', 'last') },
          ],
        },
      },
    })
    expect(dry.dryRun).toBe(true)
    expect(dry.wrote).toBe(false)
    expect(formatIngestPagesCounts(dry)).toMatch(/skipped_duplicate_hash=/)
  })

  it('writes only content that is not already stored, including on --commit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-new-hash-'))
    pageFile(dir, 'alpha', 4, 3, [userTurn(stamp('write me')), assistantTurn('fresh')])
    const written: string[] = []
    const result = await ingestPages(dir, {
      commit: true,
      deps: {
        overlap: {
          newestCreatedAt: async () => undefined,
          rowsSince: async () => [],
          sourceIds: async () => [
            { sourceId: 'readtranscript:alpha:3:0', contentHash: hashOf('user', 'write me') },
          ],
        },
        commit: async (input) => {
          written.push(...input.messages.map((row) => String(row.content)))
          return commitResult(input)
        },
      },
    })
    expect(result.wrote).toBe(true)
    expect(result.dryRun).toBe(false)
    expect(written).toEqual(['fresh'])
    expect(result.bots[0]?.new).toBe(1)
    expect(result.bots[0]?.skippedChanged).toBe(0)
  })
})

describe('ingest-pages numbering drift across two runs', () => {
  const stamp = (text: string) =>
    `<timestamp>Saturday, Oct 3, 2026, 3:00 AM (UTC+0)</timestamp>\n<user_query>\n${text}\n</user_query>`
  const hidden = (label: string) =>
    userTurn(`[SAND_HIDDEN_PROMPT]\n[first run]\n${label}`)

  function accumulatingBackfill() {
    const rows: OverlapRow[] = []
    const session = 'grokbot-alpha-v4-backfill'
    const store: OverlapStore = {
      newestCreatedAt: async () => undefined,
      rowsSince: async (sessionKey) => (sessionKey === session ? [...rows] : []),
      sourceIds: async (sessionKey) => {
        if (sessionKey !== session) return []
        const ids: Array<{ sourceId: string; contentHash?: string }> = []
        for (const row of rows) {
          const sourceId = typeof row.metadata?.source_id === 'string' ? row.metadata.source_id : ''
          if (!sourceId) continue
          const contentHash =
            typeof row.metadata?.content_hash === 'string' ? row.metadata.content_hash : undefined
          ids.push(contentHash ? { sourceId, contentHash } : { sourceId })
        }
        return ids
      },
    }
    const commit = async (input: GrokbotIngestInput) => {
      expect(input.sessionId).toBe(session)
      for (const row of input.messages) {
        rows.push({
          role: row.role,
          content: row.content,
          created_at: row.createdAt,
          metadata: row.metadata ?? null,
        })
      }
      return commitResult(input)
    }
    return { rows, store, commit, session }
  }

  async function runTwice(run1: unknown[], run2: unknown[], expectedNew: string[]) {
    const firstDir = mkdtempSync(join(tmpdir(), 'gb-pages-shift-a-'))
    const secondDir = mkdtempSync(join(tmpdir(), 'gb-pages-shift-b-'))
    pageFile(firstDir, 'alpha', run1.length, 0, run1)
    pageFile(secondDir, 'alpha', run2.length, 0, run2)
    const { rows, store, commit, session } = accumulatingBackfill()
    const first = await ingestPages(firstDir, { commit: true, deps: { overlap: store, commit } })
    expect(first.bots[0]?.session).toBe(session)
    expect(first.bots[0]?.skippedChanged).toBe(0)
    expect(first.bots[0]?.conflicts).toEqual([])
    expect(first.wrote).toBe(true)
    const afterFirst = rows.map((row) => row.content)
    expect(afterFirst.filter((text) => text === 'ping')).toHaveLength(2)

    const second = await ingestPages(secondDir, { commit: true, deps: { overlap: store, commit } })
    expect(second.bots[0]?.session).toBe(session)
    expect(second.bots[0]?.skippedChanged).toBe(0)
    expect(second.bots[0]?.conflicts).toEqual([])
    expect(second.bots[0]?.new).toBe(expectedNew.length)
    expect(rows.map((row) => row.content)).toEqual([...afterFirst, ...expectedNew])
    expect(rows.filter((row) => row.content === 'ping')).toHaveLength(2)
    const ordinals = rows.map((row) => row.metadata?.ordinal)
    expect(new Set(ordinals).size).toBe(ordinals.length)
    return { first, second, rows, afterFirst }
  }

  it('appends only new rows after a uniform position shift, including a duplicate-text turn', async () => {
    const body = [
      userTurn(stamp('ping')),
      assistantTurn('pong'),
      userTurn(stamp('ping')),
      assistantTurn('extra'),
    ]
    const run1 = [
      hidden('slot-a'),
      hidden('slot-b'),
      assistantTurn('too early'),
      ...body,
    ]
    const run2 = [
      assistantTurn('too early'),
      ...body,
      userTurn(stamp('fresh')),
      assistantTurn('reply'),
    ]
    const { second, rows } = await runTwice(run1, run2, ['fresh', 'reply'])
    expect(second.wrote).toBe(true)
    expect(rows.some((row) => String(row.content).includes('too early'))).toBe(false)
    expect(rows.some((row) => String(row.content).includes('slot-a'))).toBe(false)
  })

  it('appends only new rows after a progressive hidden-slot inject, including a duplicate-text turn', async () => {
    const run1 = [
      userTurn(stamp('one')),
      assistantTurn('first'),
      userTurn(stamp('two')),
      assistantTurn('second'),
      userTurn(stamp('ping')),
      assistantTurn('pong'),
      userTurn(stamp('ping')),
      assistantTurn('third'),
    ]
    const run2 = [
      userTurn(stamp('one')),
      assistantTurn('first'),
      hidden('injected-mid'),
      userTurn(stamp('two')),
      assistantTurn('second'),
      userTurn(stamp('ping')),
      assistantTurn('pong'),
      userTurn(stamp('ping')),
      assistantTurn('third'),
      userTurn(stamp('four')),
      assistantTurn('fourth'),
    ]
    const { second, afterFirst } = await runTwice(run1, run2, ['four', 'fourth'])
    expect(second.wrote).toBe(true)
    expect(afterFirst).toEqual(['one', 'first', 'two', 'second', 'ping', 'pong', 'ping', 'third'])
  })
})

describe('ingest-pages ReadTranscript omit marker', () => {
  const prefix = 'abcdefghij'
  const omitted = 'KLMNOPQRST'
  const full = `${prefix}${omitted}`
  const markerWithIn =
    '[... 10 chars omitted; call ReadTranscript(in=syn-1, position=4, char_offset=10) to read more]'
  const markerBare =
    '[... 10 chars omitted; call ReadTranscript(position=4, char_offset=10) to read more]'
  const truncatedWithIn = `${prefix}${markerWithIn}`
  const truncatedBare = `${prefix}${markerBare}`
  const fullHash = () => hashOf('assistant', full)

  function storedIndex(sourceId = 'readtranscript:alpha:2:0'): OverlapIndex {
    const hash = fullHash()
    return {
      sourceIds: new Map([[sourceId, hash]]),
      contentHashes: new Set([hash]),
      storedBodies: [{ hash, text: full, role: 'assistant' }],
      v4Hits: [],
    }
  }

  it('parses both omit-marker variants and rejects a prefix/offset mismatch', () => {
    expect(parseReadTranscriptOmit(truncatedWithIn)).toEqual({
      prefix,
      omitted: 10,
      charOffset: 10,
    })
    expect(parseReadTranscriptOmit(truncatedBare)).toEqual({
      prefix,
      omitted: 10,
      charOffset: 10,
    })
    expect(parseReadTranscriptOmit(full)).toBeUndefined()
    expect(
      parseReadTranscriptOmit(
        `abc[... 10 chars omitted; call ReadTranscript(position=4, char_offset=10) to read more]`,
      ),
    ).toBeUndefined()
  })

  it.each([
    ['with in=', truncatedWithIn],
    ['without in=', truncatedBare],
  ] as const)('dedupes a stored full row re-read truncated %s', (_label, truncated) => {
    const samePos = filterOverlap(
      [msg('assistant', truncated, 'readtranscript:alpha:2:0', { position: 2 })],
      storedIndex(),
    )
    expect(samePos.kept).toHaveLength(0)
    expect(samePos.skippedChanged).toBe(0)
    expect(samePos.skippedOverlap + samePos.skippedDuplicateHash).toBe(1)
    const shifted = filterOverlap(
      [msg('assistant', truncated, 'readtranscript:alpha:7:0', { position: 7 })],
      storedIndex(),
    )
    expect(shifted.kept).toHaveLength(0)
    expect(shifted.skippedChanged).toBe(0)
    expect(shifted.skippedDuplicateHash).toBe(1)
  })

  it('does not match when stored length is not prefix plus omitted', () => {
    const hash = fullHash()
    const overlap = filterOverlap(
      [msg('assistant', truncatedBare, 'readtranscript:alpha:7:0', { position: 7 })],
      {
        sourceIds: new Map([['readtranscript:alpha:2:0', hash]]),
        contentHashes: new Set([hash]),
        storedBodies: [{ hash, text: `${full}X`, role: 'assistant' }],
        v4Hits: [],
      },
    )
    expect(overlap.kept).toHaveLength(1)
    expect(overlap.skippedChanged).toBe(0)
    expect(overlap.skippedDuplicateHash).toBe(0)
  })

  it('keeps an unmatched truncated row and stamps read_truncated', () => {
    const overlap = filterOverlap(
      [msg('assistant', truncatedBare, 'readtranscript:alpha:2:0', { position: 2 })],
      { sourceIds: new Map(), contentHashes: new Set(), v4Hits: [] },
    )
    expect(overlap.kept).toHaveLength(1)
    expect(overlap.skippedChanged).toBe(0)
    const tagged = attachBackfillMeta(overlap.kept, 'alpha')
    expect(tagged.kept[0]?.metadata?.read_truncated).toBe(true)
    expect(tagged.kept[0]?.metadata?.omitted_chars).toBe(10)
    expect(tagged.kept[0]?.metadata?.char_offset).toBe(10)
    expect(tagged.kept[0]?.content).toBe(truncatedBare)
  })

  it.each([
    ['with in=', truncatedWithIn],
    ['without in=', truncatedBare],
  ] as const)(
    'ingestPages skips a stored full row re-read truncated %s',
    async (_label, truncated) => {
      const stamp = (text: string) =>
        `<timestamp>Saturday, Oct 3, 2026, 3:00 AM (UTC+0)</timestamp>\n<user_query>\n${text}\n</user_query>`
      const dir = mkdtempSync(join(tmpdir(), 'gb-pages-omit-'))
      pageFile(dir, 'alpha', 3, 1, [userTurn(stamp('hello')), assistantTurn(truncated)])
      const hash = fullHash()
      const userHash = hashOf('user', 'hello')
      const written: string[] = []
      let scannedBackfill = 0
      const result = await ingestPages(dir, {
        commit: true,
        deps: {
          overlap: {
            newestCreatedAt: async () => undefined,
            rowsSince: async (sessionKey) => {
              if (sessionKey === 'grokbot-alpha-v4-backfill') scannedBackfill += 1
              return sessionKey === 'grokbot-alpha-v4-backfill'
                ? [
                    {
                      role: 'user',
                      content: 'hello',
                      metadata: {
                        source_id: 'readtranscript:alpha:1:0',
                        content_hash: userHash,
                      },
                    },
                    {
                      role: 'assistant',
                      content: full,
                      metadata: {
                        source_id: 'readtranscript:alpha:2:0',
                        content_hash: hash,
                      },
                    },
                  ]
                : []
            },
            sourceIds: async (sessionKey) =>
              sessionKey === 'grokbot-alpha-v4-backfill'
                ? [
                    { sourceId: 'readtranscript:alpha:1:0', contentHash: userHash },
                    { sourceId: 'readtranscript:alpha:2:0', contentHash: hash },
                  ]
                : [],
          },
          commit: async (input) => {
            written.push(...input.messages.map((row) => String(row.content)))
            return commitResult(input)
          },
        },
      })
      expect(scannedBackfill).toBeGreaterThan(0)
      expect(written).toEqual([])
      expect(result.bots[0]?.new).toBe(0)
      expect(result.bots[0]?.skippedChanged).toBe(0)
      expect(
        (result.bots[0]?.skippedDuplicateHash ?? 0) + (result.bots[0]?.skippedOverlap ?? 0),
      ).toBeGreaterThan(0)
    },
  )

  it('inserts unmatched truncated text flagged read_truncated rather than as complete', async () => {
    const stamp = (text: string) =>
      `<timestamp>Saturday, Oct 3, 2026, 3:00 AM (UTC+0)</timestamp>\n<user_query>\n${text}\n</user_query>`
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-omit-new-'))
    pageFile(dir, 'alpha', 3, 1, [userTurn(stamp('hello')), assistantTurn(truncatedBare)])
    const written: Array<{ content: string; meta?: Record<string, unknown> }> = []
    const result = await ingestPages(dir, {
      commit: true,
      deps: {
        overlap: {
          newestCreatedAt: async () => undefined,
          rowsSince: async () => [],
          sourceIds: async () => [],
        },
        commit: async (input) => {
          written.push(
            ...input.messages.map((row) => ({
              content: String(row.content),
              meta: row.metadata,
            })),
          )
          return commitResult(input)
        },
      },
    })
    expect(result.bots[0]?.skippedChanged).toBe(0)
    const assistant = written.find((row) => row.content === truncatedBare)
    expect(assistant?.meta?.read_truncated).toBe(true)
    expect(assistant?.meta?.omitted_chars).toBe(10)
  })
})

describe('ingest-pages dry-run / commit', () => {
  it('prints per-bot counts and writes nothing without --commit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-'))
    pageFile(dir, 'alpha', 2, 1, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 12:00 AM (UTC-4)</timestamp>\n<user_query>\nhello alpha\n</user_query>',
      ),
      assistantTurn('hi alpha'),
    ])
    pageFile(dir, 'alpha', 1, 0, [
      userTurn('[SAND_HIDDEN_PROMPT]\n<system_reminder>stay on task</system_reminder>'),
    ])
    const committed: unknown[] = []
    const result = await ingestPages(dir, {
      commit: false,
      deps: {
        discover: () => discoverModels(),
        commit: async (input) => {
          committed.push(input)
          return {
            session_id: input.sessionId,
            ingested: 0,
            skipped: 0,
            ids: [],
            source: 'grokbot',
            agent: input.agent ?? 'grokbot-alpha',
            channel: 'grokbot',
          }
        },
      },
    })
    expect(result.dryRun).toBe(true)
    expect(result.wrote).toBe(false)
    expect(committed).toHaveLength(0)
    expect(result.bots).toHaveLength(1)
    const bot = result.bots[0]
    expect(bot?.slug).toBe('alpha')
    expect(bot?.session).toBe('grokbot-alpha-v4-backfill')
    expect(bot?.agent).toBe('grokbot-alpha')
    expect(bot?.pages).toBe(2)
    expect(bot?.entriesParsed).toBe(3)
    expect(bot?.droppedSystem).toBeGreaterThan(0)
    expect(bot?.new).toBeGreaterThan(0)
    expect(formatIngestPagesCounts(result)).toMatch(/DRY slug=alpha/)
    expect(formatIngestPagesCounts(result)).toMatch(/dropped_system=/)
    expect(formatIngestPagesCounts(result)).toMatch(/skipped_no_position=/)
    expect(bot?.skippedNoPosition).toBe(0)
    expect(listPageSpoolFiles(dir)).toHaveLength(2)
  })

  it('skips overlap against recent -v4 rows and existing -v4-backfill rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-ov-'))
    pageFile(dir, 'alpha', 3, 2, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 2:00 AM (UTC-4)</timestamp>\n<user_query>\noverlap me\n</user_query>',
      ),
      assistantTurn('fresh reply'),
      assistantTurn('only in the spool'),
    ])
    const newest = new Date('2026-10-03T06:00:00.000Z')
    const store = memoryOverlap(
      [
        {
          role: 'user',
          content: 'overlap me',
          created_at: '2026-10-03T05:50:00.000Z',
        },
        {
          role: 'assistant',
          content: 'fresh reply',
          created_at: '2026-10-03T05:51:00.000Z',
        },
        {
          role: 'assistant',
          content: 'old copy',
          created_at: '2026-10-01T00:00:00.000Z',
        },
      ],
      newest,
    )
    const result = await ingestPages(dir, {
      overlapHours: 48,
      deps: { overlap: store },
    })
    const bot = result.bots[0]
    expect((bot?.skippedOverlap ?? 0) + (bot?.skippedDuplicateHash ?? 0)).toBeGreaterThan(0)
    expect(bot?.new).toBeGreaterThan(0)
    expect(bot?.session).toBe('grokbot-alpha-v4-backfill')
  })

  it('keeps extra copies of a repeated short message after -v4 multiplicity is used up', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-hi-'))
    pageFile(dir, 'alpha', 6, 4, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 4:00 AM (UTC+0)</timestamp>\n<user_query>\nok\n</user_query>',
      ),
      assistantTurn('hi'),
      assistantTurn('hi'),
      assistantTurn('hi'),
    ])
    const newest = new Date('2026-10-03T05:00:00.000Z')
    const store = sessionOverlap({
      'grokbot-alpha-v4': {
        newest,
        rows: [
          { role: 'assistant', content: 'hi', created_at: '2026-10-03T04:50:00.000Z' },
          { role: 'assistant', content: 'hi', created_at: '2026-10-03T04:51:00.000Z' },
        ],
      },
      'grokbot-alpha-v4-backfill': {
        rows: [
          {
            role: 'user',
            content: 'already stored',
            metadata: { source_id: 'readtranscript:alpha:1' },
          },
        ],
      },
    })
    const index = await loadOverlapIndex(
      store,
      { id: ALPHA_ID, session: 'grokbot-alpha', agent: 'grokbot-alpha', persona: 'Alpha' },
      { overlapHours: 48, candidateCreatedAt: ['2026-10-03T04:00:00.000Z'] },
    )
    expect(index.sourceIds.has('readtranscript:alpha:1')).toBe(true)
    expect(index.v4Hits.filter((hit) => hit.hash === hashOf('assistant', 'hi'))).toHaveLength(2)
    const result = await ingestPages(dir, {
      overlapHours: 48,
      deps: { overlap: store },
    })
    const bot = result.bots[0]
    expect(bot?.skippedOverlap).toBe(2)
    expect(bot?.new).toBe(2)
    expect(bot?.skippedNoPosition).toBe(0)
  })

  it('commit INSERTs only and a second run is a no-op', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-w-'))
    pageFile(dir, 'alpha', 4, 3, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 3:00 AM (UTC+5:30)</timestamp>\n<user_query>\nwrite me\n</user_query>',
      ),
      assistantTurn('written'),
    ])
    const existing: OverlapRow[] = []
    const store: OverlapStore = {
      newestCreatedAt: async () => undefined,
      rowsSince: async () => existing,
    }
    const writes: Array<{ sessionId: string; n: number }> = []
    const commit = async (input: {
      sessionId: string
      source?: string
      messages: Array<{
        role: string
        content: string
        metadata?: { source_id?: string; source?: string; backfill?: boolean; capture_source?: string }
      }>
    }) => {
      writes.push({ sessionId: input.sessionId, n: input.messages.length })
      expect(input.source).toBe(BACKFILL_SOURCE)
      for (const row of input.messages) {
        expect(row.metadata?.source_id).toMatch(/^readtranscript:alpha:\d+:\d+$/)
        expect(row.metadata?.source).toBe(BACKFILL_SOURCE)
        expect(row.metadata?.capture_source).toBe(BACKFILL_SOURCE)
        expect(row.metadata?.backfill).toBe(true)
        existing.push({
          role: row.role,
          content: row.content,
          metadata: { source_id: row.metadata?.source_id },
        })
      }
      return {
        session_id: input.sessionId,
        ingested: input.messages.length,
        skipped: 0,
        ids: input.messages.map((_, i) => `id-${String(i)}`),
        source: BACKFILL_SOURCE,
        agent: 'grokbot-alpha',
        channel: 'grokbot',
      }
    }
    const first = await ingestPages(dir, { commit: true, deps: { overlap: store, commit } })
    expect(first.wrote).toBe(true)
    expect(first.dryRun).toBe(false)
    expect(writes[0]?.sessionId).toBe('grokbot-alpha-v4-backfill')
    expect(writes[0]?.n).toBeGreaterThan(0)
    const second = await ingestPages(dir, { commit: true, deps: { overlap: store, commit } })
    expect(second.bots[0]?.new).toBe(0)
    expect(second.bots[0]?.skippedOverlap).toBeGreaterThan(0)
    expect(writes).toHaveLength(1)
  })

  it('counts unknown slugs and malformed pages instead of reporting success', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-bad-'))
    pageFile(dir, 'no-such-bot', 1, 0, [userTurn('orphan')])
    writeFileSync(join(dir, 'alpha-9.txt'), 'not a transcript page\n')
    const result = await ingestPages(dir, { commit: false })
    expect(result.wrote).toBe(false)
    const unknown = result.bots.find((b) => b.slug === 'no-such-bot')
    const alpha = result.bots.find((b) => b.slug === 'alpha')
    expect(unknown?.unknownSlugs).toBe(1)
    expect(unknown?.new).toBe(0)
    expect(alpha?.pagesFailed).toBe(1)
    expect(alpha?.entriesParsed).toBe(0)
    expect(alpha?.new).toBe(0)
    const printed = formatIngestPagesCounts(result)
    expect(printed).toMatch(/unknown_slugs=1/)
    expect(printed).toMatch(/pages_failed=1/)
  })
})

describe('ingest-pages --revision', () => {
  function writeTaggedPage(dir: string) {
    pageFile(dir, 'alpha', 4, 3, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 3:00 AM (UTC+0)</timestamp>\n<user_query>\nwrite me\n</user_query>',
      ),
      assistantTurn('written'),
    ])
  }

  it('keeps the default tag and metadata when --revision is omitted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-rev-default-'))
    writeTaggedPage(dir)
    const written: Array<{ sessionId: string; revision?: unknown }> = []
    const result = await ingestPages(dir, {
      commit: true,
      deps: {
        commit: async (input) => {
          written.push({
            sessionId: input.sessionId,
            revision: input.messages[0]?.metadata?.backfill_revision,
          })
          return commitResult(input)
        },
      },
    })
    expect(result.bots[0]?.session).toBe('grokbot-alpha-v4-backfill')
    expect(written[0]?.sessionId).toBe('grokbot-alpha-v4-backfill')
    expect(written[0]?.revision).toBeUndefined()
    expect(formatIngestPagesCounts(result)).toMatch(/WRITE slug=alpha session=grokbot-alpha-v4-backfill /)
    expect(formatIngestPagesCounts(result)).not.toMatch(/v4-backfill-r2/)
  })

  it('writes the r2 tag, stamps backfill_revision, and does not let -v4-backfill rows suppress it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-rev-r2-'))
    writeTaggedPage(dir)
    const sessions: string[] = []
    const store: OverlapStore = {
      newestCreatedAt: async () => undefined,
      rowsSince: async (sessionKey) => {
        if (sessionKey === 'grokbot-alpha-v4-backfill') {
          return [
            {
              role: 'user',
              content: 'write me',
              metadata: { source_id: 'readtranscript:alpha:3:0', content_hash: hashOf('user', 'write me') },
            },
            {
              role: 'assistant',
              content: 'written',
              metadata: { source_id: 'readtranscript:alpha:4:0', content_hash: hashOf('assistant', 'written') },
            },
          ]
        }
        return []
      },
      sourceIds: async (sessionKey) => {
        sessions.push(`ids:${sessionKey}`)
        if (sessionKey !== 'grokbot-alpha-v4-backfill') return []
        return [
          { sourceId: 'readtranscript:alpha:3:0', contentHash: hashOf('user', 'write me') },
          { sourceId: 'readtranscript:alpha:4:0', contentHash: hashOf('assistant', 'written') },
        ]
      },
    }
    const written: Array<{ sessionId: string; revision?: unknown; sourceId?: unknown }> = []
    const result = await ingestPages(dir, {
      commit: true,
      revision: 'r2',
      deps: {
        overlap: store,
        commit: async (input) => {
          for (const row of input.messages) {
            written.push({
              sessionId: input.sessionId,
              revision: row.metadata?.backfill_revision,
              sourceId: row.metadata?.source_id,
            })
          }
          return commitResult(input)
        },
      },
    })
    expect(sessions).toEqual(['ids:grokbot-alpha-v4-backfill-r2'])
    expect(result.bots[0]?.session).toBe('grokbot-alpha-v4-backfill-r2')
    expect(result.bots[0]?.new).toBeGreaterThan(0)
    expect(result.bots[0]?.skippedOverlap).toBe(0)
    expect(written.every((row) => row.sessionId === 'grokbot-alpha-v4-backfill-r2')).toBe(true)
    expect(written.every((row) => row.revision === 'r2')).toBe(true)
    expect(formatIngestPagesCounts(result)).toMatch(
      /WRITE slug=alpha session=grokbot-alpha-v4-backfill-r2 /,
    )
  })

  it('makes an r2 rerun a no-op against rows already in -v4-backfill-r2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-rev-idemp-'))
    writeTaggedPage(dir)
    const stored = new Map<string, Array<{ sourceId: string; contentHash?: string }>>()
    const store: OverlapStore = {
      newestCreatedAt: async () => undefined,
      rowsSince: async () => [],
      sourceIds: async (sessionKey) => stored.get(sessionKey) ?? [],
    }
    const writes: string[] = []
    const commit = async (input: GrokbotIngestInput) => {
      writes.push(input.sessionId)
      const list = stored.get(input.sessionId) ?? []
      for (const row of input.messages) {
        const sourceId = String(row.metadata?.source_id ?? '')
        const contentHash =
          typeof row.metadata?.content_hash === 'string' ? row.metadata.content_hash : undefined
        list.push(contentHash ? { sourceId, contentHash } : { sourceId })
        expect(row.metadata?.backfill_revision).toBe('r2')
      }
      stored.set(input.sessionId, list)
      return commitResult(input)
    }
    const first = await ingestPages(dir, { commit: true, revision: 'r2', deps: { overlap: store, commit } })
    expect(first.wrote).toBe(true)
    expect(writes).toEqual(['grokbot-alpha-v4-backfill-r2'])
    const second = await ingestPages(dir, { commit: true, revision: 'r2', deps: { overlap: store, commit } })
    expect(second.bots[0]?.session).toBe('grokbot-alpha-v4-backfill-r2')
    expect(second.bots[0]?.new).toBe(0)
    expect(second.bots[0]?.skippedOverlap).toBeGreaterThan(0)
    expect(writes).toHaveLength(1)
    expect(formatIngestPagesCounts(second)).toMatch(
      /WRITE slug=alpha session=grokbot-alpha-v4-backfill-r2 /,
    )
  })

  it('rejects a non-token --revision at the CLI and still prints the r2 session on a dry-run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-rev-cli-'))
    writeTaggedPage(dir)
    const errs: string[] = []
    const err = console.error
    console.error = (...a: unknown[]) => {
      errs.push(a.map(String).join(' '))
    }
    try {
      expect(await cmdIngestPages(['--input', dir, '--revision', 'R2'])).toBe(2)
      expect(await cmdIngestPages(['--input', dir, '--revision', 'r-2'])).toBe(2)
    } finally {
      console.error = err
    }
    expect(errs.join('\n')).toMatch(/lowercase alphanumeric/)
    const dryLogs: string[] = []
    const log = console.log
    console.log = (...a: unknown[]) => {
      dryLogs.push(a.map(String).join(' '))
    }
    try {
      const code = await cmdIngestPages(['--input', dir, '--revision', 'r2', '--dry-run'], {
        loadDeps: async () => ({
          overlap: {
            newestCreatedAt: async () => undefined,
            rowsSince: async () => [],
            sourceIds: async () => [],
          },
        }),
      })
      expect(code).toBe(0)
    } finally {
      console.log = log
    }
    expect(dryLogs.join('\n')).toMatch(/DRY slug=alpha session=grokbot-alpha-v4-backfill-r2 /)
    const help = await captureMain(['help'])
    expect(help.out).toContain('--revision REV')
    expect(help.out).toContain('grokbot-<slug>-v4-backfill-REV')
  })
})

function commitResult(input: GrokbotIngestInput) {
  return {
    session_id: input.sessionId,
    ingested: input.messages.length,
    skipped: 0,
    ids: input.messages.map((_, i) => `id-${String(i)}`),
    source: input.source ?? BACKFILL_SOURCE,
    agent: input.agent ?? 'grokbot-alpha',
    channel: 'grokbot',
  }
}

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

async function withoutPgUrl<T>(fn: () => Promise<T>): Promise<T> {
  const prev = {
    url: process.env.RIVETOS_PG_URL,
    file: process.env.RIVETOS_ENV_FILE,
    root: process.env.RIVETOS_ROOT,
    pages: process.env.GROKBOT_PAGES_DIR,
  }
  const scratch = mkdtempSync(join(tmpdir(), 'gb-pg-env-'))
  delete process.env.RIVETOS_PG_URL
  delete process.env.GROKBOT_PAGES_DIR
  process.env.RIVETOS_ENV_FILE = join(scratch, 'missing.env')
  try {
    return await fn()
  } finally {
    restoreEnv('RIVETOS_PG_URL', prev.url)
    restoreEnv('RIVETOS_ENV_FILE', prev.file)
    restoreEnv('RIVETOS_ROOT', prev.root)
    restoreEnv('GROKBOT_PAGES_DIR', prev.pages)
  }
}

async function captureMain(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const log = console.log
  const error = console.error
  console.log = (...a: unknown[]) => {
    out.push(a.map(String).join(' '))
  }
  console.error = (...a: unknown[]) => {
    err.push(a.map(String).join(' '))
  }
  try {
    const code = await main(argv)
    return { code, out: out.join('\n'), err: err.join('\n') }
  } finally {
    console.log = log
    console.error = error
  }
}

const STAMP_4AM =
  '<timestamp>Saturday, Oct 3, 2026, 4:00 AM (UTC+0)</timestamp>\n<user_query>\nok\n</user_query>'

/** User `ok` at 04:00Z and assistant `Done.` one millisecond later. */
function writeCoincidentTail(dir: string) {
  pageFile(dir, 'alpha', 8, 40, [userTurn(STAMP_4AM), assistantTurn('Done.')])
}

/**
 * Live `-v4` has the same pair minutes earlier (user 03:55Z, assistant 03:50Z).
 * `sessions` records every read so a default run can prove `-v4` was not opened.
 */
function coincidentLiveStore(): { store: OverlapStore; sessions: string[] } {
  const sessions: string[] = []
  const store: OverlapStore = {
    newestCreatedAt: async () => undefined,
    rowsSince: async (sessionKey) => {
      sessions.push(`rows:${sessionKey}`)
      if (sessionKey !== 'grokbot-alpha-v4') return []
      return [
        { role: 'user', content: 'ok', created_at: '2026-10-03T03:55:00.000Z' },
        { role: 'assistant', content: 'Done.', created_at: '2026-10-03T03:50:00.000Z' },
      ]
    },
    sourceIds: async (sessionKey) => {
      sessions.push(`ids:${sessionKey}`)
      return []
    },
  }
  return { store, sessions }
}

describe('ingest-pages review regressions', () => {
  it('orders pages by numeric before, then header position, not the filename', () => {
    expect(
      compareParsedPages(
        { before: 5, path: '/p/b.txt', headerA: 40 },
        { before: 5, path: '/p/a.txt', headerA: 3 },
      ),
    ).toBeGreaterThan(0)
    expect(
      compareParsedPages(
        { before: 1000, path: '/p/alpha-1000.txt', headerA: 1 },
        { before: 999, path: '/p/alpha-999.txt', headerA: 50 },
      ),
    ).toBeGreaterThan(0)

    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-order-'))
    pageFile(dir, 'alpha', 1000, 10, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 4:00 AM (UTC+0)</timestamp>\n<user_query>\nfrom-1000\n</user_query>',
      ),
    ])
    pageFile(dir, 'alpha', 999, 10, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 1:00 AM (UTC+0)</timestamp>\n<user_query>\nfrom-999\n</user_query>',
      ),
    ])
    const listed = listPageSpoolFiles(dir)
    expect(listed.map((file) => file.before)).toEqual([999, 1000])
    const parsed = listed.map((file) => ({
      ...parseInput(readFileSync(file.path, 'utf8'), 'page'),
      sourcePath: file.path,
    }))
    const merged = mergeParsedInputs(parsed)
    expect(JSON.stringify(merged.records)).toContain('from-999')
    expect(JSON.stringify(merged.records)).not.toContain('from-1000')
    expect(merged.conflicts).toEqual([10])
  })

  it('does not let a stale -v4 newest suppress a missed short message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-stale-'))
    pageFile(dir, 'alpha', 8, 20, [
      userTurn(STAMP_4AM),
      userTurn('<user_query>\nok \n</user_query>'),
      userTurn('ok'),
    ])
    const candidateMs = Date.parse('2026-10-03T04:00:00.000Z')
    const oldMs = Date.parse('2026-10-02T04:00:00.000Z')
    const dupMs = Date.parse('2026-10-03T04:10:00.000Z')
    expect(candidateMs - oldMs).toBeGreaterThan(OVERLAP_TIME_TOLERANCE_MS)
    expect(Math.abs(dupMs - candidateMs)).toBeLessThanOrEqual(OVERLAP_TIME_TOLERANCE_MS)
    const v4Rows: OverlapRow[] = [
      { role: 'user', content: 'ok', created_at: '2020-01-01T00:00:00.000Z' },
      { role: 'user', content: 'ok', created_at: '2026-10-02T04:00:00.000Z' },
      { role: 'user', content: 'ok', created_at: '2026-10-03T04:10:00.000Z' },
    ]
    let sinceSeen: Date | undefined
    let untilSeen: Date | undefined
    let newestCalled = false
    const store: OverlapStore = {
      newestCreatedAt: async () => {
        newestCalled = true
        return new Date('2020-01-01T00:00:00.000Z')
      },
      rowsSince: async (sessionKey, _agent, since, until) => {
        if (sessionKey !== 'grokbot-alpha-v4') return []
        sinceSeen = since
        untilSeen = until
        if (!since) return v4Rows
        return v4Rows.filter((row) => new Date(String(row.created_at)).getTime() >= since.getTime())
      },
      sourceIds: async () => [],
    }
    const result = await ingestPages(dir, { overlapHours: 48, deps: { overlap: store } })
    const bot = result.bots[0]
    expect(newestCalled).toBe(false)
    expect(sinceSeen?.toISOString()).toBe(new Date(candidateMs - 48 * 3_600_000).toISOString())
    // Three kept rows share one tag, then +1ms each. The lone in-window "ok"
    // is not a run, so it is inserted. The read still stops at max + tolerance.
    expect(untilSeen?.toISOString()).toBe(
      new Date(Date.parse('2026-10-03T04:00:00.002Z') + OVERLAP_TIME_TOLERANCE_MS).toISOString(),
    )
    expect(bot?.skippedOverlap).toBe(0)
    expect(bot?.new).toBe(3)
  })

  it('overlap-hours 0 does not read or suppress live -v4 rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-zero-'))
    pageFile(dir, 'alpha', 3, 1, [userTurn(STAMP_4AM)])
    let v4Reads = 0
    const store: OverlapStore = {
      newestCreatedAt: async () => new Date('2026-10-03T04:00:00.000Z'),
      rowsSince: async (sessionKey) => {
        if (sessionKey === 'grokbot-alpha-v4') v4Reads += 1
        return [{ role: 'user', content: 'ok', created_at: '2026-10-03T04:00:00.000Z' }]
      },
      sourceIds: async () => [],
    }
    const result = await ingestPages(dir, { overlapHours: 0, deps: { overlap: store } })
    expect(v4Reads).toBe(0)
    expect(result.bots[0]?.skippedOverlap).toBe(0)
    expect(result.bots[0]?.new).toBe(1)
  })

  it('carries a hidden turn tag onto later kept rows, not the run wall clock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-hidden-'))
    pageFile(dir, 'alpha', 1, 0, [
      userTurn(
        '[SAND_HIDDEN_PROMPT]\n<timestamp>Saturday, Oct 3, 2026, 1:00 AM (UTC+0)</timestamp>\n[first run]\nwelcome',
      ),
      assistantTurn('kept after hidden'),
      userTurn('<user_query>\nstill kept\n</user_query>'),
    ])
    const written: Array<{ content: string; createdAt?: string }> = []
    await ingestPages(dir, {
      commit: true,
      deps: {
        commit: async (input) => {
          for (const row of input.messages) {
            const createdAt = row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt
            written.push({ content: row.content, createdAt })
          }
          return commitResult(input)
        },
      },
    })
    expect(written.some((row) => row.content.includes('welcome'))).toBe(false)
    expect(written.find((row) => row.content === 'kept after hidden')?.createdAt).toBe(
      '2026-10-03T01:00:00.000Z',
    )
    expect(written.find((row) => row.content.includes('still kept'))?.createdAt).toBe(
      '2026-10-03T01:00:00.001Z',
    )
  })

  it('completes a partially inserted position and ignores legacy source ids', async () => {
    const legacyOnly = filterOverlap(
      [msg('assistant', 'only', 'readtranscript:alpha:5:0', { position: 5 })],
      { sourceIds: new Map([['readtranscript:alpha:5', undefined]]), v4Hits: [] },
    )
    expect(legacyOnly.kept).toHaveLength(1)
    expect(legacyOnly.skippedOverlap).toBe(0)
    const partial = filterOverlap(
      [
        msg('assistant', 'text', 'readtranscript:alpha:5:0', { position: 5 }),
        msg('assistant', 'tool', 'readtranscript:alpha:5:1', { position: 5 }),
      ],
      { sourceIds: new Map([['readtranscript:alpha:5:0', undefined]]), v4Hits: [] },
    )
    expect(partial.kept.map((m) => m.metadata?.source_id)).toEqual(['readtranscript:alpha:5:1'])
    expect(partial.skippedChanged).toBe(0)

    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-sub-'))
    pageFile(dir, 'alpha', 4, 3, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 3:00 AM (UTC+0)</timestamp>\n<user_query>\nwrite me\n</user_query>',
      ),
      {
        role: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'using a tool' },
            { type: 'tool_use', name: 'shell', input: { cmd: 'ls', flag: true } },
          ],
        },
      },
    ])
    const stored = new Set<string>()
    const commits: string[][] = []
    const store: OverlapStore = {
      newestCreatedAt: async () => undefined,
      rowsSince: async () => [],
      sourceIds: async () => [...stored].map((sourceId) => ({ sourceId })),
    }
    const commit = async (input: GrokbotIngestInput) => {
      const ids = input.messages.map((row) => String(row.metadata?.source_id ?? ''))
      commits.push(ids)
      if (commits.length === 1) {
        for (const id of ids) if (id.endsWith(':0')) stored.add(id)
      }
      return commitResult(input)
    }
    await ingestPages(dir, { commit: true, deps: { overlap: store, commit } })
    await ingestPages(dir, { commit: true, deps: { overlap: store, commit } })
    expect(commits[0]?.some((id) => id.endsWith(':1'))).toBe(true)
    expect(commits[1]?.length).toBeGreaterThan(0)
    expect(commits[1]?.every((id) => id.endsWith(':1'))).toBe(true)
    expect(commits[1]?.some((id) => stored.has(id))).toBe(false)
  })

  it('points a truncated row at the numerically earlier page', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-ptr-'))
    const huge = 'h'.repeat(CONTENT_LIMIT + 32)
    const records = [
      userTurn(
        `<timestamp>Saturday, Oct 3, 2026, 4:00 AM (UTC+0)</timestamp>\n<user_query>\n${huge}\n</user_query>`,
      ),
    ]
    pageFile(dir, 'alpha', 1000, 10, records)
    pageFile(dir, 'alpha', 999, 10, records)
    let path = ''
    let line: unknown
    await ingestPages(dir, {
      commit: true,
      deps: {
        commit: async (input) => {
          const row = input.messages.find((message) => message.metadata?.truncated === true)
          path = String(row?.metadata?.session_jsonl_path ?? '')
          line = row?.metadata?.session_jsonl_line
          return commitResult(input)
        },
      },
    })
    expect(path).toBe(resolve(join(dir, 'alpha-999.txt')))
    expect(typeof line).toBe('number')
  })

  it('reuses the catalog already passed in and does not rescan agentsDir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-cat-'))
    pageFile(dir, 'alpha', 1, 0, [userTurn(STAMP_4AM)])
    const catalog = discoverModels()
    let calls = 0
    const direct = identityForSlug('alpha', { agentsDir: '/no/such/agents/dir', catalog })
    expect(direct?.agent).toBe('grokbot-alpha')
    const result = await ingestPages(dir, {
      agentsDir: '/no/such/agents/dir',
      deps: {
        discover: () => {
          calls += 1
          return catalog
        },
      },
    })
    expect(calls).toBe(1)
    expect(result.bots[0]?.slug).toBe('alpha')
    expect(result.bots[0]?.unknownSlugs).toBe(0)
    expect(formatIngestPagesCounts(result)).not.toContain('overlap=unavailable')
  })

  it('blocks the conflicting bot and still commits the others', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-conflict-'))
    pageFile(dir, 'alpha', 1, 10, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 4:00 AM (UTC+0)</timestamp>\n<user_query>\nfrom-a1\n</user_query>',
      ),
    ])
    pageFile(dir, 'alpha', 2, 10, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 4:00 AM (UTC+0)</timestamp>\n<user_query>\nfrom-a2\n</user_query>',
      ),
    ])
    pageFile(dir, 'beta', 3, 0, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 5:00 AM (UTC+0)</timestamp>\n<user_query>\nbeta ok\n</user_query>',
      ),
    ])
    const sessions: string[] = []
    const errs: string[] = []
    const err = console.error
    console.error = (...a: unknown[]) => {
      errs.push(a.map(String).join(' '))
    }
    try {
      const code = await cmdIngestPages(['--input', dir, '--commit'], {
        loadDeps: async () => ({
          overlap: {
            newestCreatedAt: async () => undefined,
            rowsSince: async () => [],
          },
          commit: async (input) => {
            sessions.push(input.sessionId)
            return commitResult(input)
          },
        }),
      })
      expect(code).toBe(3)
    } finally {
      console.error = err
    }
    expect(sessions).toEqual(['grokbot-beta-v4-backfill'])
    const text = errs.join('\n')
    expect(text).toContain('Nothing written for this bot')
    expect(text).toContain('Other bots in this run are still ingested')
    expect(text).not.toMatch(/Nothing written\. Investigate/)
  })

  it('exits 2 for a bad --input, an unknown slug, and a malformed page', async () => {
    await withoutPgUrl(async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gb-pages-cli-'))
      const missing = await captureMain(['ingest-pages', '--input', join(dir, 'nope')])
      expect(missing.code).toBe(2)
      expect(missing.err).toMatch(/cannot read --input/)
      const file = join(dir, 'not-a-dir.txt')
      writeFileSync(file, 'x')
      const notDir = await captureMain(['ingest-pages', '--input', file])
      expect(notDir.code).toBe(2)
      expect(notDir.err).toMatch(/not a directory/)
      const bad = mkdtempSync(join(tmpdir(), 'gb-pages-malformed-'))
      writeFileSync(join(bad, 'alpha-9.txt'), 'not a transcript page\n')
      pageFile(bad, 'no-such-bot', 1, 0, [userTurn('orphan')])
      const failed = await captureMain(['ingest-pages', '--input', bad])
      expect(failed.code).toBe(2)
      expect(failed.out).toMatch(/pages_failed=1/)
      expect(failed.out).toMatch(/unknown_slugs=1/)
    })
  })

  it('says overlap is unavailable only when the CLI has no database URL', async () => {
    await withoutPgUrl(async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gb-pages-nounurl-'))
      pageFile(dir, 'alpha', 1, 0, [userTurn(STAMP_4AM)])
      const got = await captureMain(['ingest-pages', '--input', dir, '--commit', '--dry-run'])
      expect(got.code).toBe(0)
      expect(got.out).toContain('overlap=unavailable (no RIVETOS_PG_URL)')
      expect(got.err).toMatch(/--dry-run overrides --commit/)
    })
  })

  it('surfaces a commit failure and still closes the overlap pool', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-close-'))
    let closed = false
    let sawCommit = true
    const errs: string[] = []
    const err = console.error
    console.error = (...a: unknown[]) => {
      errs.push(a.map(String).join(' '))
    }
    try {
      const code = await cmdIngestPages(['--input', dir, '--commit'], {
        loadDeps: async (commit) => {
          sawCommit = commit
          return {
            commitError: 'ingest-pages --commit failed: memory-postgres is not built (plugins/memory/postgres)',
            overlap: {
              newestCreatedAt: async () => undefined,
              rowsSince: async () => [],
              close: async () => {
                closed = true
              },
            },
          }
        },
      })
      expect(code).toBe(2)
    } finally {
      console.error = err
    }
    expect(sawCommit).toBe(true)
    expect(closed).toBe(true)
    const text = errs.join('\n')
    expect(text).toMatch(/memory-postgres is not built/)
    expect(text).not.toMatch(/needs RIVETOS_PG_URL/)
  })

  it('resolves the dev fallback to plugins/memory/postgres and names that path', () => {
    const packageDir = '/tmp/capture-pkg'
    const local = resolve(packageDir, '../../../..', 'plugins/memory/postgres/dist/index.js')
    expect(
      resolveMemoryPostgresEntry((path) => path === local, {
        root: '/opt/missing',
        packageDir,
      }),
    ).toBe(local)
    expect(() => resolveMemoryPostgresEntry(() => false, { root: '/opt/missing', packageDir })).toThrow(
      /memory-postgres is not built/,
    )
    expect(() => resolveMemoryPostgresEntry(() => false)).toThrow(/plugins\/memory\/postgres/)
  })

  it('inserts a missed tail that only hash-matches a live row outside the spool', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-tail-'))
    pageFile(dir, 'alpha', 8, 40, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 4:00 AM (UTC+0)</timestamp>\n<user_query>\ncontinue\n</user_query>',
      ),
    ])
    const store: OverlapStore = {
      newestCreatedAt: async () => new Date('2026-10-03T03:40:00.000Z'),
      rowsSince: async (sessionKey) => {
        if (sessionKey !== 'grokbot-alpha-v4') return []
        return [{ role: 'user', content: 'continue', created_at: '2026-10-03T03:40:00.000Z' }]
      },
      sourceIds: async () => [],
    }
    const result = await ingestPages(dir, { overlapHours: 48, deps: { overlap: store } })
    expect(result.bots[0]?.skippedOverlap).toBe(0)
    expect(result.bots[0]?.new).toBe(1)
  })

  it('suppresses a run of consecutive hash matches and inserts a lone one', () => {
    const ok = hashOf('user', 'ok')
    const ms = Date.parse(WHEN)
    const hit = (hash: string, at = ms) => ({ hash, createdAtMs: at })
    const three = filterOverlap(
      [
        msg('user', 'ok', 'readtranscript:alpha:1:0', { position: 1, created_at: WHEN }),
        msg('user', 'ok', 'readtranscript:alpha:2:0', { position: 2, created_at: WHEN }),
        msg('user', 'ok', 'readtranscript:alpha:3:0', { position: 3, created_at: WHEN }),
      ],
      { sourceIds: new Map(), v4Hits: [hit(ok), hit(ok, ms + 1), hit(ok, ms + 2)] },
    )
    expect(three.skippedOverlap).toBe(3)
    expect(three.kept).toHaveLength(0)

    const two = filterOverlap(
      [
        msg('user', 'ok', 'readtranscript:alpha:1:0', { position: 1, created_at: WHEN }),
        msg('user', 'ok', 'readtranscript:alpha:2:0', { position: 2, created_at: WHEN }),
      ],
      { sourceIds: new Map(), v4Hits: [hit(ok), hit(ok, ms + 1)] },
    )
    expect(two.skippedOverlap).toBe(2)
    expect(two.kept).toHaveLength(0)

    const lone = filterOverlap(
      [
        msg('user', 'other', 'readtranscript:alpha:1:0', { position: 1, created_at: WHEN }),
        msg('user', 'ok', 'readtranscript:alpha:2:0', { position: 2, created_at: WHEN }),
        msg('user', 'other', 'readtranscript:alpha:3:0', { position: 3, created_at: WHEN }),
      ],
      { sourceIds: new Map(), v4Hits: [hit(ok)] },
    )
    expect(lone.skippedOverlap).toBe(0)
    expect(lone.kept).toHaveLength(3)

    // The early lone match must not consume the copies a later run needs.
    const released = filterOverlap(
      [
        msg('user', 'ok', 'readtranscript:alpha:1:0', { position: 1, created_at: WHEN }),
        msg('user', 'other', 'readtranscript:alpha:2:0', { position: 2, created_at: WHEN }),
        msg('user', 'ok', 'readtranscript:alpha:3:0', { position: 3, created_at: WHEN }),
        msg('user', 'ok', 'readtranscript:alpha:4:0', { position: 4, created_at: WHEN }),
      ],
      { sourceIds: new Map(), v4Hits: [hit(ok), hit(ok, ms + 1)] },
    )
    expect(released.skippedOverlap).toBe(2)
    expect(released.kept.map((m) => m.metadata?.source_id)).toEqual([
      'readtranscript:alpha:1:0',
      'readtranscript:alpha:2:0',
    ])
  })

  it('skips a matching content digest quietly and counts a different one', () => {
    const same = hashOf('assistant', 'stored')
    const quiet = filterOverlap(
      [msg('assistant', 'stored', 'readtranscript:alpha:5:0', { position: 5, created_at: WHEN })],
      { sourceIds: new Map([['readtranscript:alpha:5:0', same]]), v4Hits: [] },
    )
    expect(quiet.kept).toHaveLength(0)
    expect(quiet.skippedOverlap).toBe(1)
    expect(quiet.skippedChanged).toBe(0)

    const drifted = filterOverlap(
      [
        msg('assistant', 'rewritten', 'readtranscript:alpha:5:0', { position: 5, created_at: WHEN }),
        msg('assistant', 'fresh', 'readtranscript:alpha:6:0', { position: 6, created_at: WHEN }),
      ],
      { sourceIds: new Map([['readtranscript:alpha:5:0', same]]), v4Hits: [] },
    )
    expect(drifted.skippedChanged).toBe(0)
    expect(drifted.changedPositions).toEqual([])
    expect(drifted.skippedOverlap).toBe(0)
    expect(drifted.kept.map((m) => m.metadata?.source_id)).toEqual([
      'readtranscript:alpha:5:0',
      'readtranscript:alpha:6:0',
    ])
    expect(drifted.kept.map((m) => m.content)).toEqual(['rewritten', 'fresh'])
  })

  it('appends when a stored source id digest differs instead of treating it as CHANGED', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-drift-'))
    pageFile(dir, 'alpha', 4, 3, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 3:00 AM (UTC+0)</timestamp>\n<user_query>\nwrite me\n</user_query>',
      ),
      assistantTurn('written'),
    ])
    const written: string[] = []
    const errs: string[] = []
    const err = console.error
    console.error = (...a: unknown[]) => {
      errs.push(a.map(String).join(' '))
    }
    try {
      const code = await cmdIngestPages(['--input', dir, '--commit'], {
        loadDeps: async () => ({
          overlap: {
            newestCreatedAt: async () => undefined,
            rowsSince: async () => [],
            sourceIds: async () => [
              { sourceId: 'readtranscript:alpha:3:0', contentHash: 'not-the-stored-digest' },
            ],
          },
          commit: async (input) => {
            written.push(...input.messages.map((row) => String(row.metadata?.source_id ?? '')))
            expect(input.messages.some((row) => row.metadata?.content_hash)).toBe(true)
            return commitResult(input)
          },
        }),
      })
      expect(code).toBe(0)
    } finally {
      console.error = err
    }
    expect(written).toEqual(['readtranscript:alpha:3:0', 'readtranscript:alpha:4:0'])
    expect(errs.join('\n')).not.toContain('CHANGED')
    const dryErrs: string[] = []
    console.error = (...a: unknown[]) => {
      dryErrs.push(a.map(String).join(' '))
    }
    try {
      const dry = await cmdIngestPages(['--input', dir, '--dry-run'], {
        loadDeps: async () => ({
          overlap: {
            newestCreatedAt: async () => undefined,
            rowsSince: async () => [],
            sourceIds: async () => [
              { sourceId: 'readtranscript:alpha:3:0', contentHash: 'not-the-stored-digest' },
            ],
          },
        }),
      })
      expect(dry).toBe(0)
    } finally {
      console.error = err
    }
    expect(dryErrs.join('\n')).not.toContain('CHANGED')
  })

  it('treats a missing or empty overlap-hours flag or env as 0, not 48', async () => {
    expect(DEFAULT_BACKFILL_OVERLAP_HOURS).toBe(0)
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-empty-hours-'))
    pageFile(dir, 'alpha', 3, 1, [userTurn(STAMP_4AM)])
    const prev = process.env.GROKBOT_BACKFILL_OVERLAP_HOURS
    const candidateMs = Date.parse('2026-10-03T04:00:00.000Z')
    try {
      for (const argv of [['--input', dir, '--overlap-hours='], ['--input', dir]] as const) {
        for (const env of ['', '   ']) {
          let v4Reads = 0
          process.env.GROKBOT_BACKFILL_OVERLAP_HOURS = env
          const code = await cmdIngestPages([...argv], {
            loadDeps: async () => ({
              overlap: {
                newestCreatedAt: async () => undefined,
                rowsSince: async (sessionKey) => {
                  if (sessionKey === 'grokbot-alpha-v4') v4Reads += 1
                  return [{ role: 'user', content: 'ok', created_at: '2026-10-03T03:55:00.000Z' }]
                },
                sourceIds: async () => [],
              },
            }),
          })
          expect(code).toBe(0)
          expect(v4Reads).toBe(0)
        }
      }

      let since: Date | undefined
      let v4Reads = 0
      const readV4 = async (argv: string[]) => {
        since = undefined
        v4Reads = 0
        return cmdIngestPages(argv, {
          loadDeps: async () => ({
            overlap: {
              newestCreatedAt: async () => undefined,
              rowsSince: async (sessionKey, _agent, bound) => {
                if (sessionKey === 'grokbot-alpha-v4') {
                  v4Reads += 1
                  since = bound
                }
                return []
              },
              sourceIds: async () => [],
            },
          }),
        })
      }
      process.env.GROKBOT_BACKFILL_OVERLAP_HOURS = '48'
      expect(await readV4(['--input', dir])).toBe(0)
      expect(v4Reads).toBe(1)
      expect(since?.toISOString()).toBe(new Date(candidateMs - 48 * 3_600_000).toISOString())

      process.env.GROKBOT_BACKFILL_OVERLAP_HOURS = ''
      expect(await readV4(['--input', dir, '--overlap-hours=48'])).toBe(0)
      expect(v4Reads).toBe(1)
      expect(since?.toISOString()).toBe(new Date(candidateMs - 48 * 3_600_000).toISOString())

      // An explicit 0 wins over a positive env and does not read -v4.
      process.env.GROKBOT_BACKFILL_OVERLAP_HOURS = '48'
      expect(await readV4(['--input', dir, '--overlap-hours=0'])).toBe(0)
      expect(v4Reads).toBe(0)
    } finally {
      restoreEnv('GROKBOT_BACKFILL_OVERLAP_HOURS', prev)
    }
    const help = await captureMain(['help'])
    const helpText = help.out.replace(/\s+/g, ' ')
    expect(helpText).toContain('appear in both -vN and -vN-backfill')
    expect(helpText).toContain(
      'trades that for a risk of dropping a missed row when two or more consecutive missed rows coincide with rows -vN has within 60 minutes',
    )
    expect(helpText).toContain('default 0')
    expect(helpText).not.toContain('is 48')
  })

  it('does not read -v4 by default when a coincident ok/Done tail is already live', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-coincident-off-'))
    writeCoincidentTail(dir)
    const { store, sessions } = coincidentLiveStore()
    const result = await ingestPages(dir, { deps: { overlap: store } })
    expect(sessions.some((call) => call.includes('grokbot-alpha-v4') && !call.includes('backfill'))).toBe(
      false,
    )
    expect(result.bots[0]?.skippedOverlap).toBe(0)
    expect(result.bots[0]?.new).toBe(2)
  })

  it('still suppresses a coincident ok/Done run when --overlap-hours 48 is set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-coincident-on-'))
    writeCoincidentTail(dir)
    const { store, sessions } = coincidentLiveStore()
    const result = await ingestPages(dir, { overlapHours: 48, deps: { overlap: store } })
    expect(sessions).toContain('rows:grokbot-alpha-v4')
    expect(result.bots[0]?.skippedOverlap).toBe(2)
    expect(result.bots[0]?.new).toBe(0)
  })

  it('quiet-skips a source_id when any stored digest matches', async () => {
    const stored = hashOf('assistant', 'stored')
    const other = hashOf('assistant', 'other')
    const ident = {
      id: ALPHA_ID,
      session: 'grokbot-alpha',
      agent: 'grokbot-alpha',
      persona: 'Alpha',
    }
    const rowsFor = (first: string, second: string) =>
      [
        { sourceId: 'readtranscript:alpha:5:0', contentHash: first },
        { sourceId: 'readtranscript:alpha:5:0', contentHash: second },
      ] as const
    const load = (first: string, second: string) =>
      loadOverlapIndex(
        {
          newestCreatedAt: async () => undefined,
          rowsSince: async () => [],
          sourceIds: async () => rowsFor(first, second).map((row) => ({ ...row })),
        },
        ident,
        { overlapHours: 0 },
      )
    const forward = await load(other, stored)
    const reverse = await load(stored, other)
    const expected = [other, stored].sort()
    expect(forward.sourceIds.get('readtranscript:alpha:5:0')).toEqual(expected)
    expect(reverse.sourceIds.get('readtranscript:alpha:5:0')).toEqual(expected)

    const matchLater = filterOverlap(
      [msg('assistant', 'stored', 'readtranscript:alpha:5:0', { position: 5, created_at: WHEN })],
      forward,
    )
    expect(matchLater.skippedChanged).toBe(0)
    expect(matchLater.skippedOverlap).toBe(1)
    expect(matchLater.kept).toHaveLength(0)

    const matchFirst = filterOverlap(
      [msg('assistant', 'other', 'readtranscript:alpha:5:0', { position: 5, created_at: WHEN })],
      forward,
    )
    expect(matchFirst.skippedChanged).toBe(0)
    expect(matchFirst.kept).toHaveLength(0)

    const matchNone = filterOverlap(
      [msg('assistant', 'rewritten', 'readtranscript:alpha:5:0', { position: 5, created_at: WHEN })],
      forward,
    )
    expect(matchNone.skippedChanged).toBe(0)
    expect(matchNone.changedPositions).toEqual([])
    expect(matchNone.kept.map((m) => m.content)).toEqual(['rewritten'])

    // A missing digest does not wildcard-match once any concrete digest exists.
    const mixed = await loadOverlapIndex(
      {
        newestCreatedAt: async () => undefined,
        rowsSince: async () => [],
        sourceIds: async () => [
          { sourceId: 'readtranscript:alpha:7:0' },
          { sourceId: 'readtranscript:alpha:7:0', contentHash: stored },
        ],
      },
      ident,
      { overlapHours: 0 },
    )
    expect(mixed.sourceIds.get('readtranscript:alpha:7:0')).toBe(stored)
    const mixedMiss = filterOverlap(
      [msg('assistant', 'rewritten', 'readtranscript:alpha:7:0', { position: 7, created_at: WHEN })],
      mixed,
    )
    expect(mixedMiss.skippedChanged).toBe(0)
    expect(mixedMiss.kept.map((m) => m.content)).toEqual(['rewritten'])
  })

  it('exits 2 when a parse or roster failure shares a run with drift or conflicts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-exit-prec-'))
    pageFile(dir, 'alpha', 4, 3, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 3:00 AM (UTC+0)</timestamp>\n<user_query>\nwrite me\n</user_query>',
      ),
      assistantTurn('written'),
    ])
    writeFileSync(join(dir, 'alpha-9.txt'), 'not a transcript page\n')
    pageFile(dir, 'beta', 1, 10, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 4:00 AM (UTC+0)</timestamp>\n<user_query>\nfrom-a1\n</user_query>',
      ),
    ])
    pageFile(dir, 'beta', 2, 10, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 4:00 AM (UTC+0)</timestamp>\n<user_query>\nfrom-a2\n</user_query>',
      ),
    ])
    pageFile(dir, 'no-such-bot', 1, 0, [userTurn('orphan')])
    const errs: string[] = []
    const err = console.error
    console.error = (...a: unknown[]) => {
      errs.push(a.map(String).join(' '))
    }
    try {
      const code = await cmdIngestPages(['--input', dir, '--dry-run'], {
        loadDeps: async () => ({
          overlap: {
            newestCreatedAt: async () => undefined,
            rowsSince: async () => [],
            sourceIds: async () => [
              { sourceId: 'readtranscript:alpha:3:0', contentHash: 'not-the-stored-digest' },
            ],
          },
        }),
      })
      expect(code).toBe(2)
    } finally {
      console.error = err
    }
    const text = errs.join('\n')
    expect(text).toContain('SKIP malformed page alpha-9.txt')
    expect(text).not.toContain('CHANGED slug=alpha')
    expect(text).toContain('CONFLICT slug=beta')
    expect(text).toContain('SKIP unknown slug: no-such-bot')
  })

  it('redacts DNS hosts, unbracketed IPv6, and any scheme URL', () => {
    const dns = redactConnectionDetails('getaddrinfo ENOTFOUND db.example')
    expect(dns).toMatch(/ENOTFOUND/)
    expect(dns).not.toContain('db.example')

    const again = redactConnectionDetails('getaddrinfo EAI_AGAIN cache.example')
    expect(again).toMatch(/EAI_AGAIN/)
    expect(again).not.toContain('cache.example')

    const bare = redactConnectionDetails('lookup failed ENOTFOUND localhost')
    expect(bare).toMatch(/ENOTFOUND/)
    expect(bare).not.toContain('localhost')

    const v6 = redactConnectionDetails('connect ECONNREFUSED ::1:5432')
    expect(v6).toMatch(/ECONNREFUSED/)
    expect(v6).not.toContain('::1')
    expect(v6).not.toContain('5432')

    const v6long = redactConnectionDetails('connect ECONNREFUSED 2001:db8::1:5432')
    expect(v6long).toMatch(/ECONNREFUSED/)
    expect(v6long).not.toContain('2001:db8')
    expect(v6long).not.toContain('5432')

    const url = redactConnectionDetails(
      'refused https://user:secret@files.example/db and redis://:pw@cache.example:6379/0',
    )
    expect(url).not.toContain('https://')
    expect(url).not.toContain('redis://')
    expect(url).not.toContain('files.example')
    expect(url).not.toContain('cache.example')
    expect(url).not.toContain('secret')
    expect(url).not.toContain('6379')

    expect(redactConnectionDetails('Error at src/cli.ts:790')).toContain('src/cli.ts:790')
    expect(redactConnectionDetails('skipped at 2026-10-03T04:00:00.000Z')).toContain(
      '2026-10-03T04:00:00.000Z',
    )
  })

  it('exits 3 for page conflicts on a dry-run, and the help says so', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-dry-conflict-'))
    pageFile(dir, 'alpha', 1, 10, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 4:00 AM (UTC+0)</timestamp>\n<user_query>\nfrom-a1\n</user_query>',
      ),
    ])
    pageFile(dir, 'alpha', 2, 10, [
      userTurn(
        '<timestamp>Saturday, Oct 3, 2026, 4:00 AM (UTC+0)</timestamp>\n<user_query>\nfrom-a2\n</user_query>',
      ),
    ])
    const sessions: string[] = []
    const code = await cmdIngestPages(['--input', dir, '--dry-run'], {
      loadDeps: async () => ({
        overlap: {
          newestCreatedAt: async () => undefined,
          rowsSince: async () => [],
        },
        commit: async (input) => {
          sessions.push(input.sessionId)
          return commitResult(input)
        },
      }),
    })
    expect(code).toBe(3)
    expect(sessions).toEqual([])
    const help = await captureMain(['help'])
    expect(help.out).toContain('Page conflicts exit 3 on a dry-run and on --commit')
  })

  it('strips connection strings and host:port from commit failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-pages-redact-'))
    const leak =
      'connect ECONNREFUSED 192.0.2.10:5432 postgres://user:pw@db.example:5432/app'
    const errs: string[] = []
    const err = console.error
    console.error = (...a: unknown[]) => {
      errs.push(a.map(String).join(' '))
    }
    try {
      const code = await cmdIngestPages(['--input', dir, '--commit'], {
        loadDeps: async () => ({
          commitError: `ingest-pages --commit failed: ${leak}`,
          overlap: {
            newestCreatedAt: async () => undefined,
            rowsSince: async () => [],
            close: async () => undefined,
          },
        }),
      })
      expect(code).toBe(2)
    } finally {
      console.error = err
    }
    const text = errs.join('\n')
    expect(text).toMatch(/ECONNREFUSED/)
    expect(text).not.toContain('postgres://')
    expect(text).not.toContain('192.0.2.10')
    expect(text).not.toContain('db.example')
    expect(text).not.toContain('user:pw')
    expect(text).not.toContain(':5432')

    pageFile(dir, 'alpha', 1, 0, [userTurn(STAMP_4AM)])
    const thrown: string[] = []
    console.error = (...a: unknown[]) => {
      thrown.push(a.map(String).join(' '))
    }
    try {
      const code = await cmdIngestPages(['--input', dir, '--commit'], {
        loadDeps: async () => ({
          overlap: {
            newestCreatedAt: async () => undefined,
            rowsSince: async () => [],
            sourceIds: async () => [],
          },
          commit: async () => {
            const error = new Error(leak)
            error.name = 'AggregateError'
            throw error
          },
        }),
      })
      expect(code).toBe(2)
    } finally {
      console.error = err
    }
    const thrownText = thrown.join('\n')
    expect(thrownText).toMatch(/AggregateError/)
    expect(thrownText).toMatch(/ECONNREFUSED/)
    expect(thrownText).not.toContain('postgres://')
    expect(thrownText).not.toContain('192.0.2.10')
    expect(thrownText).not.toContain('db.example')
    expect(thrownText).not.toContain('user:pw')
  })
})
