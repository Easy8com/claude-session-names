import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionMessage } from 'claude-code'

import type { SessionRow } from '../types'

const PANE = 'sessions'
const MODEL = 'haiku'
const DIGEST_CHARS = 14000

const rows = atom({ plugin: 'session-names', key: 'rows' } as const, [])
const query = atom({ plugin: 'session-names', key: 'query' } as const, '')
const status = atom({ plugin: 'session-names', key: 'status' } as const, '')
const view = atom({ plugin: 'session-names', key: 'view' } as const, 'sessions')
const project = atom({ plugin: 'session-names', key: 'project' } as const, '')
const projectQuery = atom({ plugin: 'session-names', key: 'projectQuery' } as const, '')

// What the plugin remembers per session in $.store, under `s:<id>`.
type Named = {
  title?: string
  summary?: string
  namedAtTurn?: number
  isLocked?: boolean
  lastDoneAt?: string
}

type Scanned = {
  id: string
  cwd: string | null
  customTitle: string | null
  aiTitle: string | null
  firstPrompt: string | null
  lastPrompt: string | null
  lastDoneAt: string
  resumeDir: string | null
  origin: string | null
}

// Tag colors, picked by the tag's hash so a project keeps its color.
const TAG_COLORS = ['cyan', 'magenta', 'yellow', 'green', '#5fafff', '#ff8787', '#d7af5f', '#af87ff']
const TAG_WIDTH = 10

const SYSTEM = `You name coding-assistant sessions for a list the user searches later.
Read the conversation digest and answer with JSON only: {"title": "...", "summary": "..."}.
- title: 3 to 7 words, at most 60 characters, naming the main goal or outcome of the whole
  conversation so far, not just its first request. Use the language the user writes in.
  No quotes, no trailing period, no generic words like "session" or "help with".
- summary: one or two sentences, at most 220 characters, in the same language: what was done
  or decided, with concrete identifiers (repository, ticket numbers, file or feature names).
- When a current title is given and still fits the focus of the conversation, keep it exactly.`

const recordKey = (id: string) => `s:${id}`

async function recall($: EngineInterface, id: string): Promise<Named> {
  return ((await $.store.get(recordKey(id))) as Named | undefined) ?? {}
}

async function remember($: EngineInterface, id: string, patch: Named) {
  await $.store.set(recordKey(id), { ...(await recall($, id)), ...patch })
}

// Names at the first three turns, then every third, so a session that changes topic follows.
const isNamingTurn = (turn: number, namedAt = 0) =>
  turn > namedAt && (turn <= 3 || turn - namedAt >= 3)

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)}…`

function digest(messages: readonly SessionMessage[]): string {
  const lines = messages.flatMap(m => {
    const tools = m.toolUses.map(t => t.tool)
    const text = m.text.replace(/\s+/g, ' ').trim()
    if (m.role === 'user') {
      return text && !m.toolResults?.length ? [`USER: ${clip(text, 700)}`] : []
    }
    const used = tools.length ? ` [tools: ${[...new Set(tools)].join(', ')}]` : ''

    return text || used ? [`ASSISTANT: ${clip(text, 400)}${used}`] : []
  })
  // Keep the opening request and as much of the recent conversation as fits.
  const head = lines.slice(0, 2)
  const tail: string[] = []
  let room = DIGEST_CHARS - head.join('\n').length
  for (const line of lines.slice(2).reverse()) {
    if ((room -= line.length + 1) < 0) break
    tail.unshift(line)
  }
  const skipped = lines.length - head.length - tail.length

  return [...head, ...(skipped > 0 ? [`… (${skipped} messages left out) …`] : []), ...tail].join('\n')
}

function parseNaming(text: string): { title: string; summary: string } | undefined {
  const json = text.match(/\{[\s\S]*\}/)?.[0]
  if (!json) return undefined
  try {
    const { title, summary } = JSON.parse(json) as { title?: unknown; summary?: unknown }
    if (typeof title !== 'string' || !title.trim()) return undefined
    const clean = title.replace(/^["'„“]+|["'“”.]+$/g, '').replace(/\s+/g, ' ').trim()

    return { title: clip(clean, 60), summary: typeof summary === 'string' ? clip(summary.trim(), 240) : '' }
  } catch {
    return undefined
  }
}

async function nameSession($: EngineInterface, isForced: boolean): Promise<string> {
  const id = await $.session.id()
  const turn = await $.session.turns()
  const known = await recall($, id)
  if (known.isLocked && !isForced) return 'Auto-naming is off for this session.'
  if (!isForced && !isNamingTurn(turn, known.namedAtTurn)) return 'Not a naming turn.'

  const messages = await $.session.messages()
  const current = known.title ? `Current title: ${known.title}\n\n` : ''
  const reply = await $.model.complete({
    model: MODEL,
    system: SYSTEM,
    prompt: `${current}Conversation digest:\n${digest(messages)}`,
    maxTokens: 300,
    effort: 'low',
    timeoutMs: 30000,
  })
  if (!reply.isAnswered) return `No title: ${reply.reason}`
  const named = parseNaming(reply.text)
  if (!named) return 'No title: the reply was not JSON.'

  await remember($, id, { ...named, namedAtTurn: turn })
  if (named.title !== known.title) {
    // From a timer: a command hook (/autoname) may not run another command while it holds the turn.
    $.clock.after(0, () => {
      void $.command.run({ command: 'rename', args: named.title }).catch(err => $.ui.log(`session-names: ${String(err)}`))
    })
  }

  return `Session named: ${named.title}`
}

async function configDir($: EngineInterface) {
  return (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${(await $.env.get('HOME')) ?? ''}/.claude`
}

