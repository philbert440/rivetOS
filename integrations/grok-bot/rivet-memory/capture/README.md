# Grok Bot capture

Workspace package `@rivetos/grok-bot-rivet-memory-capture` (plugin **0.3.0**).
Normalizes Grok Bot transcripts onto `@rivetos/capture-core` (`capForStorage`,
`eventIdFromContent`, `CaptureMessage`) so grokbot rows match the fidelity of
claude-code / grok-build / cursor capture.

The node ingest path writes ingest jsonl (including per-row `metadata`,
`ordinal`, and `event_id`) and `ingestGrokbotSession()` stores that metadata,
the caller ordinal, and the event id. Message rows are insert-only and
this CLI never deletes existing rows. Writes still go through
`PostgresMemory.append`, which upserts the session's own
`ros_conversations` row (`updated_at`, `active`) and may queue
tool-synthesis jobs.

## What changed in 0.3.0

- Wrapper noise is stripped (`<timestamp>`, `<user_query>` unwrap, SAND
  markers, address tags, profile blobs, injected catalog blocks).
  `SIMILAR_BLOCK_RE` is an allowlist of known injected tags; pasted XML is
  kept. Profile blobs may include `-` and `_`.
- Every output line has `createdAt`. Times never go backwards in a session
  (`max(candidate, lastEmitted+1ms)`). `metadata.time_source` records the
  tier. Source order:
  1. `<timestamp>` wall-clock on user/hidden turns only — never from
     assistant or tool quotes (`tag`).
  2. Record-level `created_at` / `createdAt` / `timestampMs` (store.db / voice)
     (`stored`).
  3. Tool-result `result.success.timestamp` only (epoch ms). Loose
     `result.timestamp` / `part.timestamp` / `new Date(any)` are ignored
     (`tool_epoch`).
  4. Interpolate evenly between the previous and next real stamps
     (`interpolated`).
  5. After the last stamp, inherit at 1s per position (`inherited`).
  6. Before the first stamp, look ahead at −1s per position (`lookahead`).
  7. If the file has no stamps, use
     `file mtime − (lastPosition − position)` ms so the last row ≈ mtime
     (`mtime`).
  Clamp still enforces order. When it moves a time by more than 1s,
  `created_at_original` and `created_at_adjusted_ms` are stored.
  Postgres `NOW()` is never the fallback.
- `tool_result` is read from `result` (ReadTranscript). Content and
  `toolResult` are bounded at **256 KiB** (`CONTENT_LIMIT = 262_144`) after
  base64 / data-URI image payloads are replaced with
  `[image mime=… bytes=… sha256=…]`. 256 KiB is 16× the old 16K recap —
  enough for a long review — while keeping the trigram GIN index and the
  embedding queue off the 3.5M-char generate_image/shell dumps. A 1M cap
  would still have let the 104 mega-rows through. When a value is cut,
  `truncated: true`, `full_*_length`, and
  `session_jsonl_path` + `session_jsonl_line` (claude-code `pointerMeta`)
  let `memory_get_full` re-read the source line.
-   Each bot is tagged from the roster (`agent-data/agents/<uuid>/profile.json`)
  **before** the subagent fallback. Persona is the profile name. Session is
  `grokbot-<slug>` (`GROKBOT_NODE_ID`, default `grokbot`). Agent is
  `<prefix>-<slug>` (`GROKBOT_AGENT_PREFIX`, default `grokbot`). Duplicate
  slugs all take a short id suffix (including the first). Groups, unused-slot /
  placeholder profiles, and subagent transcripts are skipped by structure.
  Unknown ids stay `<prefix>-run` / `grokbot-run-<id>`. The agent UUID is
  in metadata.
- Hidden system turns are stored as `role=system` with `metadata.kind`.
  Repeated routine / background fires stay distinct by position. Genuine
  same-minute user repeats stay distinct by position; only a replayed
  consecutive block that starts with a stamped user turn whose stamp
  repeats (page concat) is dropped. Repeated tool_use / tool_result
  pairs are kept. Hidden-body strip runs only
  when `[SAND_HIDDEN_PROMPT]` is present, so a normal user message that
  mentions `[event]` survives. `role=system` records stay system.
  `[agent]` messages keep the payload with `from_agent` / `from_agent_id`.
  `created_at` is clamped to `max(stamp, lastEmitted+1ms)`. A position
  that emits ≥1000 rows throws.
- Ingest ordinal is `position * 1000 + sub-index` (stable across overlapping
  pages). A position that emits ≥1000 rows throws. `event_id` hashes the
  ingest ordinal (`eventIdFromContent` `occurrence`), so the same content at
  two positions cannot collide and a mid-transcript page (Sep 15+, pull-bridge
  gap fill) produces the same id as a full run from position 0.
  `ingestGrokbotSession` honors `item.ordinal` / `item.event_id` and merges
  `item.metadata` (agent_id, kind, position, truncated, …). Tool results
  land in `ros_messages.tool_result`. The normalizer source is kept as
  `metadata.capture_source` (`grokbot-transcript` / `grokbot-readtranscript` /
  `grokbot-store` / `grokbot-voice`) because the grok-bot ingest writer stores
  the write tag in `metadata.source`.
