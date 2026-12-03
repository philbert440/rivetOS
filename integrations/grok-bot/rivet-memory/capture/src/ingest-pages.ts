/**
 * ReadTranscript page ingest → <session>-v4-backfill
 * (or <session>-v4-backfill-<rev> when --revision is set, or
 * <session>-v4-live when --live is set).
 *
 * Pages are dumped as <bot-slug>-<before>.txt. Positions are conversation
 * indices, not store.db seq. Timestamps come only from user `<timestamp>`
 * tags (any UTC offset) and are carried forward, including tags that sat on
 * a record the normalizer later dropped. Rows before the first parsable tag
 * are skipped and never stamped with the backfill run's wall clock. Every
 * kept row is marked ts_approx=true. Hidden system / agent wakes follow the
 * v4 normalizer, then system rows are dropped from this tag. Nothing is
 * folded into plain -v4.
 *
 * Session identity is content-hash + occurrence, not page position.
 * ReadTranscript JSON lines have no stable message id (role + parts only),
 * and the header's A–B of T numbering moves when hidden/injected slots
 * appear or disappear. `readtranscript:<slug>:<position>:<sub>` is
 * ordering metadata only. An incoming row is skipped when a stored
 * occurrence of the same content digest remains; a later copy of the
 * same text is kept. A position/source_id collision with different
 * content is not CHANGED — it is treated as a new occurrence and
 * appended. Numeric watermarks (lastIngestedPosition, lastSeenTotal)
 * are hints for the fetch loop, not the resume key.
 *
 * ReadTranscript may truncate a long field with
 * `[... N chars omitted; call ReadTranscript(... char_offset=O ...) to read more]`.
 * A truncated incoming row matches a stored row when the stored identity
 * text's first O characters equal the kept prefix and stored length is
 * O+N. That consumes the stored occurrence (not skipped_changed). A
 * truncated row with no matching stored full version is still inserted
 * and stamped `read_truncated` — ingest-pages does not follow char_offset.
 *
 * Hash suppression against live `-v4` is off unless overlap hours are a
 * positive number. The default, 0, does not read `-v4`: every parsed row
 * that is not already in `-vN-backfill` by content hash (or exact
 * source_id when a legacy row has no computable hash) is written, so a
 * row live capture also has is stored in both sessions. A positive
 * window drops a hash+time match only when an adjacent candidate is also
 * a tentative match (a run). A lone match is still inserted. A run can
 * drop a missed row when two or more consecutive missed rows coincide
 * with live rows within 60 minutes.
 */