// Explicit tags from <config dir>/session-names/tags.json: { "~/code/backend": "API" }.
// Kept outside the plugin, so an update of the plugin leaves them alone.
async function loadAliases($: EngineInterface, config: string, home: string): Promise<Map<string, string>> {
  const path = `${config}/session-names/tags.json`
  try {
    if (!(await $.fs.exists(path))) return new Map()
    const raw = JSON.parse(await $.fs.read(path)) as Record<string, string>

    return new Map(Object.entries(raw).map(([dir, tag]) => [dir.replace(/^~(?=\/|$)/, home), tag]))
  } catch (err) {
    // A broken tags.json must not hide the list: fall back to the folder names.
    $.ui.toast(`session-names: tags.json ignored: ${(err as Error).message}`)
    return new Map()
  }
}

// Tags the model made up for projects, kept across sessions: { "/abs/path": "TAG" }.
const TAGS_KEY = 'tags'
const TAG_PATTERN = /^[A-Z0-9][A-Z0-9-]{1,7}$/

const TAG_SYSTEM = `You make short tags for a list of coding projects, one per repository path.
Answer with JSON only: an object mapping each path exactly as given to its tag.
- A tag is 2 to 8 characters: capital letters, digits, at most one hyphen.
- Make it recognizable from the folder name; common abbreviations are welcome
  (devel -> DEV, frontend -> FE, opencode-otel -> OTEL, translatoid2 -> TRANS2).
- Every tag differs from the others and from the tags already in use.`

async function generatedTags($: EngineInterface): Promise<Record<string, string>> {
  return ((await $.store.get(TAGS_KEY)) as Record<string, string> | undefined) ?? {}
}

// Asks the model once for the projects that have no tag yet and keeps the answer.
async function generateTags($: EngineInterface, origins: readonly string[], used: readonly string[]) {
  const reply = await $.model.complete({
    model: MODEL,
    system: TAG_SYSTEM,
    prompt: `Tags already in use: ${used.join(', ') || 'none'}\n\nPaths:\n${origins.join('\n')}`,
    maxTokens: 800,
    effort: 'low',
    timeoutMs: 30000,
  })
  if (!reply.isAnswered) return {}
  const json = reply.text.match(/\{[\s\S]*\}/)?.[0]
  if (!json) return {}

  const answered = JSON.parse(json) as Record<string, unknown>
  const taken = new Set(used)
  const made: Record<string, string> = {}
  for (const origin of origins) {
    const raw = answered[origin]
    const base = typeof raw === 'string' ? raw.trim().toUpperCase() : ''
    if (!TAG_PATTERN.test(base)) continue
    // Two projects never share a tag: the second gets a digit.
    let tag = base
    for (let n = 2; taken.has(tag); n++) tag = `${base.slice(0, 7)}${n}`
    taken.add(tag)
    made[origin] = tag
  }
  await $.store.set(TAGS_KEY, { ...(await generatedTags($)), ...made })

  return made
}