- Live capture writes to `<session>-v3` by default (`GROKBOT_SESSION_SUFFIX`).
  `GROKBOT_SESSION_SUFFIX=-v4` re-spools into a sibling of `-v3` (fresh
  state/cursor files; `-v3` rows stay). Row-based re-clean (`--from-rows` /
  Postgres) writes `<session>-v3-rows` so stored-row positions never mix
  with source-transcript ordinals. `agents/<id>/store.db`
  `transcript_entries.seq` writes `<session>${SUFFIX}-store` (seq is not the
  on-disk line index). `voice-calls/*.json` writes
  `<session>${SUFFIX}-voice-<stem>` (turn index is not the line index).
  Watcher state is a per-suffix file
  (`~/.rivetos/grokbot-capture-state${SUFFIX}.json`). `-v3` may inherit
  unsuffixed `state.json`; `-v4` starts empty. The roster is discovery
  only — no bot list and no override file.
  Unmapped `<uuid>/<uuid>.jsonl` transcripts are reported
  (stderr / `unmappedTranscripts`), not dropped silently. Reclean follows
  `GROKBOT_SESSION_SUFFIX` and refuses already row-shaped sessions.
  Store cursors are `seq:N` under the same map. `run-once.sh` does not treat
  the watcher `state.json` as per-session stuck-policy. `RIVETOS_ROOT`
  defaults to `/opt/rivetos`.
- Re-ingest of the same session skips a row whose `event_id` is already
  stored, and skips an ordinal that is already taken. Dedup holds within
  one session only. After a full-history `-v3` backfill, search and
  recall return both the legacy session and the `-v3` copy until the
  legacy sessions are retired. Nothing is deleted or updated.

## Layout

```
capture/
├── src/                 # normalizer (capture-core)
├── test/fixtures/       # synthetic samples (fake UUIDs / invented text)
├── convert-transcript.py
├── pull-bridge.py
├── discover-models.mjs
├── watch.mjs
├── ingest.mjs
└── run-once.sh
```

Paths come from env (`GROKBOT_NODE_ID`, `GROKBOT_AGENTS`, `GROKBOT_TRANSCRIPTS` /
`GROKBOT_TRANSCRIPT_ROOT`, `GROKBOT_AGENT_PREFIX`, `GROKBOT_SESSION_SUFFIX`).
Nothing in this tree names a host, address, port, or lab layout.

## Session suffixes (do not mix formats)

| suffix             | source                                      | position                   |
| ------------------ | ------------------------------------------- | -------------------------- |
| `-v3` / `-v4`      | on-disk jsonl / ReadTranscript pages        | line index / page position |
| `-v4-backfill` / `-v4-backfill-<rev>` | ReadTranscript page dumps (`ingest-pages`) | page position |
| `-v4-live`         | ReadTranscript pages (`ingest-pages --live`) | page position |
| `-v3-rows`         | Postgres / `--from-rows` reclean            | stored ordinal             |
| `-v3-store` / `-v4-store` | `agents/<id>/store.db` `transcript_entries` | `seq`               |
| `-v3-voice-<stem>` / `-v4-voice-<stem>` | `voice-calls/*.json`       | turn index                 |

`seq` and voice turn indices are **not** the on-disk line index. Ingesting
them into `-v3` would hit `ordinal exists, event_id differs, skip`.

Store schema (13 live stores, opened read-only):
`transcript_entries(seq INTEGER PRIMARY KEY, id TEXT, entry TEXT)`.
`entry` is JSON with `kind` (`message`, `send-message`, `event`,
`spend-initiation`, `user-attachment`, `feedback`) and integer
`timestampMs`. Other tables (`kv`, `blobs`, `automation_completion_inbox`)
are unused. Voice-call JSON has top-level `callId` + `startedAtMs`; each
turn has `speaker` and `atMs`. `toolCalls` is a call-level list
(`argumentsJson` + `result.atMs` / `result.json`); nudges are dropped.
Fixtures use that real shape with synthetic content only.

Node `parseArgs` rejects `--session-suffix -v3` and `--after-seq -1`.
Every spawn site uses the `=` form (`--session-suffix=-v3`,
`--after-seq=-1`). The CLI also rewrites the space form.

## Commands

Build first so `dist/cli.js` exists (or rely on `tsx` against `src/cli.ts`):

```bash
npx nx build @rivetos/grok-bot-rivet-memory-capture
```

### Convert one file (either input format)