import { createHash } from 'node:crypto'
import { readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { eventIdFromContent, type CaptureMessage } from '@rivetos/capture-core'
import pg from 'pg'
import {
  discoverModels,
  identityForSlug,
  loadIdentityConfig,
  personaSlugFromIdentity,
  type DiscoverResult,
} from './identity.js'
import type { GrokbotIngestInput, GrokbotIngestResult } from './ingest-rows.js'
import { clampCreatedAt, toIngestRows, type TimeClock } from './normalize.js'
import { normalizePages } from './pages.js'
import { partText, recordParts, recordRole } from './parse.js'
import { READONLY_POOL_OPTIONS, wrapReadOnlyClient } from './pg-readonly.js'
import { extractTimestampTag } from './timestamps.js'
import { applySpoolConsensus, inspectPageFiles, toParsedInput } from './page-validate.js'
import {
  DEFAULT_BACKFILL_OVERLAP_HOURS,
  ORDINAL_STRIDE,
  SESSION_SUFFIX_V4,
  sessionBackfillSuffix,
  sessionLiveSuffix,
  type BotIdentity,
  type ParsedInput,
} from './types.js'

export const PAGE_FILE_RE = /^(.+)-(\d+)\.txt$/i
export const BACKFILL_SOURCE = 'grokbot-readtranscript-backfill'

/**
 * Live `-v4` `created_at` is the real clock; backfill times are the last user
 * tag, carried forward across the turn (then bumped 1ms so they stay ordered).
 * 60 minutes covers one long tool-using turn — a live row can land well after
 * its tag — without treating the same short text from a previous day as the
 * same occurrence. Used only when overlap hours are positive. An isolated
 * match inside that window is still inserted; a run of adjacent tentative
 * matches is suppressed and can drop a coincident missed tail.
 */
export const OVERLAP_TIME_TOLERANCE_MS = 60 * 60 * 1000

export interface PageSpoolFile {
  path: string
  slug: string
  before: number
}

export interface OverlapRow {
  role: string
  content: string
  tool_name?: string | null
  tool_args?: unknown
  tool_result?: string | null
  created_at?: string | Date | null
  metadata?: Record<string, unknown> | null
}

/** One stored backfill idempotence key, plus its content digest when present. */
export interface StoredSourceId {
  sourceId: string
  /** Absent when the stored row has no `metadata.content_hash`. */
  contentHash?: string
}

export interface OverlapStore {
  newestCreatedAt(sessionKey: string, agent: string): Promise<Date | undefined>
  /**
   * `since` / `until` bound `created_at` when set. The backfill source-id
   * fallback calls this with neither bound.
   */
  rowsSince(sessionKey: string, agent: string, since?: Date, until?: Date): Promise<OverlapRow[]>
  /** Distinct backfill source ids and digests. Preferred over `rowsSince`. */
  sourceIds?(sessionKey: string, agent: string): Promise<StoredSourceId[]>
  close?: () => Promise<void>
}

export interface V4OverlapHit {
  hash: string
  createdAtMs: number
}

export interface OverlapIndex {
  /**
   * Exact `readtranscript:<slug>:<position>:<sub>` ids. The value is one
   * stored content digest, every stored digest when an id has several
   * (a candidate matching any of them is the same content), or `undefined`
   * when every stored row lacked a digest (treat as the same content).
   * Legacy ids without `:<sub>` are not keys that match. Position is not
   * the session identity: `contentHashes` wins when it has the digest.
   */
  sourceIds: Map<string, string | readonly string[] | undefined>
  /**
   * Session-wide content digests (unique). Prefer `contentHashCounts`
   * when present — a Set cannot represent two stored copies of one text.
   */
  contentHashes?: Set<string>
  /**
   * Per-hash occurrence counts in the target session, one per stored row.
   * Identity matching consumes these so a second stored copy of the same
   * text still allows a third incoming copy through.
   */
  contentHashCounts?: Map<string, number>
  /**
   * Stored identity texts for truncation matching. Loaded only when an
   * incoming page contains a ReadTranscript omit marker.
   */
  storedBodies?: StoredIdentityBody[]
  /** -v4 rows inside the candidate-relative overlap window. */
  v4Hits: V4OverlapHit[]
}

/** One stored row's hashed identity text, for omit-marker matching. */
export interface StoredIdentityBody {
  hash: string
  text: string
  role: string
}

export interface IngestPagesCounts {
  slug: string
  session: string
  agent: string
  pages: number
  entriesParsed: number
  droppedSystem: number
  skippedNoTimestamp: number
  skippedNoPosition: number
  skippedOverlap: number
  /**
   * Legacy counter: position/source_id digest mismatch. Identity matching
   * no longer treats that as a change (numbering drift is append-only), so
   * this stays 0. Kept so existing count lines stay stable.
   */
  skippedChanged: number
  /**
   * Incoming row whose content digest consumed a remaining stored
   * occurrence at a different source id. Not written. Distinct from
   * `skippedOverlap` (same source id, or legacy id with no digest).
   */
  skippedDuplicateHash: number
  new: number
  conflicts: number[]
  pagesFailed: number
  unknownSlugs: number
  /** Header-range positions skipped because a page was rejected. */
  skippedGaps: number
}

export interface IngestPagesResult {
  dryRun: boolean
  bots: IngestPagesCounts[]
  wrote: boolean
  /** Set when this run had no overlap store because RIVETOS_PG_URL was unset. */
  overlapUnavailable?: boolean
}

export interface IngestPagesDeps {
  overlap?: OverlapStore
  commit?: (input: GrokbotIngestInput) => Promise<GrokbotIngestResult>
  discover?: (opts?: { agentsDir?: string }) => DiscoverResult
  /** Set when --commit was requested but no writer could be built. */
  commitError?: string
  overlapUnavailable?: boolean
}

export function parsePageFileName(name: string): { slug: string; before: number } | undefined {
  const m = PAGE_FILE_RE.exec(basename(name))
  if (!m) return undefined
  return { slug: m[1], before: Number(m[2]) }
}

/**
 * Numeric `<before>` first, then the page header position, then path.
 * Filename order is wrong: `alpha-1000.txt` sorts before `alpha-999.txt`.
 */
export function compareParsedPages(
  a: { before: number; path: string; headerA?: number },
  b: { before: number; path: string; headerA?: number },
): number {
  const before = a.before - b.before
  if (before !== 0) return before
  const header = (a.headerA ?? 0) - (b.headerA ?? 0)
  if (header !== 0) return header
  return a.path.localeCompare(b.path)
}

export function listPageSpoolFiles(dir: string): PageSpoolFile[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const out: PageSpoolFile[] = []
  for (const name of names) {
    const parsed = parsePageFileName(name)
    if (!parsed) continue
    const full = join(dir, name)
    try {
      if (!statSync(full).isFile()) continue
    } catch {
      continue
    }
    out.push({ path: full, slug: parsed.slug, before: parsed.before })
  }
  out.sort((a, b) => compareParsedPages(a, b))
  return out
}

/** Short lowercase alnum token. CLI `--revision` must match this. */
export const BACKFILL_REVISION_RE = /^[a-z0-9]{1,16}$/

/**
 * Accept a revision token or reject it. Empty / omitted is unset (default tag).
 * Callers at the CLI boundary print the error and exit 2.
 */
export function parseBackfillRevision(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('ingest-pages: --revision must be a short lowercase alphanumeric token')
  }
  if (!BACKFILL_REVISION_RE.test(trimmed)) {
    throw new Error('ingest-pages: --revision must be a short lowercase alphanumeric token')
  }
  return trimmed
}

export function backfillSession(
  sessionBase: string,
  liveSuffix = SESSION_SUFFIX_V4,
  revision?: string,
): string {
  const suffix = sessionBackfillSuffix(liveSuffix, revision)
  return sessionBase.endsWith(suffix) ? sessionBase : `${sessionBase}${suffix}`
}

export function liveV4Session(sessionBase: string, liveSuffix = SESSION_SUFFIX_V4): string {
  return sessionBase.endsWith(liveSuffix) ? sessionBase : `${sessionBase}${liveSuffix}`
}

/** Hourly capture tag: `grokbot-<slug>-v4-live`. */
export function v4LiveSession(sessionBase: string, liveSuffix = SESSION_SUFFIX_V4): string {
  const suffix = sessionLiveSuffix(liveSuffix)
  return sessionBase.endsWith(suffix) ? sessionBase : `${sessionBase}${suffix}`
}

export function pageIngestSession(
  sessionBase: string,
  opts?: { live?: boolean; liveSuffix?: string; revision?: string },
): string {
  const liveSuffix = opts?.liveSuffix ?? SESSION_SUFFIX_V4
  if (opts?.live) return v4LiveSession(sessionBase, liveSuffix)
  return backfillSession(sessionBase, liveSuffix, opts?.revision)
}

/**
 * Stored ids are `readtranscript:<slug>:<position>:<sub>`. Omit `sub` only
 * to build the historical two-part string; idempotence does not honor it.
 */
export function backfillSourceId(slug: string, position: number, sub?: number): string {
  const base = `readtranscript:${slug}:${String(position)}`
  return sub === undefined ? base : `${base}:${String(sub)}`
}