// Tags known without asking the model: an alias from tags.json, the home directory, /tmp.
function fixedTag(origin: string, home: string, aliases: Map<string, string>) {
  const alias = aliases.get(origin)
  if (alias) return alias
  if (origin === home) return '~'
  if (origin.startsWith('/tmp/')) return 'TMP'

  return undefined
}

// Until the model has named a project, its folder name stands in.
function folderTag(origin: string) {
  const name = origin.split('/').filter(Boolean).at(-1) ?? '?'
  // shop.example.com reads as SHOP.
  const short = /^[\w-]+(\.[a-z]{2,})+$/i.test(name) ? (name.split('.')[0] ?? name) : name

  return short.toUpperCase().slice(0, TAG_WIDTH)
}

function tagColor(tag: string) {
  let hash = 0
  for (const ch of tag) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0

  return TAG_COLORS[hash % TAG_COLORS.length]
}

async function loadRows($: EngineInterface): Promise<{ list: SessionRow[]; untagged: string[] }> {
  const config = await configDir($)
  const home = (await $.env.get('HOME')) ?? ''
  const aliases = await loadAliases($, config, home)
  const cache = `${home}/.cache/claude-session-names/scan.json`
  const run = await $.process.run(
    ['python3', '-I', `${$.plugin.root}/scripts/scan.py`, `${config}/projects`, cache],
    { timeoutMs: 120000 },
  )
  if (run.exitCode !== 0) throw new Error(run.stderr.trim().split('\n').at(-1) ?? 'scan failed')

  const scanned = JSON.parse(run.stdout) as Scanned[]
  const generated = await generatedTags($)
  const untagged = new Set<string>()
  const list = await Promise.all(
    scanned.map(async (s): Promise<SessionRow> => {
      const named = await recall($, s.id)
      const lastDoneAt =
        named.lastDoneAt && named.lastDoneAt > s.lastDoneAt ? named.lastDoneAt : s.lastDoneAt

      const cwd = s.resumeDir ?? s.cwd ?? ''
      const origin = s.origin ?? cwd
      const tag = fixedTag(origin, home, aliases) ?? generated[origin]
      if (!tag) untagged.add(origin)

      return {
        id: s.id,
        cwd,
        origin,
        tag: tag ?? folderTag(origin),
        // A /rename the person typed (custom title) wins over the plugin's own name.
        title: s.customTitle ?? named.title ?? s.aiTitle ?? s.firstPrompt ?? '(untitled)',
        summary: named.summary ?? '',
        firstPrompt: s.firstPrompt ?? '',
        lastPrompt: s.lastPrompt ?? '',
        lastDoneAt,
      }
    }),
  )

  return { list: list.sort((a, b) => (a.lastDoneAt < b.lastDoneAt ? 1 : -1)), untagged: [...untagged] }
}

const fold = (text: string) =>
  text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

// Every word of the query has to occur somewhere in the row. The tag goes in as the list
// shows it, so `[dev]` finds the DEV project only and `dev` still matches it too.
function matches(row: SessionRow, words: readonly string[]) {
  const tag = `[${row.tag}]`
  const hay = fold([row.title, tag, row.summary, row.cwd, row.firstPrompt, row.lastPrompt, row.id].join(' '))

  return words.every(w => hay.includes(w))
}