On-disk agent-transcripts jsonl, or a ReadTranscript page (header, JSON
lines, and optional footer). Live / convert defaults to session suffix
`-v3`.

```bash
node integrations/grok-bot/rivet-memory/capture/dist/cli.js convert \
  path/to/agent.jsonl spool/grokbot-alpha-v3.jsonl \
  --agent-id 00000000-0000-4000-8000-000000000001

# same interface the watcher already calls
python3 integrations/grok-bot/rivet-memory/capture/convert-transcript.py \
  path/to/agent.jsonl spool/out.jsonl \
  --agent-id 00000000-0000-4000-8000-000000000001 \
  --session grokbot-alpha-v3
```

On-disk input without `--agent-id` or a page header takes the id from
`<uuid>/<uuid>.jsonl`.

```bash
# store.db (read-only, seq cursor) → -v3-store
node integrations/grok-bot/rivet-memory/capture/dist/cli.js convert-store \
  path/to/agents/<id>/store.db spool/grokbot-beta-v3-store.jsonl \
  --agent-id <id> --after-seq=-1

# voice-calls/*.json (callId / speaker / atMs) → -v3-voice-<stem>
node integrations/grok-bot/rivet-memory/capture/dist/cli.js convert-voice \
  path/to/agents/<id>/voice-calls/call.json \
  spool/grokbot-beta-v3-voice-call.jsonl --agent-id <id>

# ReadTranscript header (used by pull-bridge.py)
node integrations/grok-bot/rivet-memory/capture/dist/cli.js parse-page page.txt
```

### Backfill Sep 15+ (both formats)

`--input` walks recursively, so the `agent-transcripts` root works. All pages
for one agent are merged by position into a single spool (overlapping or
out-of-order pages produce the same rows as a single pass). Files with no
`--agent-id`, page header id, or `<uuid>/<uuid>.jsonl` path are skipped
(not tagged `grokbot-unknown`). If overlapping pages disagree at a
position, the CLI prints `CONFLICT` and refuses `--write`.

```bash
# dry (default): stats only, zero writes
node integrations/grok-bot/rivet-memory/capture/dist/cli.js backfill \
  --input path/to/agent-transcripts --format ondisk --session-suffix=-v3

# write ingest jsonl (still no DB writes) — one file per agent
node integrations/grok-bot/rivet-memory/capture/dist/cli.js backfill \
  --input path/to/agent-transcripts --format ondisk --session-suffix=-v3 \
  --out spool --write
```

Newer content arrives as ReadTranscript pages. Save each page verbatim, then:

```bash
node integrations/grok-bot/rivet-memory/capture/dist/cli.js backfill \
  --input path/to/pages-dir --format page --session-suffix=-v3 --out spool --write

# or the pull bridge (stores by position, then converts through the same normalizer)
python3 integrations/grok-bot/rivet-memory/capture/pull-bridge.py add <agentId> /tmp/rt-page.txt
python3 integrations/grok-bot/rivet-memory/capture/pull-bridge.py ingest --dry-run --suffix -v3
python3 integrations/grok-bot/rivet-memory/capture/pull-bridge.py ingest --suffix -v3
```

Backfill writes **one spool per agent**. Ingest each spool with its own
`ingest-session.mjs` command. Session / agent / persona come from
`cli.js discover --json` (or the roster). Page backfill and `pull-bridge.py`
are alternatives for ReadTranscript pages — do not mix on-disk and page
rows into the same `-v3` session.

```bash
node integrations/grok-bot/rivet-memory/capture/dist/cli.js discover --json

# one ingest per agent (example: Alpha). Repeat for each discover --json model.
# Agent tags are <prefix>-<slug> (default prefix grokbot).
node integrations/grok-bot/rivet-memory/bin/ingest-session.mjs \
  --session-id grokbot-alpha-v3 --agent grokbot-alpha --persona Alpha \
  spool/grokbot-alpha-v3.jsonl
```

### Backfill from ReadTranscript page dumps (`ingest-pages`)

When the host publisher stalls, a parent agent can dump raw `ReadTranscript`
pages into a spool directory — one file per page, named `<bot-slug>-<before>.txt`
(slug from `profile.json`, same rule as `discover --json`). Page positions are
conversation indices and do **not** match `store.db` seq. Lines have no
timestamps except the `<timestamp>` tags inside user turns.