/** Stable JSON: object keys sorted, undefined keys omitted, array holes as null. */
export function canonicalJson(value: unknown): string {
  const encoded = canonicalJsonValue(value)
  return encoded ?? ''
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canonicalJsonValue(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (!isJsonObject(value) && !Array.isArray(value)) return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonValue(item) ?? 'null').join(',')}]`
  }
  const parts: string[] = []
  for (const key of Object.keys(value).sort()) {
    const encoded = canonicalJsonValue(value[key])
    if (encoded === undefined) continue
    parts.push(`${JSON.stringify(key)}:${encoded}`)
  }
  return `{${parts.join(',')}}`
}

function sha256(material: string): string {
  return createHash('sha256').update(material, 'utf8').digest('hex')
}

/**
 * Trailing ReadTranscript omit marker. `in=<id>, ` is optional.
 * `O` is `char_offset`; it must equal the kept prefix length.
 */
export const READTRANSCRIPT_OMIT_RE =
  /\[\.\.\.\s*(\d+)\s*chars omitted;\s*call ReadTranscript\((?:in=[^,]*,\s*)?position=\d+,\s*char_offset=(\d+)\) to read more\]\s*$/

export interface TranscriptOmit {
  prefix: string
  omitted: number
  charOffset: number
}

/** Parse a trailing omit marker. Rejects O=0 and prefix-length mismatches. */
export function parseReadTranscriptOmit(text: string): TranscriptOmit | undefined {
  const m = READTRANSCRIPT_OMIT_RE.exec(text)
  if (!m) return undefined
  const omitted = Number(m[1])
  const charOffset = Number(m[2])
  if (!Number.isInteger(omitted) || omitted < 0) return undefined
  if (!Number.isInteger(charOffset) || charOffset < 1) return undefined
  const prefix = text.slice(0, m.index)
  if (prefix.length !== charOffset) return undefined
  return { prefix, omitted, charOffset }
}

function identityText(row: {
  role: string
  content: string
  toolName?: string | null
  toolResult?: string | null
}): string {
  if (row.role === 'assistant' && (row.toolName ?? '')) return ''
  return row.content || row.toolResult || row.toolName || ''
}

export function storedBodiesFromRows(rows: OverlapRow[]): StoredIdentityBody[] {
  const out: StoredIdentityBody[] = []
  for (const row of rows) {
    const text = identityText({
      role: row.role,
      content: row.content,
      toolName: row.tool_name,
      toolResult: row.tool_result,
    })
    if (!text) continue
    out.push({ hash: overlapKey(row), text, role: row.role })
  }
  return out
}

function toolArgsField(toolArgs: unknown): string {
  if (toolArgs === undefined) return ''
  return canonicalJson(toolArgs)
}

/**
 * SHA-256 hex of the fields that identify one message's content.
 *
 * Normalization (exact):
 * - Fields are NUL-joined, UTF-8, then SHA-256 hex.
 * - `role` is the stored capture role (`user` / `assistant` / `tool` / …).
 * - Message content is the already-normalized stored text (v4 wrapper
 *   strip / `<user_query>` extract already applied). Empty `content`
 *   falls back to `tool_result`, then `tool_name`, then `''`.
 * - `tool_name` missing/null is an empty field.
 * - `tool_args` missing/`undefined` is an empty field (not JSON `null`).
 *   Otherwise canonical JSON: object keys sorted, `undefined` keys
 *   omitted, array holes as `null`.
 * - Assistant tool-use rows (`role === 'assistant'` and `tool_name` set)
 *   hash `role`, `tool_name`, canonical `tool_args` only. `content` is
 *   ignored because the tool-synthesis worker may rewrite it and JSONB
 *   may reorder `tool_args` keys.
 *
 * Position, source_id, and ordinal are not hashed — they are ordering
 * metadata only. See `sessionEntryHash` for the timestamp extra field.
 */
export function contentHashForRow(row: {
  role: string
  content: string
  toolName?: string | null
  toolArgs?: unknown
  toolResult?: string | null
}): string {
  const toolName = row.toolName ?? ''
  const args = toolArgsField(row.toolArgs)
  if (row.role === 'assistant' && toolName) {
    return sha256([row.role, toolName, args].join('\0'))
  }
  const content = row.content || row.toolResult || toolName || ''
  return sha256([row.role, content, toolName, args].join('\0'))
}

/** ISO-8601 UTC milliseconds, or undefined when missing / unparseable. */
export function normalizeHashTimestamp(raw: string | Date | null | undefined): string | undefined {
  if (raw == null || raw === '') return undefined
  const ms = raw instanceof Date ? raw.getTime() : Date.parse(raw)
  if (!Number.isFinite(ms)) return undefined
  return new Date(ms).toISOString()
}

/**
 * Session-dedupe digest: `contentHashForRow` plus, when present, a final
 * NUL field of `normalizeHashTimestamp(createdAt)`. Omitting the timestamp
 * keeps the same digest as `contentHashForRow` so legacy rows without a
 * time still match. Existing stored `metadata.content_hash` values were
 * written without this field; compare treats those as the no-timestamp
 * form and never rewrites the row.
 */
export function sessionEntryHash(row: {
  role: string
  content: string
  toolName?: string | null
  toolArgs?: unknown
  toolResult?: string | null
  createdAt?: string | Date | null
}): string {
  const base = contentHashForRow(row)
  const ts = normalizeHashTimestamp(row.createdAt)
  return ts ? sha256([base, ts].join('\0')) : base
}

export function tagTimesByPosition(records: unknown[], positions: number[]): Map<number, string> {
  const tags = new Map<number, string>()
  records.forEach((rec, i) => {
    const role = recordRole(rec)
    if (role !== 'user' && role !== 'human') return
    const raw = recordParts(rec).map(partText).filter(Boolean).join('\n')
    const time = extractTimestampTag(raw)
    if (!time) return
    const pos = positions[i]
    if (typeof pos === 'number') tags.set(pos, time)
  })
  return tags
}

export function applyBackfillTimestamps(
  messages: CaptureMessage[],
  tagByPosition: Map<number, string>,
): { kept: CaptureMessage[]; skippedNoTimestamp: number } {
  const taggedPositions = [...tagByPosition.keys()].sort((a, b) => a - b)
  if (taggedPositions.length === 0) {
    return { kept: [], skippedNoTimestamp: messages.length }
  }
  const firstTagPos = taggedPositions[0] ?? 0
  const clock: TimeClock = {}
  const kept: CaptureMessage[] = []
  let skippedNoTimestamp = 0
  let lastTime: string | undefined
  for (const message of messages) {
    const position = message.metadata?.position
    if (typeof position !== 'number' || position < firstTagPos) {
      skippedNoTimestamp += 1
      continue
    }
    // Advance through every tag at or before this position, including tags
    // whose own record was dropped (hidden/system) before this walk.
    for (const tagPos of taggedPositions) {
      if (tagPos > position) break
      const tagged = tagByPosition.get(tagPos)
      if (tagged) lastTime = tagged
    }
    if (!lastTime) {
      skippedNoTimestamp += 1
      continue
    }
    const createdAt = clampCreatedAt(clock, lastTime)
    if (!createdAt) {
      skippedNoTimestamp += 1
      continue
    }
    const taggedHere = tagByPosition.get(position)
    const metadata: Record<string, unknown> = {
      ...(message.metadata ?? {}),
      ts_approx: true,
    }
    if (taggedHere) metadata.time_source = 'tag'
    else if (!metadata.time_source) metadata.time_source = 'inherited'
    kept.push({
      ...message,
      created_at: createdAt,
      metadata,
    })
  }
  return { kept, skippedNoTimestamp }
}

export function dropSystemMessages(messages: CaptureMessage[]): {
  kept: CaptureMessage[]
  droppedSystem: number
} {
  const kept: CaptureMessage[] = []
  let droppedSystem = 0
  for (const message of messages) {
    if (message.role === 'system') {
      droppedSystem += 1
      continue
    }
    kept.push(message)
  }
  return { kept, droppedSystem }
}

function subIndexFor(message: CaptureMessage, fallback: number): number {
  const position = message.metadata?.position
  const ordinal = message.metadata?.ordinal
  if (typeof position === 'number' && typeof ordinal === 'number' && Number.isFinite(ordinal)) {
    const sub = ordinal - position * ORDINAL_STRIDE
    if (sub >= 0 && sub < ORDINAL_STRIDE) return sub
  }
  return fallback
}

export function attachBackfillMeta(
  messages: CaptureMessage[],
  slug: string,
  revision?: string,
): { kept: CaptureMessage[]; skippedNoPosition: number } {
  const kept: CaptureMessage[] = []
  let skippedNoPosition = 0
  let lastPos: number | undefined
  let fallbackSub = 0
  for (const message of messages) {
    const position = message.metadata?.position
    if (typeof position !== 'number' || !Number.isFinite(position)) {
      skippedNoPosition += 1
      continue
    }
    if (position !== lastPos) {
      lastPos = position
      fallbackSub = 0
    }
    const sub = subIndexFor(message, fallbackSub)
    fallbackSub = sub + 1
    const metadata: Record<string, unknown> = {
      ...(message.metadata ?? {}),
      source: BACKFILL_SOURCE,
      capture_source: BACKFILL_SOURCE,
      backfill: true,
      source_id: backfillSourceId(slug, position, sub),
      sub_index: sub,
      content_hash: contentHashForRow({
        role: message.role,
        content: message.content,
        toolName: message.tool_name,
        toolArgs: message.tool_args,
        toolResult: message.tool_result,
      }),
      ts_approx: true,
    }
    if (revision) metadata.backfill_revision = revision
    const omit = parseReadTranscriptOmit(
      identityText({
        role: message.role,
        content: message.content,
        toolName: message.tool_name,
        toolResult: message.tool_result,
      }),
    )
    if (omit) {
      metadata.read_truncated = true
      metadata.omitted_chars = omit.omitted
      metadata.char_offset = omit.charOffset
    }
    kept.push({ ...message, metadata })
  }
  return { kept, skippedNoPosition }
}

function overlapKey(row: OverlapRow): string {
  return contentHashForRow({
    role: row.role,
    content: row.content,
    toolName: row.tool_name,
    toolArgs: row.tool_args,
    toolResult: row.tool_result,
  })
}

function messageHash(message: CaptureMessage): string {
  return contentHashForRow({
    role: message.role,
    content: message.content,
    toolName: message.tool_name,
    toolArgs: message.tool_args,
    toolResult: message.tool_result,
  })
}

function rowCreatedAtMs(raw: string | Date | null | undefined): number | undefined {
  if (!raw) return undefined
  const ms = new Date(raw).getTime()
  return Number.isFinite(ms) ? ms : undefined
}

export async function loadOverlapIndex(
  store: OverlapStore,
  ident: BotIdentity,
  opts?: {
    overlapHours?: number
    liveSuffix?: string
    revision?: string
    live?: boolean
    candidateCreatedAt?: Array<string | undefined>
  },
): Promise<OverlapIndex> {
  const hours = opts?.overlapHours ?? DEFAULT_BACKFILL_OVERLAP_HOURS
  const liveSuffix = opts?.liveSuffix ?? SESSION_SUFFIX_V4
  const liveSession = liveV4Session(ident.session, liveSuffix)
  const idSession = pageIngestSession(ident.session, {
    live: opts?.live,
    liveSuffix,
    revision: opts?.revision,
  })
  const sourceIds = new Map<string, string | readonly string[] | undefined>()
  const contentHashes = new Set<string>()
  const contentHashCounts = new Map<string, number>()
  const v4Hits: V4OverlapHit[] = []
  // overlap-hours 0 (the default) does not read -v4. A positive window is
  // bounded by the candidate span: nothing before the earliest tag minus
  // the overlap window, and nothing after the latest candidate plus the
  // hash tolerance. A stalled -v4 newest is not the anchor. That window
  // can drop a missed row when consecutive candidates coincide with live
  // rows within the tolerance.
  if (hours > 0) {
    const times: number[] = []
    for (const raw of opts?.candidateCreatedAt ?? []) {
      if (!raw) continue
      const ms = Date.parse(raw)
      if (Number.isFinite(ms)) times.push(ms)
    }
    if (times.length > 0) {
      let earliest = Number.POSITIVE_INFINITY
      let latest = Number.NEGATIVE_INFINITY
      for (const ms of times) {
        if (ms < earliest) earliest = ms
        if (ms > latest) latest = ms
      }
      const since = new Date(earliest - hours * 3_600_000)
      const until = new Date(latest + OVERLAP_TIME_TOLERANCE_MS)
      for (const row of await store.rowsSince(liveSession, ident.agent, since, until)) {
        const ms = rowCreatedAtMs(row.created_at)
        if (ms === undefined) continue
        v4Hits.push({ hash: overlapKey(row), createdAtMs: ms })
      }
    }
  }
  if (store.sourceIds) {
    let missingHash = false
    for (const ref of await store.sourceIds(idSession, ident.agent)) {
      rememberSourceId(sourceIds, ref.sourceId, ref.contentHash)
      if (ref.contentHash) {
        contentHashes.add(ref.contentHash)
        bumpHashCount(contentHashCounts, ref.contentHash)
      } else missingHash = true
    }
    // Legacy rows store no digest. Compute it from the stored body at
    // compare time; never UPDATE those rows.
    if (missingHash) {
      contentHashCounts.clear()
      for (const row of await store.rowsSince(idSession, ident.agent)) {
        rememberRowHashes(contentHashes, contentHashCounts, row)
      }
    }
  } else {
    for (const row of await store.rowsSince(idSession, ident.agent)) {
      rememberSourceId(sourceIds, row.metadata?.source_id, row.metadata?.content_hash)
      rememberRowHashes(contentHashes, contentHashCounts, row)
    }
  }
  return { sourceIds, contentHashes, contentHashCounts, v4Hits }
}

function bumpHashCount(counts: Map<string, number>, hash: string): void {
  if (!hash) return
  counts.set(hash, (counts.get(hash) ?? 0) + 1)
}

function rememberRowHashes(
  hashes: Set<string>,
  counts: Map<string, number>,
  row: OverlapRow,
): void {
  const stored =
    typeof row.metadata?.content_hash === 'string' && row.metadata.content_hash
      ? row.metadata.content_hash
      : undefined
  if (stored) hashes.add(stored)
  hashes.add(
    sessionEntryHash({
      role: row.role,
      content: row.content,
      toolName: row.tool_name,
      toolArgs: row.tool_args,
      toolResult: row.tool_result,
      createdAt: row.created_at,
    }),
  )
  const key = overlapKey(row)
  hashes.add(key)
  bumpHashCount(counts, key)
}

function rememberSourceId(
  sourceIds: Map<string, string | readonly string[] | undefined>,
  sourceId: unknown,
  contentHash: unknown,
): void {
  if (typeof sourceId !== 'string' || !sourceId) return
  const digest = typeof contentHash === 'string' && contentHash ? contentHash : undefined
  if (!sourceIds.has(sourceId)) {
    sourceIds.set(sourceId, digest)
    return
  }
  // A missing digest does not erase concrete ones. Every concrete digest
  // is kept, independent of row order, so a later candidate can match any.
  if (!digest) return
  const current = sourceIds.get(sourceId)
  if (current === undefined) {
    sourceIds.set(sourceId, digest)
    return
  }
  const list = typeof current === 'string' ? [current] : [...current]
  if (list.includes(digest)) return
  list.push(digest)
  list.sort()
  sourceIds.set(sourceId, list)
}

/**
 * Exact source id only. Used for legacy rows that have no digest, and
 * to classify overlap vs duplicate-hash once an occurrence is consumed.
 * A digest mismatch at the same source id is numbering drift, not a
 * rewrite: the incoming row is a new occurrence and is kept.
 */
function sourceIdDisposition(
  message: CaptureMessage,
  sourceIds: Map<string, string | readonly string[] | undefined>,
): 'none' | 'same' | 'changed' {
  const sourceId = message.metadata?.source_id
  if (typeof sourceId !== 'string' || !sourceId || !sourceIds.has(sourceId)) return 'none'
  const stored = sourceIds.get(sourceId)
  if (!stored) return 'same'
  const hash = messageHash(message)
  if (typeof stored === 'string') return stored === hash ? 'same' : 'changed'
  return stored.includes(hash) ? 'same' : 'changed'
}

/** Remaining stored occurrences of each content digest. */
export function remainingHashCounts(index: OverlapIndex): Map<string, number> {
  if (index.contentHashCounts && index.contentHashCounts.size > 0) {
    return new Map(index.contentHashCounts)
  }
  const counts = new Map<string, number>()
  for (const stored of index.sourceIds.values()) {
    if (typeof stored === 'string' && stored) bumpHashCount(counts, stored)
    else if (Array.isArray(stored)) {
      for (const digest of stored) {
        if (typeof digest === 'string' && digest) bumpHashCount(counts, digest)
      }
    }
  }
  for (const hash of index.contentHashes ?? []) {
    if (!counts.has(hash)) counts.set(hash, 1)
  }
  return counts
}

function consumeStoredOccurrence(message: CaptureMessage, remaining: Map<string, number>): boolean {
  const row = {
    role: message.role,
    content: message.content,
    toolName: message.tool_name,
    toolArgs: message.tool_args,
    toolResult: message.tool_result,
  }
  const hashes = [
    contentHashForRow(row),
    sessionEntryHash({ ...row, createdAt: message.created_at }),
  ]
  const seen = new Set<string>()
  for (const hash of hashes) {
    if (seen.has(hash)) continue
    seen.add(hash)
    const n = remaining.get(hash) ?? 0
    if (n > 0) {
      remaining.set(hash, n - 1)
      return true
    }
  }
  return false
}

type MutableBody = StoredIdentityBody & { used: boolean }

function consumeTruncatedOccurrence(
  message: CaptureMessage,
  remaining: Map<string, number>,
  bodies: MutableBody[],
): boolean {
  const omit = parseReadTranscriptOmit(
    identityText({
      role: message.role,
      content: message.content,
      toolName: message.tool_name,
      toolResult: message.tool_result,
    }),
  )
  if (!omit) return false
  const wantLen = omit.charOffset + omit.omitted
  for (const body of bodies) {
    if (body.used) continue
    if (body.role !== message.role) continue
    if (body.text.length !== wantLen) continue
    if (body.text.slice(0, omit.charOffset) !== omit.prefix) continue
    const n = remaining.get(body.hash) ?? 0
    if (n <= 0 && remaining.size > 0) continue
    if (n > 0) remaining.set(body.hash, n - 1)
    body.used = true
    return true
  }
  return false
}

type UsedHit = V4OverlapHit & { used: boolean }

function matchingHitIndex(hits: UsedHit[], message: CaptureMessage, reserved: Set<number>): number {
  const created = message.created_at ? Date.parse(message.created_at) : Number.NaN
  if (!Number.isFinite(created)) return -1
  const hash = messageHash(message)
  return hits.findIndex(
    (row, idx) =>
      !row.used &&
      !reserved.has(idx) &&
      row.hash === hash &&
      Math.abs(row.createdAtMs - created) <= OVERLAP_TIME_TOLERANCE_MS,
  )
}

export function filterOverlap(
  messages: CaptureMessage[],
  index: OverlapIndex,
): {
  kept: CaptureMessage[]
  skippedOverlap: number
  skippedChanged: number
  skippedDuplicateHash: number
  changedPositions: number[]
} {
  const remaining = remainingHashCounts(index)
  const bodies: MutableBody[] = (index.storedBodies ?? []).map((body) => ({
    ...body,
    used: false,
  }))
  const suppressed = new Array<boolean>(messages.length).fill(false)
  const changedPositions: number[] = []
  let skippedOverlap = 0
  const skippedChanged = 0
  let skippedDuplicateHash = 0
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    const disposition = sourceIdDisposition(message, index.sourceIds)
    if (consumeStoredOccurrence(message, remaining)) {
      suppressed[i] = true
      if (disposition === 'same') skippedOverlap += 1
      else skippedDuplicateHash += 1
      continue
    }
    if (consumeTruncatedOccurrence(message, remaining, bodies)) {
      suppressed[i] = true
      if (disposition === 'same') skippedOverlap += 1
      else skippedDuplicateHash += 1
      continue
    }
    if (disposition === 'same') {
      // Legacy source id with no digest: treat as the same occurrence.
      suppressed[i] = true
      skippedOverlap += 1
      continue
    }
    // 'changed' is a position-derived source_id whose stored digest does
    // not match. The numbering shifted; this content is a new occurrence.
  }

  // Tentative hash+time matches keep multiplicity, but a hit is consumed
  // only when the match is confirmed: the candidate and at least one
  // adjacent candidate (spool order) both match a distinct live row. A
  // length-1 run is not confirmed, so its hit stays free for a later run.
  // One candidate alone is never hash-suppressed.
  const hits: UsedHit[] = index.v4Hits.map((hit) => ({ ...hit, used: false }))
  let i = 0
  while (i < messages.length) {
    if (suppressed[i]) {
      i += 1
      continue
    }
    const reserved = new Set<number>()
    let j = i
    while (j < messages.length && !suppressed[j]) {
      const message = messages[j]
      const hitIdx = matchingHitIndex(hits, message, reserved)
      if (hitIdx < 0) break
      reserved.add(hitIdx)
      j += 1
    }
    if (j - i >= 2) {
      for (let k = i; k < j; k++) suppressed[k] = true
      for (const hitIdx of reserved) {
        const hit = hits[hitIdx]
        hit.used = true
      }
      skippedOverlap += j - i
      i = j
      continue
    }
    i += 1
  }

  const kept: CaptureMessage[] = []
  for (let n = 0; n < messages.length; n++) {
    const message = messages[n]
    if (!suppressed[n]) kept.push(message)
  }
  changedPositions.sort((a, b) => a - b)
  return { kept, skippedOverlap, skippedChanged, skippedDuplicateHash, changedPositions }
}

const BACKFILL_SOURCE_ORDINAL_RE = /^readtranscript:[^:]+:(\d+):(\d+)$/

/** Position-derived ingest ordinal encoded in `readtranscript:<slug>:<pos>:<sub>`. */
export function ordinalFromBackfillSourceId(sourceId: string): number | undefined {
  const m = BACKFILL_SOURCE_ORDINAL_RE.exec(sourceId)
  if (!m) return undefined
  return Number(m[1]) * ORDINAL_STRIDE + Number(m[2])
}

/**
 * Keep page ordinals when they are free. After a numbering shift the
 * position-derived ordinal can collide with a stored row; mint the next
 * free value so ingestGrokbotSession does not skip the append.
 */
export function assignUnoccupiedOrdinals(
  messages: CaptureMessage[],
  index: OverlapIndex,
  sessionKey: string,
): CaptureMessage[] {
  const used = new Set<number>()
  for (const sourceId of index.sourceIds.keys()) {
    const ordinal = ordinalFromBackfillSourceId(sourceId)
    if (ordinal !== undefined) used.add(ordinal)
  }
  let maxOrdinal = -1
  for (const ordinal of used) {
    if (ordinal > maxOrdinal) maxOrdinal = ordinal
  }
  const out: CaptureMessage[] = []
  for (const message of messages) {
    const current = message.metadata?.ordinal
    if (typeof current === 'number' && Number.isFinite(current) && !used.has(current)) {
      used.add(current)
      if (current > maxOrdinal) maxOrdinal = current
      out.push(message)
      continue
    }
    const next = maxOrdinal + 1
    maxOrdinal = next
    used.add(next)
    const metadata: Record<string, unknown> = { ...(message.metadata ?? {}), ordinal: next }
    const event_id = eventIdFromContent({
      sessionKey,
      role: message.role,
      content: message.content || message.tool_result || '',
      toolName: message.tool_name,
      toolArgs: message.tool_args,
      occurrence: next,
    })
    out.push({ ...message, event_id, metadata })
  }
  return out
}

function blankCounts(
  slug: string,
  session: string,
  agent: string,
  pages: number,
  extra?: Partial<Pick<IngestPagesCounts, 'pagesFailed' | 'unknownSlugs' | 'skippedGaps'>>,
): IngestPagesCounts {
  return {
    slug,
    session,
    agent,
    pages,
    entriesParsed: 0,
    droppedSystem: 0,
    skippedNoTimestamp: 0,
    skippedNoPosition: 0,
    skippedOverlap: 0,
    skippedChanged: 0,
    skippedDuplicateHash: 0,
    new: 0,
    conflicts: [],
    pagesFailed: extra?.pagesFailed ?? 0,
    unknownSlugs: extra?.unknownSlugs ?? 0,
    skippedGaps: extra?.skippedGaps ?? 0,
  }
}

export function formatIngestPagesChanged(slug: string, positions: number[]): string {
  if (positions.length === 0) return ''
  const shown = positions.slice(0, 5).join(', ')
  const more = positions.length > 5 ? '...' : ''
  return (
    `CHANGED slug=${slug} positions ${shown}${more} ` +
    `content differs from the stored source_id. Those rows were not written.`
  )
}

export function formatIngestPagesConflicts(slug: string, conflicts: number[]): string {
  if (conflicts.length === 0) return ''
  const shown = conflicts.slice(0, 5).join(', ')
  const more = conflicts.length > 5 ? '...' : ''
  return (
    `CONFLICT slug=${slug} positions ${shown}${more} differ across pages ` +
    `(conversation reset/rewritten?). Nothing written for this bot. ` +
    `Other bots in this run are still ingested. Investigate, then ` +
    `rotate GROKBOT_SESSION_SUFFIX or re-run after fixing the source.`
  )
}

export async function ingestPages(
  inputDir: string,
  opts?: {
    commit?: boolean
    agentsDir?: string
    overlapHours?: number
    liveSuffix?: string
    revision?: string
    live?: boolean
    overlapUnavailable?: boolean
    deps?: IngestPagesDeps
  },
): Promise<IngestPagesResult> {
  const commit = Boolean(opts?.commit)
  const liveSuffix = opts?.liveSuffix ?? SESSION_SUFFIX_V4
  const revision = opts?.live ? undefined : opts?.revision
  const live = Boolean(opts?.live)
  const discover = opts?.deps?.discover ?? discoverModels
  const catalog = discover({ agentsDir: opts?.agentsDir })
  const cfg = loadIdentityConfig()
  const files = listPageSpoolFiles(inputDir)
  const bySlug = new Map<string, PageSpoolFile[]>()
  for (const file of files) {
    const list = bySlug.get(file.slug) ?? []
    list.push(file)
    bySlug.set(file.slug, list)
  }

  const bots: IngestPagesCounts[] = []
  let wrote = false

  for (const [fileSlug, slugPages] of bySlug) {
    const ident = identityForSlug(fileSlug, {
      agentsDir: opts?.agentsDir,
      config: cfg,
      catalog,
    })
    if (!ident) {
      console.error(`SKIP unknown slug: ${fileSlug} (not on the discovered roster)`)
      bots.push(blankCounts(fileSlug, '', '', slugPages.length, { unknownSlugs: 1 }))
      continue
    }
    const slug = personaSlugFromIdentity(ident, cfg)
    const session = pageIngestSession(ident.session, { live, liveSuffix, revision })
    const ordered = [...slugPages].sort((a, b) => compareParsedPages(a, b))
    const decided = applySpoolConsensus(inspectPageFiles(ordered), { live })
    const loaded: Array<{ page: PageSpoolFile; parsed: ParsedInput }> = []
    let pagesFailed = 0
    let skippedGaps = 0
    for (const item of decided) {
      if (!item.ok) {
        pagesFailed += 1
        skippedGaps += item.skippedPositions.length
        const name = basename(item.file.path)
        const prefix =
          item.error?.code === 'total_mismatch' || item.error?.code === 'agent_id_mismatch'
            ? 'SKIP page'
            : 'SKIP malformed page'
        console.error(`${prefix} ${name}: ${item.reason ?? 'rejected'}`)
        continue
      }
      const parsed = toParsedInput(item)
      if (parsed) loaded.push({ page: item.file, parsed })
    }
    loaded.sort((a, b) =>
      compareParsedPages(
        { before: a.page.before, path: a.page.path, headerA: a.parsed.header?.a },
        { before: b.page.before, path: b.page.path, headerA: b.parsed.header?.a },
      ),
    )
    if (loaded.length === 0) {
      bots.push(
        blankCounts(slug, session, ident.agent, slugPages.length, { pagesFailed, skippedGaps }),
      )
      continue
    }
    const parsed = loaded.map((item) => item.parsed)
    const result = normalizePages(parsed, {
      sessionKey: session,
      agent: ident.agent,
      agentId: ident.id,
      persona: ident.persona,
      format: 'page',
    })
    const conflicts = result.conflicts ?? []
    if (conflicts.length > 0) console.error(formatIngestPagesConflicts(slug, conflicts))
    const tagByPosition = tagTimesFromParsed(parsed)
    const withoutSystem = dropSystemMessages(result.messages)
    const stamped = applyBackfillTimestamps(withoutSystem.kept, tagByPosition)
    const tagged = attachBackfillMeta(stamped.kept, slug, revision)
    let index: OverlapIndex = { sourceIds: new Map(), contentHashes: new Set(), v4Hits: [] }
    if (opts?.deps?.overlap) {
      index = await loadOverlapIndex(opts.deps.overlap, ident, {
        overlapHours: opts.overlapHours,
        liveSuffix,
        revision,
        live,
        candidateCreatedAt: tagged.kept.map((message) => message.created_at),
      })
      if (
        tagged.kept.some((message) =>
          parseReadTranscriptOmit(
            identityText({
              role: message.role,
              content: message.content,
              toolName: message.tool_name,
              toolResult: message.tool_result,
            }),
          ),
        )
      ) {
        index.storedBodies = storedBodiesFromRows(
          await opts.deps.overlap.rowsSince(session, ident.agent),
        )
      }
    }
    const overlap = filterOverlap(tagged.kept, index)
    const kept = assignUnoccupiedOrdinals(overlap.kept, index, session)
    if (overlap.changedPositions.length > 0) {
      console.error(formatIngestPagesChanged(slug, overlap.changedPositions))
    }
    const counts: IngestPagesCounts = {
      slug,
      session,
      agent: ident.agent,
      pages: slugPages.length,
      entriesParsed: result.stats.in,
      droppedSystem: result.stats.dropped + withoutSystem.droppedSystem,
      skippedNoTimestamp: stamped.skippedNoTimestamp,
      skippedNoPosition: tagged.skippedNoPosition,
      skippedOverlap: overlap.skippedOverlap,
      skippedChanged: overlap.skippedChanged,
      skippedDuplicateHash: overlap.skippedDuplicateHash,
      new: kept.length,
      conflicts,
      pagesFailed,
      unknownSlugs: 0,
      skippedGaps,
    }
    if (commit && conflicts.length === 0 && kept.length > 0) {
      const write = opts?.deps?.commit
      if (!write) {
        throw new Error('ingest-pages --commit needs an ingest writer (RIVETOS_PG_URL)')
      }
      const rows = toIngestRows(kept)
      await write({
        sessionId: session,
        agent: ident.agent,
        persona: ident.persona,
        source: BACKFILL_SOURCE,
        channel: 'grokbot',
        messages: rows,
      })
      wrote = true
    }
    bots.push(counts)
  }

  return {
    dryRun: !commit,
    bots,
    wrote,
    overlapUnavailable: Boolean(opts?.overlapUnavailable),
  }
}

function tagTimesFromParsed(inputs: ParsedInput[]): Map<number, string> {
  const tags = new Map<number, string>()
  for (const input of inputs) {
    const start = input.header?.a ?? 0
    const positions = input.records.map((_, i) => start + i)
    for (const [pos, time] of tagTimesByPosition(input.records, positions)) {
      if (!tags.has(pos)) tags.set(pos, time)
    }
  }
  return tags
}

export const NEWEST_CREATED_SQL = `
SELECT MAX(m.created_at) AS newest
  FROM ros_messages m
  JOIN ros_conversations c ON c.id = m.conversation_id
 WHERE c.channel = 'grokbot'
   AND c.session_key = $1
   AND c.agent = $2