function when(iso: string) {
  const d = new Date(iso)
  const two = (n: number) => String(n).padStart(2, '0')

  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

// One row of the projects list: a tag and the sessions under it, newest first.
type Project = { tag: string; origins: string[]; count: number; lastDoneAt: string }

// Grouped by tag, as the sessions list shows and filters them: TMP or an alias can span
// several folders. The rows come newest first, so the projects do too.
function projectsOf(list: readonly SessionRow[]): Project[] {
  const byTag = new Map<string, Project>()
  for (const row of list) {
    const known = byTag.get(row.tag)
    if (!known) {
      byTag.set(row.tag, { tag: row.tag, origins: [row.origin], count: 1, lastDoneAt: row.lastDoneAt })
      continue
    }
    known.count += 1
    if (!known.origins.includes(row.origin)) known.origins.push(row.origin)
  }

  return [...byTag.values()]
}

const tilde = (path: string, home: string) =>
  home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path

function matchesProject(p: Project, words: readonly string[], home: string) {
  const hay = fold([`[${p.tag}]`, ...p.origins, ...p.origins.map(o => tilde(o, home))].join(' '))

  return words.every(w => hay.includes(w))
}

async function tagProjects($: EngineInterface, untagged: readonly string[]) {
  const before = await read($, rows)
  const used = [...new Set(before.map(r => r.tag))]
  const made = await generateTags($, untagged, used)
  await update($, rows, list =>
    list.map(r => {
      const tag = made[r.origin]
      return tag ? { ...r, tag } : r
    }),
  )
  // A project picked while its folder name stood in for the tag stays picked.
  const picked = await read($, project)
  const renamed = before.find(r => r.tag === picked && made[r.origin])
  if (picked && renamed) await update($, project, () => made[renamed.origin] ?? picked)
}

// `cs` starts Claude Code with /sessions and this variable naming an empty file: Enter writes
// the chosen session there and quits, and `cs` resumes the session in the same terminal.
async function pickFile($: EngineInterface): Promise<string | undefined> {
  const pick = await $.env.get('SESSION_NAMES_PICK')

  // A picker the person went on to work in is an ordinary session.
  return pick && (await $.session.turns()) === 0 ? pick : undefined
}

function quit($: EngineInterface) {
  // From a timer: a hook may not run another command while it holds the session.
  $.clock.after(0, () => {
    void $.command.run({ command: 'exit', args: '' }).catch(err => $.ui.log(`session-names: ${String(err)}`))
  })
}

const CS_BEGIN = '# >>> session-names: cs >>>'
const CS_END = '# <<< session-names: cs <<<'

// Self-contained, so `cs` keeps working whatever version of the plugin is installed.
// The picker runs in a folder of its own: Claude Code asks to trust a folder once, but the
// home directory, where a new terminal starts, every time.
const CS_FUNCTION = `${CS_BEGIN}
# cs [search]: pick a Claude Code session and resume it in this terminal. Written by /install-cs.
cs() {
  local pick id dir picker="$HOME/.cache/claude-session-names/picker"
  mkdir -p "$picker" && pick=$(mktemp "\${TMPDIR:-/tmp}/claude-cs.XXXXXX") || return
  (cd "$picker" && SESSION_NAMES_PICK="$pick" claude "/sessions $*")
  read -r id dir < "$pick"
  rm -f "$pick"
  [ -n "$id" ] || return 0
  cd "$dir" && claude --resume "$id"
}
${CS_END}`

// The file the person's shell reads when a terminal opens.
async function shellRc($: EngineInterface): Promise<string | undefined> {
  const home = (await $.env.get('HOME')) ?? ''
  const shell = ((await $.env.get('SHELL')) ?? '').split('/').at(-1)
  if (shell === 'zsh') return `${(await $.env.get('ZDOTDIR')) ?? home}/.zshrc`
  if (shell !== 'bash') return undefined
  // A terminal on macOS starts a login shell, which reads .bash_profile and not .bashrc.
  const os = await $.process.run(['uname', '-s'], { timeoutMs: 5000 })

  return `${home}/${os.stdout.trim() === 'Darwin' ? '.bash_profile' : '.bashrc'}`
}

function withoutCs(text: string) {
  const start = text.indexOf(CS_BEGIN)
  const end = text.indexOf(CS_END, start)
  if (start < 0 || end < 0) return text

  return text.slice(0, start).replace(/\n+$/, '\n') + text.slice(end + CS_END.length).replace(/^\n+/, '')
}

async function installCs($: EngineInterface, isRemoval: boolean): Promise<string> {
  const rc = await shellRc($)
  if (!rc) return `cs works in bash and zsh; your shell is ${(await $.env.get('SHELL')) ?? 'unknown'}.`
  const old = (await $.fs.exists(rc)) ? await $.fs.read(rc) : ''
  const kept = withoutCs(old)
  if (isRemoval) {
    if (kept === old) return `cs is not in ${rc}.`
    await $.fs.write(rc, kept)
    return `cs removed from ${rc}. Terminals already open keep it until they close.`
  }
  const base = kept.replace(/\n+$/, '')
  await $.fs.write(rc, `${base ? `${base}\n\n` : ''}${CS_FUNCTION}\n`)

  return `cs installed in ${rc}. Open a new terminal (or run: source ${rc}) and type cs.`
}

async function openOverview($: EngineInterface, initial: string) {
  await update($, query, () => initial)
  await update($, view, () => 'sessions')
  await update($, project, () => '')
  await update($, projectQuery, () => '')
  await update($, status, () => 'Loading sessions…')
  await $.ui.open({ id: PANE, title: 'Sessions', focus: true, closeOnEscape: true })
  try {
    const { list, untagged } = await loadRows($)
    await update($, rows, () => list)
    await update($, status, () => '')
    if (untagged.length) {
      // Off the command's dispatch: the list shows at once, the tags follow.
      $.clock.after(0, () => {
        void tagProjects($, untagged).catch(err => $.ui.log(`session-names: tags: ${String(err)}`))
      })
    }
  } catch (err) {
    await update($, status, () => `Scan failed: ${(err as Error).message}`)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'sessions',
      description: 'Finished sessions by last completion, searchable',
      argumentHint: '[search]',
    })
    await $.command.register({
      name: 'autoname',
      description: 'Name this session from the conversation (now | off | on)',
      argumentHint: 'now | off | on',
    })
    await $.command.register({
      name: 'install-cs',
      description: 'Add the cs shell command: pick a session in a terminal and resume it there',
      argumentHint: '[remove]',
    })

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined && e.reason === 'answer') {
      const id = await $.session.id()
      await remember($, id, { lastDoneAt: new Date(await $.clock.now()).toISOString() })
      // Off the turn's dispatch: the model call must not hold the prompt.
      $.clock.after(0, () => {
        void nameSession($, false).catch(err => $.ui.log(`session-names: ${String(err)}`))
      })
    }

    return done
  })

  // A rename the person typed is theirs: stop renaming this session.
  on('command.run', { command: 'rename' }, async ($, e, next) => {
    if (e.origin.kind !== 'plugin') {
      await remember($, await $.session.id(), { isLocked: true })
    }

    return next(e)
  })

  on('command.run', { command: 'autoname' }, async ($, e) => {
    const id = await $.session.id()
    const arg = e.args.trim()
    if (arg === 'off') {
      await remember($, id, { isLocked: true })
      return { text: 'Auto-naming is off for this session.' }
    }
    if (arg === 'on') {
      await remember($, id, { isLocked: false })
    }

    return { text: await nameSession($, true) }
  })

  on('command.run', { command: 'sessions' }, async ($, e) => {
    await openOverview($, e.args.trim())

    return { text: 'Sessions pane opened.' }
  })

  on('command.run', { command: 'install-cs' }, async ($, e) => ({
    text: await installCs($, e.args.trim() === 'remove'),
  }))

  // Esc in the picker cancels it: back to the shell, nothing to resume.
  on('ui.close', { id: PANE }, async ($, e, next) => {
    const done = await next(e)
    if (e.origin.kind === 'person' && (await pickFile($))) quit($)

    return done
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const table = $.ui.resolve(e)
    const { Box, Text, Button } = table
    const list = await read($, rows)
    const note = await read($, status)
    const shown = await read($, view)
    const picked = await read($, project)
    const home = (await $.env.get('HOME')) ?? ''
    const room = Math.max(3, (e.viewport?.rows ?? 30) - 7)
    const width = e.props.bodyColumns
    const pick = await pickFile($)

    // The Button pressed is gone after the redraw: the ring goes to the field of the new view.
    const focus = (key: string) => {
      void $.ui.focus({ requestId: PANE, key }).catch(() => undefined)
    }
    const show = async (next: 'sessions' | 'projects', tag?: string) => {
      if (tag !== undefined) {
        await update($, project, () => tag)
        await update($, query, () => '')
      }
      if (next === 'projects') await update($, projectQuery, () => '')
      await update($, view, () => next)
      focus(next === 'projects' ? 'pq' : 'q')
    }

    const field = (key: string, value: string, placeholder: string, set: (value: string) => void) =>
      'Input' in table ? (
        <table.Input
          key={key}
          label="Search"
          placeholder={placeholder}
          value={value}
          autoFocus
          onInput={set}
          onSubmit={set}
        />
      ) : (
        value && <Text>Search: {value}</Text>
      )

    if (shown === 'projects') {
      const q = await read($, projectQuery)
      const words = fold(q).split(/\s+/).filter(Boolean)
      const all = projectsOf(list)
      const found = words.length ? all.filter(p => matchesProject(p, words, home)) : all
      // The All projects row takes one of the lines.
      const fits = words.length ? room : room - 1
      const tagWidth = Math.max(1, ...found.slice(0, fits).map(p => p.tag.length))

      return (
        <Box flexDirection="column">
          <Box flexDirection="row">
            <Button key="to-sessions" plain dimColor onPress={() => void show('sessions')}>
              ‹ Sessions
            </Button>
          </Box>
          {field('pq', q, 'tag or folder', value => void update($, projectQuery, () => value))}
          <Text dimColor>
            {note ||
              `${found.length} of ${all.length} projects · Enter shows its sessions · ${pick ? 'Esc cancels' : 'Esc closes'}`}
          </Text>
          {!words.length && (
            <Button key="project:" plain onPress={() => void show('sessions', '')}>
              <Text dimColor>{''.padEnd(17)}</Text>
              {'All projects'}
              <Text dimColor>{` · ${list.length} sessions`}</Text>
            </Button>
          )}
          {found.slice(0, fits).map(p => {
            const more = p.origins.length > 1 ? ` +${p.origins.length - 1}` : ''
            const count = `${more} · ${p.count} ${p.count === 1 ? 'session' : 'sessions'}`

            return (
              <Button key={`project:${p.tag}`} plain onPress={() => void show('sessions', p.tag)}>
                <Text dimColor>{when(p.lastDoneAt)} </Text>
                <Text color={tagColor(p.tag)}>{`[${p.tag}]`.padEnd(tagWidth + 3)}</Text>
                {clip(tilde(p.origins[0] ?? '', home), Math.max(20, width - tagWidth - 21 - count.length))}
                <Text dimColor>{count}</Text>
              </Button>
            )
          })}
          {found.length > fits && <Text dimColor>… {found.length - fits} more, narrow the search</Text>}
        </Box>
      )
    }

    const q = await read($, query)
    const words = fold(q).split(/\s+/).filter(Boolean)
    // A picked project is an exact filter on the tag, not a word of the search: a session
    // elsewhere that mentions [DEV] stays out.
    const scope = picked ? list.filter(r => r.tag === picked) : list
    const found = words.length ? scope.filter(r => matches(r, words)) : scope
    const tagWidth = Math.max(1, ...found.slice(0, room).map(r => r.tag.length))
    const origin = scope[0]?.origin

    const resume = async (row: SessionRow) => {
      if (pick) {
        await $.fs.write(pick, `${row.id} ${row.cwd}\n`)
        quit($)
        return
      }
      const cmd = `cd '${row.cwd}' && claude --resume ${row.id}`
      const copied = await $.ui.copy({ text: cmd, surface: e.surface })
      $.ui.toast(copied.isCopied ? `Copied: ${cmd}` : cmd)
    }

    return (
      <Box flexDirection="column">
        <Box flexDirection="row">
          <Button key="to-projects" plain onPress={() => void show('projects')}>
            <Text dimColor>Project: </Text>
            {picked ? <Text color={tagColor(picked)}>{`[${picked}]`}</Text> : <Text>all</Text>}
            <Text dimColor>
              {`${picked ? ` ${clip(tilde(origin ?? '', home), Math.max(10, width - picked.length - 26))}` : ''} › (↑ Enter)`}
            </Text>
          </Button>
        </Box>
        {field('q', q, 'words from title, summary, prompt or path', value => void update($, query, () => value))}
        <Text dimColor>
          {note ||
            `${found.length} of ${scope.length} sessions · ${pick ? 'Enter resumes it here · Esc cancels' : 'Enter copies the resume command · Esc closes'}`}
        </Text>
        {found.slice(0, room).map(row => (
          <Button key={row.id} plain onPress={() => void resume(row)}>
            <Text dimColor>{when(row.lastDoneAt)} </Text>
            <Text color={tagColor(row.tag)}>{`[${row.tag}]`.padEnd(tagWidth + 3)}</Text>
            {clip(row.title, Math.max(20, width - tagWidth - 21))}
          </Button>
        ))}
        {found.length > room && <Text dimColor>… {found.length - room} more, narrow the search</Text>}
      </Box>
    )
  })
}