Dry-run is the default. It prints per-bot counts (`pages`, `entries_parsed`,
`dropped_system`, `skipped_no_timestamp`, `skipped_no_position`,
`skipped_overlap`, `skipped_changed`, `skipped_duplicate_hash`, `new`, `pages_failed`, `unknown_slugs`)
and writes nothing. An explicit `--dry-run` overrides `--commit`. Without
`RIVETOS_PG_URL` the summary includes
`overlap=unavailable (no RIVETOS_PG_URL)` — those counts are not a commit
preview. `--input` must be a readable directory (exit 2 otherwise). A
malformed page or an unknown slug is counted and the process exits 2.
`--commit` INSERTs message rows into `grokbot-<slug>-v4-backfill` and never
deletes them; `--revision REV` (short lowercase alnum, for example `r2`)
writes `grokbot-<slug>-v4-backfill-REV` instead. It still goes through
`PostgresMemory.append`, which upserts
that session's `ros_conversations` row (`updated_at`, `active`) and may
queue tool-synthesis jobs. A bot whose pages disagree at a position writes
nothing for that bot. Page conflicts exit 3 on a dry-run and on `--commit`.
If the same run also has a malformed page or an unknown slug, exit 2 wins
and both the failure line and the conflict line are printed. Other bots
in the same run still proceed.
Nothing folds into plain `-v4`. `reclean` refuses a `-backfill` session so
it cannot be rewritten onto a live `-vN` suffix.

```bash
# 1. Parent agent dumps pages (example names only):
#    pages/alpha-921.txt
#    pages/alpha-919.txt

# 2. Dry-run (default) — review counts
python3 integrations/grok-bot/rivet-memory/capture/pull-bridge.py ingest-pages \
  --input path/to/pages

# same via the capture CLI
node integrations/grok-bot/rivet-memory/capture/dist/cli.js ingest-pages \
  --input path/to/pages

# 3. After review, commit INSERTs into grokbot-<slug>-v4-backfill
python3 integrations/grok-bot/rivet-memory/capture/pull-bridge.py ingest-pages \
  --input path/to/pages --commit

# optional: write a sibling revision tag (quarantine the default backfill)
python3 integrations/grok-bot/rivet-memory/capture/pull-bridge.py ingest-pages \
  --input path/to/pages --commit --revision r2

# hourly temporal-harness capture (not with --revision)
python3 integrations/grok-bot/rivet-memory/capture/pull-bridge.py ingest-pages \
  --input path/to/pages --commit --live
```

### Temporal-harness live capture

Grok Bot agents that run on the server-side (temporal) harness keep their
transcripts on the server. The box-side `-v4` watcher only sees local
`agents/<id>/store.db` / jsonl writes, so it no longer observes new turns
for those agents. The supported read is the Grok Bot
`ReadTranscript(agent_id, limit, before)` tool.

One capturer owns everything except fetching pages:

1. Discover agents at runtime (roster / `discover --json`). Nothing in this
   tree names a host, agent, or install path.
2. For each agent, read new positions with `ReadTranscript` and write each
   page **verbatim** to a spool directory (`<bot-slug>-<before>.txt`).
3. Run `ingest-pages --input DIR --live --commit`. That tags
   `grokbot-<slug>-v4-live` (a sibling of `-v4` and `-v4-backfill`; never
   folded into them).
4. On an ok ingest, advance the per-agent watermark with
   `spool-state record`. Do not advance on a failed ingest.
   Position and `of T` are hints. Resume identity is the last stored
   content hash (optional `--content-hash` / `--hash-occurrence`).
   A later `record` whose `--total` is lower than `lastSeenTotal` is
   numbering drift (hidden slots disappeared) and is stored; it does
   not fail. When the position hint sits at or past the current total,
   `needs` re-lists from 0.
5. Re-read a few positions behind the watermark each run. Overlap is
   expected; the live session skips a stored occurrence of the same
   content digest, so two fetch copies of the same turns (even at a
   different assigned position) do not insert duplicates. A second
   copy of the same text is kept. After a numbering shift, dump from
   position 0 (or let `needs` restart) and ingest into the **same**
   session — do not rotate `--revision` to stay append-only.

Secrets (`RIVETOS_PG_URL` and any other credentials) come from the
environment or `~/.rivetos/.env`. This CLI never prints them.

```bash
# watermark (path: GROKBOT_SPOOL_STATE or GROKBOT_CAPTURE_DIR/spool-state.json)
node integrations/grok-bot/rivet-memory/capture/dist/cli.js spool-state get \
  --agent-id 00000000-0000-4000-8000-000000000001
node integrations/grok-bot/rivet-memory/capture/dist/cli.js spool-state record \
  --agent-id 00000000-0000-4000-8000-000000000001 --position 12 --total 40

# missing positions; exit 0 even when the list is empty
node integrations/grok-bot/rivet-memory/capture/dist/cli.js needs \
  --input path/to/pages --total alpha=40
```

`needs` prints one line per hole, `needs: <slug> positions A-B`, and
prints nothing for an agent that is up to date. The latest total is
`--total slug=N` or `lastSeenTotal` already stored on a successful
record. Position/`lastSeenTotal` are fetch hints; ingest resumes by
content digest against the session, not by those numbers.

Before ingest, `ingest-pages` rejects a page (stderr reason, file left
unchanged) when:

- the header range has more JSON body lines than it claims
  (example: `positions 12–12` with two JSON lines)