`.trim()

export const ROWS_SINCE_SQL = `
SELECT m.role, m.content, m.tool_name, m.tool_args, m.tool_result,
       m.created_at, m.metadata
  FROM ros_messages m
  JOIN ros_conversations c ON c.id = m.conversation_id
 WHERE c.channel = 'grokbot'
   AND c.session_key = $1
   AND c.agent = $2
   AND ($3::timestamptz IS NULL OR m.created_at >= $3)
   AND ($4::timestamptz IS NULL OR m.created_at <= $4)
`.trim()

/** Backfill idempotence keys only. Does not load content or tool payloads. */
export const BACKFILL_SOURCE_IDS_SQL = `
SELECT DISTINCT m.metadata->>'source_id' AS source_id,
       m.metadata->>'content_hash' AS content_hash
  FROM ros_messages m
  JOIN ros_conversations c ON c.id = m.conversation_id
 WHERE c.channel = 'grokbot'
   AND c.session_key = $1
   AND c.agent = $2
   AND COALESCE(m.metadata->>'source_id', '') <> ''
`.trim()

export function createPgOverlapStore(connectionString: string): OverlapStore {
  const pool = new pg.Pool({
    connectionString,
    ...READONLY_POOL_OPTIONS,
  })
  const guarded = wrapReadOnlyClient({
    query: async (sql, params) => pool.query(sql, params),
  })
  return {
    async newestCreatedAt(sessionKey, agent) {
      const result = await guarded.query(NEWEST_CREATED_SQL, [sessionKey, agent])
      const row = result.rows[0] as { newest?: string | Date | null } | undefined
      const raw = row?.newest
      if (!raw) return undefined
      const dt = new Date(raw)
      return Number.isNaN(dt.getTime()) ? undefined : dt
    },
    async rowsSince(sessionKey, agent, since, until) {
      const result = await guarded.query(ROWS_SINCE_SQL, [
        sessionKey,
        agent,
        since ?? null,
        until ?? null,
      ])
      return result.rows as OverlapRow[]
    },
    async sourceIds(sessionKey, agent) {
      const result = await guarded.query(BACKFILL_SOURCE_IDS_SQL, [sessionKey, agent])
      const ids: StoredSourceId[] = []
      for (const row of result.rows as Array<{
        source_id?: string | null
        content_hash?: string | null
      }>) {
        if (typeof row.source_id !== 'string' || !row.source_id) continue
        const contentHash =
          typeof row.content_hash === 'string' && row.content_hash ? row.content_hash : undefined
        ids.push(
          contentHash ? { sourceId: row.source_id, contentHash } : { sourceId: row.source_id },
        )
      }
      return ids
    },
    async close() {
      await pool.end()
    },
  }
}

export function formatIngestPagesCounts(result: IngestPagesResult): string {
  const lines = result.bots.map((b) => {
    const prefix = result.dryRun ? 'DRY' : 'WRITE'
    return (
      `${prefix} slug=${b.slug} session=${b.session} agent=${b.agent} ` +
      `pages=${String(b.pages)} entries_parsed=${String(b.entriesParsed)} ` +
      `dropped_system=${String(b.droppedSystem)} ` +
      `skipped_no_timestamp=${String(b.skippedNoTimestamp)} ` +
      `skipped_no_position=${String(b.skippedNoPosition)} ` +
      `skipped_overlap=${String(b.skippedOverlap)} ` +
      `skipped_changed=${String(b.skippedChanged)} ` +
      `skipped_duplicate_hash=${String(b.skippedDuplicateHash)} new=${String(b.new)} ` +
      `pages_failed=${String(b.pagesFailed)} unknown_slugs=${String(b.unknownSlugs)} ` +
      `skipped_gaps=${String(b.skippedGaps)}`
    )
  })
  const summary =
    `ingest-pages bots=${String(result.bots.length)} write=${result.wrote ? 'true' : 'false'} ` +
    `dry=${result.dryRun ? 'true' : 'false'}`
  lines.push(
    result.overlapUnavailable ? `${summary} overlap=unavailable (no RIVETOS_PG_URL)` : summary,
  )
  return lines.join('\n')
}