- a body line is not valid JSON
- `--live` and the header `of T` or agent id does not match the other
  accepted pages for that slug (current total is the max `T` in the
  spool; leftover older pages with a smaller `T` are skipped)

Skipped positions stay as gaps and are counted (`skipped_gaps`) / listed
in the skip reason. They are not filled with placeholder rows.

### ReadTranscript page format

A page file is UTF-8 text, saved verbatim from the tool:

1. **Header** (required, one line):
   `Transcript of <target>, positions A–B of T:`
   `<target>` may be `agent "Name" (uuid)`, `this conversation`, or a
   slug. `A`/`B`/`T` are decimal integers. Positions are 0-based
   conversation indices, not `store.db` seq. En dash, em dash, or ASCII
   hyphen are accepted between `A` and `B`.
2. **Body**: JSON objects in order, one object per line. Extra JSON lines
   past `B − A + 1` reject the whole page. Fewer lines than the header
   claims are kept: the upstream reader may skip positions inside the
   range. A line that does not parse rejects the page. Rejected header
   ranges stay as gaps; the file is not rewritten.
3. **Trailer** (optional):
   `Older messages remain: call ReadTranscript again with the same target and before=N.`
   Present when older turns exist (`A > 0`). Absent when the page starts
   at position 0.

Ghost or truncated positions (claimed by `of T` or by a header range,
but never emitted as a kept JSON line on any accepted page) are **gaps**:
the merger does not invent filler rows, and ingest does not store a
placeholder at that index. Overlapping accepted pages are merged by
position; the first write wins. A later page that disagrees at a
position is a `CONFLICT` and writes nothing for that bot.

Fidelity caveats: every backfill row is `metadata.ts_approx=true` because
timestamps are carried forward from the last user `<timestamp>` tag (any UTC
offset) until the next tag. Rows before the first parsable tag are skipped
and counted. Tag positions come from the **current** page numbering, so a
later read whose indices shifted still skips rows before the first tag
on that read and inherits tags onto later kept rows. A tag on a dropped
record (hidden system turn, empty user text) still carries forward.
Rows are never stamped with the backfill run's wall clock. Source id is
`readtranscript:<bot-slug>:<position>:<sub>` (`<sub>` is the per-position
sub-index, `0` for the first message at that position). Position `0` is
valid. A missing position is skipped and is not stored as `:0`. ReadTranscript
JSON lines have no stable message id, so session identity is the content
digest plus occurrence count, not the source id. Each written row stores
`metadata.content_hash`: SHA-256 of NUL-joined `role` + normalized
content (`content`, or `tool_result` / `tool_name` fallback; assistant
tool-use rows hash `role` + `tool_name` + canonical `tool_args` only).
Position is not hashed. A re-run consumes one stored occurrence per
incoming digest (`skipped_overlap` / `skipped_duplicate_hash`) even when
the page assigned a different position. A second copy of the same text
is kept. A stored row with no digest is hashed from its stored fields at
compare time and is never rewritten. Same source id with a digest that
matches none of the remaining stored occurrences is **appended** (numbering
drift occupying that index) — it is not `skipped_changed`. Other rows for
that bot are still eligible to be written.
A stored long field that comes back truncated with
`[... N chars omitted; call ReadTranscript(..., char_offset=O) to read more]`
(`in=<id>, ` optional; `O` is the kept prefix length) matches the stored
full row when the stored identity text starts with that prefix and its
length is `O+N`. That consumes the stored occurrence; it is not a new
insert and not `skipped_changed`. A truncated row with no matching stored
full version is still inserted (ingest-pages does not follow `char_offset`)
and is stamped `metadata.read_truncated`.
The session tag is `grokbot-<bot-slug>-v4-backfill` — a
sibling of `-v4`, never merged into it. Going forward, each bot should
keep appending to **one** session across runs. `--revision r2` writes
`grokbot-<bot-slug>-v4-backfill-r2` and stamps `metadata.backfill_revision`;
use that only to quarantine a past capture, then keep using the same
token. Existing `-v4-backfill-rN` rows are not migrated, merged, or
rewritten. Idempotence and content-hash dedupe are scoped to that
revision tag, so rows already in plain `-v4-backfill` do not suppress an
`-r2` insert. Hidden system / agent wakes and
system reminders follow the existing v4 normalizer (wrapper strip + hidden
classification); system rows are not ingested on this tag. Content is
bounded by the existing 256 KiB cap. A truncated row's
`session_jsonl_path` / `session_jsonl_line` point at the spool page that
won that position. Re-runs are idempotent per content hash under
`-v4-backfill`. The default writes every page row that is not already in
`-vN-backfill` by that hash, and does not read `-v4`, so rows that
live capture also has appear in both `-vN` and `-vN-backfill`.
`--overlap-hours N` (or `GROKBOT_BACKFILL_OVERLAP_HOURS`, when N is
positive) trades that for a risk of dropping a missed row when two or
more consecutive missed rows coincide with rows `-vN` has within 60
minutes (repeated short replies, repeated identical tool calls). While
that opt-in is on, live `-v4` rows are read from
`min(candidate created_at) − N hours` through
`max(candidate created_at) + 60 minutes`. A content-hash match inside that
60-minute tolerance suppresses a candidate only when an adjacent candidate
(the previous or next row, in spool order) is also a tentative hash+time
match — a run of consecutive messages. A lone match, including a spool of
one row, is inserted. Multiplicity still caps a confirmed run (`k` live
copies suppress at most `k` backfill rows), and a match that is not
confirmed does not consume a copy. An empty `--overlap-hours` or
`GROKBOT_BACKFILL_OVERLAP_HOURS` is the default 0, which does not read
`-v4` and suppresses nothing by hash. `--overlap-hours 0` is the same.
Assistant tool rows hash
`role + tool_name + canonical tool_args` so a later tool-synthesis rewrite
of `content`, or JSONB key reordering, still matches. Message rows stay
insert-only; `--commit` still goes through `PostgresMemory.append`, which
upserts that backfill session's own `ros_conversations` row and may queue
tool-synthesis jobs. Pages are ordered by the numeric `<before>` in the
filename, then by the page header position.

Env / config knobs:

| knob | default | what it does |
| --- | --- | --- |
| `GROKBOT_PAGES_DIR` | (required unless `--input`) | page dump directory |
| `GROKBOT_BACKFILL_OVERLAP_HOURS` / `--overlap-hours` | `0` | positive N reads `-v4` from the earliest candidate minus N hours and can drop a coincident missed run; `0` or empty does not read `-v4` |
| `--revision` | (unset) | short lowercase alnum token; writes `-v4-backfill-<rev>` and scopes content-hash dedupe to that tag |
| `--live` | (unset) | mutually exclusive with `--revision`; writes `grokbot-<slug>-v4-live` and scopes content-hash dedupe to that tag |
| `GROKBOT_SPOOL_STATE` | `$GROKBOT_CAPTURE_DIR/spool-state.json` | gitignored live-capture watermark file |
| `GROKBOT_CAPTURE_DIR` | this package directory | default parent for `spool-state.json` / `pull-state.json` |
| `GROKBOT_AGENTS` / `--agents-dir` | `~/agent-data/agents` | roster (`profile.json` slugs) |
| `RIVETOS_PG_URL` | (env or `~/.rivetos/.env`) | overlap SELECT; required for `--commit` |

### Re-spool as `-v4` (leaves `-v3` rows and state alone)

On a deployed host (`/opt/rivetos`):

```bash
cd /opt/rivetos
npx nx run-many -t build -p @rivetos/capture-core @rivetos/memory-postgres \
  @rivetos/mcp-sidecar @rivetos/grok-bot-rivet-memory-capture

GROKBOT_SESSION_SUFFIX=-v4 GROKBOT_TRANSCRIPT_ROOT="$GROKBOT_TRANSCRIPT_ROOT" \
  RIVETOS_ROOT=/opt/rivetos \
  bash integrations/grok-bot/rivet-memory/capture/run-once.sh
```

Or convert + ingest one file (suffix `-v4`; agent from `discover --json`):

```bash
python3 integrations/grok-bot/rivet-memory/capture/convert-transcript.py \
  "$GROKBOT_TRANSCRIPT_ROOT/<id>/<id>.jsonl" \
  integrations/grok-bot/rivet-memory/capture/spool/grokbot-<slug>-v4.jsonl \
  --agent-id <id> --session grokbot-<slug>-v4 --session-suffix=-v4

node integrations/grok-bot/rivet-memory/bin/ingest-session.mjs \
  --session-id grokbot-alpha-v4 --agent grokbot-alpha --persona Alpha \
  integrations/grok-bot/rivet-memory/capture/spool/grokbot-alpha-v4.jsonl
```

### Re-clean existing grokbot rows (`--dry-run` default)

Never DELETE or UPDATE. Dry-run performs **zero writes** and prints counts.
Do **not** pass the database URL on argv. The read-only rows source loads
`RIVETOS_PG_URL` from the environment or `~/.rivetos/.env`, then runs its
SELECTs inside `BEGIN TRANSACTION READ ONLY` and `ROLLBACK`. Rows are grouped
by `conversation_id` (prod has two conversation rows for
`grokbot-alpha` with the same agent).

`--from-rows` and the Postgres path write `<session>${SUFFIX}-rows`.
Already row-shaped sessions (`*-vN-rows` or rows with `capture_source`)
are refused so tool calls are not split a second time. A `-vN-backfill`
session is also refused: reclean will not strip that suffix and emit a
live `-vN` spool.
Stored-row positions are the old sequential ingest ordinals and do not
match source-transcript positions; mixing them in one session would
collide. `--from-rows` cannot restore tool results: the old converter
ignored `result`, so stored tool rows have empty `tool_result` (legacy
rows average ~38 chars). Assistant rows keep the legacy `[tool X]` /
`[thinking]` text. Full fidelity needs a backfill from the source
transcripts.

```bash
# from a source transcript (preferred — full tool_result fidelity)
node integrations/grok-bot/rivet-memory/capture/dist/cli.js reclean \
  --session grokbot-alpha \
  --agent-id 00000000-0000-4000-8000-000000000001 \
  --from-transcript path/to/agent.jsonl \
  --dry-run

# same, then write ingest jsonl for the NEW session (suffix -v3)
node integrations/grok-bot/rivet-memory/capture/dist/cli.js reclean \
  --session grokbot-alpha \
  --agent-id 00000000-0000-4000-8000-000000000001 \
  --from-transcript path/to/agent.jsonl \
  --out spool --write

# from a read-only dump of existing rows (SELECT output as jsonl) → -v3-rows
node integrations/grok-bot/rivet-memory/capture/dist/cli.js reclean \
  --session grokbot-alpha --from-rows rows.jsonl --dry-run

# from Postgres (RIVETOS_PG_URL in env or ~/.rivetos/.env — never --pg-url) → -v3-rows
node integrations/grok-bot/rivet-memory/capture/dist/cli.js reclean \
  --session grokbot-alpha --agent grokbot-alpha --dry-run
```

The SELECT (read-only, per conversation):

```sql
SELECT c.id AS conversation_id, c.session_key, c.agent, count(m.id)::int AS n
  FROM ros_conversations c
  JOIN ros_messages m ON m.conversation_id = c.id
 WHERE c.channel = 'grokbot'
   AND c.session_key = $1
   AND ($2::text IS NULL OR c.agent = $2)
 GROUP BY c.id, c.session_key, c.agent;

SELECT m.role, m.content, m.tool_name, m.tool_args, m.tool_result, m.created_at, m.metadata,
       (m.metadata->>'ordinal')::int AS ordinal
  FROM ros_messages m
 WHERE m.conversation_id = $1
 ORDER BY COALESCE((m.metadata->>'ordinal')::int, 0), m.created_at
```

### Before/after comparison on the fixtures

The table reports per-role averages. Empty `tool_use` rows (assistant +
`tool_name`, no text) are excluded from the after average.

```bash
node integrations/grok-bot/rivet-memory/capture/dist/cli.js compare \
  --fixtures integrations/grok-bot/rivet-memory/capture/test/fixtures
```

## Models

`src/identity.ts` is the typed source. `discover-models.mjs` is a thin
wrapper over `dist/identity.js`. There is no bot list and no override
file. Discovery reads the host's `agents/<uuid>/profile.json` files.

Slug rule: persona = `profile.json` `name`; slug = lowercased name with
non-alphanumeric runs replaced by `-` (empty → `agent`); session =
`${GROKBOT_NODE_ID:-grokbot}-<slug>`; agent =
`${GROKBOT_AGENT_PREFIX:-grokbot}-<slug>`. When two or more profiles
produce the same slug, every colliding member (including the first) gets
`${slug}-<first 8 of id>` (more of the id if that is still taken). Solo
slugs stay bare. Adding a bot never steals an existing slug via UUID
order; a new collision (1→2) suffixes the original.

Discovery scans `$GROKBOT_AGENTS/<uuid>/profile.json` and skips, by structure:
`group.json` present; placeholder / unused-slot profiles (`placeholder`,
`unused`, `kind`, or the product unused-slot name with no extra identity);
subagent profiles (`parentId` / `subagent`). `identityFor` consults that
roster before the subagent fallback. Verify the resolved roster with
`discover --json` before a backfill. `-v4` state and cursor files stay
keyed by `id + suffix` / `grokbot-capture-state-v4.json` — they follow the
derived session ids. `capture/ingest.mjs` is ingest-only
(search/browse/stats are the memory tools). `pull-bridge.py` calls
`cli.js parse-page` instead of its own header regex.

## Live capture

`watch.mjs` and `run-once.sh` write new-shape rows to `<session>-v3`
(`GROKBOT_SESSION_SUFFIX`, default `-v3`), watch `agents/<id>/store.db`
and `store.db-wal` (WAL mode; both debounce to the same agent) into
`<session>-v3-store` (persisted `seq` cursor), and
`agents/<id>/voice-calls/*.json` into `<session>-v3-voice-<stem>`.
The watcher exits with "build the capture package first" when
`dist/cli.js` / `dist/identity.js` is missing. Watcher state is keyed by
`id + suffix` so migrating `~/.rivetos/capture/state.json` (unsuffixed
size:mtime keys) does not skip the `-v3` sessions. `run-once.sh` stuck
state lives only under `~/.rivetos/grokbot-capture-state/` — it does not
copy the watcher's single `state.json`. `RIVETOS_ROOT` defaults to
`/opt/rivetos`. `capture/ingest.mjs` is a thin wrapper over
`bin/ingest-session.mjs`.

Current Grok Bot chats may be server-side, so local `transcript_entries`
can be empty. The reader still opens the DB read-only and no-ops.

### Publish-lag detection

The host publisher writes `<agentDataDir>/transcript-publish/<agentId>.json`
(`writerSeq`, `publishedThroughSeq`, …). Each watcher pass reads every file
in that directory, computes `lag = writerSeq - publishedThroughSeq`, and
tracks how long `publishedThroughSeq` has stayed still while `lag > 0`.
State lives next to the watcher capture-state file
(`grokbot-publish-lag${GROKBOT_SESSION_SUFFIX}.json`) so other tools can
read it. A clear `WARN publish lag …` line is emitted **once** per agent
when `lag` exceeds the entry threshold or the stall exceeds the time
budget. The warning clears when lag or stall falls to half the enter
threshold (hysteresis), or when the agent catches up (`lag <= 0`); either
reset logs `publish lag cleared`. A malformed file skips that sample and
keeps the previous per-agent stall/warn state. A missing or unreadable
publish directory carries the previous warnings and stall clocks forward.
Warned agents stay warned while the directory is unreadable. The status
file records `dirUnreadableSince` for that stretch. One
`WARN publish dir unreadable …` line is logged when the stretch begins, and
one `publish dir readable again` line when the directory can be read again.
Nothing is logged as cleared during the unreadable stretch. An
agent whose file is gone **while the directory was readable**, or whose
file was read with `lag <= 0`, is cleared. A non-numeric or non-positive
`GROKBOT_PUBLISH_LAG_INTERVAL_MS` falls back to 60000. The status file is
written via a pid-unique temp name.

| knob | default | what it does |
| --- | --- | --- |
| `GROKBOT_PUBLISH_DIR` | `<agentDataDir>/transcript-publish` | publish-state directory |
| `GROKBOT_AGENT_DATA` | parent of `GROKBOT_AGENTS` | used to derive the default publish dir |
| `GROKBOT_PUBLISH_LAG_STATE` | `~/.rivetos/grokbot-publish-lag${SUFFIX}.json` | status file |
| `GROKBOT_PUBLISH_LAG_ENTRIES` | `50` | warn when `lag` exceeds this |
| `GROKBOT_PUBLISH_STALL_HOURS` | `24` | warn when a positive lag has not advanced this long |
| `GROKBOT_PUBLISH_STALL_MS` | hours × 3600000 | same threshold in milliseconds |
| `GROKBOT_PUBLISH_LAG_INTERVAL_MS` | `60000` | idle recheck; invalid values fall back to 60000 |
| `GROKBOT_CAPTURE_CONFIG` | unset | optional JSON `{ "publishLagEntries", "publishStallHours", "publishStallMs" }` |

### Deploy notes (no deploy from this PR)

- Rebuild `/opt/rivetos` (`memory-postgres` and
  `@rivetos/grok-bot-rivet-memory-capture`) **before** any `-v4` ingest.
  The grok-bot writer stores caller `ordinal` / `event_id` / `toolResult` /
  `metadata`, and skips an `event_id` or ordinal already present in that
  session.
- `-v4` is a new sibling of `-v3`. Do not delete or migrate `-v3` rows.
  `GROKBOT_SESSION_SUFFIX=-v4` writes fresh spool/state/cursor files
  (`<session>-v4`, `<session>-v4-store`, `<session>-v4-voice-<stem>`).
  `-v3` state under `~/.rivetos/grokbot-capture-state/` is left alone.
- Row-based re-clean (`-v3-rows`) is a separate session from source
  backfill. store.db and voice-calls have their own suffixes.
  Pick one format per session; do not mix.
- Cutover: after `-v4` is the live writer, retire unsuffixed / `-v2` /
  `-v3` at query time. This package does not DELETE or UPDATE those rows.
  Until they are retired, search and recall show the older copies too.

## Tests

```bash
npx nx test @rivetos/grok-bot-rivet-memory-capture
```

Fixtures are synthetic (fake UUIDs, `example.com`, invented text). They
still cover hidden turns, `<timestamp>` shapes, `send_message` epochs,
tool calls/results, replay blocks, voice calls, and store.db entries.

CI `privacy-scan` hashes every UUID (and grok-bot emails) and compares
against `scripts/privacy-denylist.json`. Add a hash locally with
`node scripts/privacy-denylist-add.mjs '<value>'` — the value is never
written. Fixture `/home/<user>` and `agent-data/agents/<non-fake-uuid>`
paths fail the same job.
