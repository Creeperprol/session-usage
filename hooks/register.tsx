import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Snap } from '../types'

// ---- usage pane: helpers ----
const USAGE_PANE = 'usage-bar'
const snap = atom({ plugin: 'session-usage', key: 'snap' } as const, null)
const showTools = atom({ plugin: 'session-usage', key: 'showTools' } as const, true)
const showWhere = atom({ plugin: 'session-usage', key: 'showWhere' } as const, true)
const title = atom({ plugin: 'session-usage', key: 'title' } as const, '')
const effort = atom({ plugin: 'session-usage', key: 'effort' } as const, '')

const EFFORT_COLOR: Record<string, string> = { low: 'blue', medium: 'cyan', high: 'green', xhigh: 'magenta', max: 'red' }

const human = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}m` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : `${Math.round(n)}`

const tone = (p: number) => (p < 50 ? 'cyan' : p < 75 ? 'yellow' : p < 90 ? 'magenta' : 'red')

const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']

// Smooth bar: full cells, one partial eighth, then a dim track.
const bar = (p: number, width: number) => {
  const cells = (Math.min(100, Math.max(0, p)) / 100) * width
  const full = Math.floor(cells)
  const part = EIGHTHS[Math.floor((cells - full) * 8)]
  return { fill: '█'.repeat(full) + part, track: '░'.repeat(Math.max(0, width - full - (part ? 1 : 0))) }
}

const LABEL: Record<string, string> = { five_hour: '5-HOUR', seven_day: 'WEEKLY', spend_limit: 'SPEND' }
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

const reset = (iso?: string) => {
  if (!iso) return ''
  const d = new Date(iso)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return d.toDateString() === new Date().toDateString() ? `resets ${hm}` : `resets ${DAYS[d.getDay()]} ${hm}`
}

const span = (ms: number) => {
  const m = Math.max(0, Math.floor(ms / 60000))
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

type Usage = {
  startedAt: number
  context: { percent?: number; tokens?: number; window: number; breakdown?: any }
  rateLimits: { kind: string; percentUsed: number; resetsAt?: string }[]
  cost?: { usd: number }
}

const toSnap = (u: Usage, prev: Snap | null): Snap => {
  const b = u.context.breakdown
  return {
    percent: u.context.percent ?? 0,
    tokens: u.context.tokens ?? 0,
    window: u.context.window,
    limits: u.rateLimits.map(r => ({ kind: r.kind, percentUsed: r.percentUsed, resetsAt: r.resetsAt })),
    usd: u.cost ? u.cost.usd : null,
    startedAt: u.startedAt,
    model: b ? b.model : (prev ? prev.model : ''),
    cats: b
      ? b.categories
          .filter((c: any) => c.kind === 'used' && c.tokens > 0)
          .map((c: any) => ({ name: c.name, tokens: c.tokens }))
          .sort((a: any, z: any) => z.tokens - a.tokens)
      : (prev ? prev.cats : []),
    compactAt: b ? (b.autoCompactThreshold ?? null) : (prev ? prev.compactAt : null),
  }
}

// detail: also itemise the window (local estimate, free); the light call keeps the last itemising.
async function refresh($: any, detail: boolean) {
  const prev = await read($, snap)
  const u = await $.session.usage(detail ? { breakdown: 'summary' } : undefined)
  const next = toSnap(u, prev)
  await update($, snap, () => next)
  $.ui.invalidate('ui.render')
  void shareUsage($, next)
}

// Usage snapshot for the Radar tmux sidebar and the AI Remote app (~/.ai-link/usage/<session>.json),
// at most every 10 s. Best effort: the pane never waits on it or fails over it.
let sharedAt = 0
const SHARE_SCRIPT = 'd="$HOME/.ai-link/usage"; mkdir -p "$d" && printf %s "$1" > "$d/$2.tmp" && mv "$d/$2.tmp" "$d/$2.json"'
export const usageFile = (id: string, s: Snap, name: string, level: string, cwd: string, now: number) => ({
  id, name: name || `claude-${id.slice(0, 4)}`, model: s.model || '', effort: level || '', cwd,
  ctxUsed: s.tokens, ctxLimit: s.window, ctxPct: Math.round(s.percent), costUsd: s.usd,
  rateLimits: Object.fromEntries(s.limits.map(l => [l.kind, { pct: l.percentUsed, resetsAt: l.resetsAt ?? null }])),
  at: now,
})
async function shareUsage($: any, s: Snap) {
  try {
    const now = Date.now()
    if (now - sharedAt < 10_000) return
    sharedAt = now
    const id = String(await $.session.id())
    if (!/^[\w-]+$/.test(id)) return
    const cwd = String(await $.session.cwd()).split('/').pop() || ''
    const body = usageFile(id, s, (await read($, title)) || '', (await read($, effort)) || '', cwd, now)
    await $.process.run(['sh', '-c', SHARE_SCRIPT, 'sh', JSON.stringify(body), id])
  } catch {
    // sharing is optional
  }
}

type Call = { id: string; tool: string; hint: string; isDone: boolean }

const hintOf = (input: any): string => {
  if (!input || typeof input !== 'object') return ''
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? ''
  return String(v).replace(/\s+/g, ' ').slice(0, 60)
}


// Called from the shared session.start hook (a module may register each event once).
async function usageStart($: any, autoOpen: boolean) {
  await $.command.register({ name: 'usage-bar', description: 'Open the usage meters in a side pane' })
  if (autoOpen) void $.ui.open({ id: USAGE_PANE, title: 'Usage' })
  await refresh($, true)
}

// Called from the shared prompt hook: the reasoning effort this turn runs at.
async function usageEffort($: any, level: string) {
  try {
    if (level) await update($, effort, () => level)
  } catch {
    // cosmetic only
  }
}

// Called from the shared /rename and prompt hooks: the pane header follows the session's name.
async function usageNamed($: any, name: string) {
  try {
    if (name) await update($, title, () => name)
  } catch {
    // the name is cosmetic; never block anything over it
  }
}

export const register: Register = (on, options) => {
  // Module-level state for the pane (counts of this session's turns and tool calls).
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try {
      await usageStart($, options.autoOpen !== false)
    } catch {
      // the pane is a convenience; never block a session start over it
    }
    return r
  })

  on('command.run', { command: 'rename' }, async ($, e, next) => {
    const r = await next(e)
    await usageNamed($, e.args.trim())
    return r
  })

  on('classic.UserPromptSubmit', async ($, e, next) => {
    await usageNamed($, e.session_title ? String(e.session_title) : '')
    await usageEffort($, e.effort ? String(e.effort.level) : '')
    return next(e)
  })

  let turns = 0
  let askedOnce = false
  let tools = 0
  let calls: Call[] = []
  const counts: Record<string, number> = {}

  on('command.run', { command: 'usage-bar' }, async $ => {
    await $.ui.open({ id: USAGE_PANE, title: 'Usage' })
    return { text: 'Usage pane opened.' }
  })

  // A resumed session already has its name when it starts.
  on('classic.SessionStart', async ($, e, next) => {
    try {
      if (e.session_title) await update($, title, () => String(e.session_title))
    } catch {
      // cosmetic only
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    turns += 1
    // A pane the mod opens on its own waits below 144 columns; one opened in answer to the
    // person's prompt is seated from 110. So ask once, on their first prompt.
    if (!askedOnce && options.autoOpen !== false) {
      askedOnce = true
      try {
        await $.ui.open({ id: USAGE_PANE, title: 'Usage' })
      } catch {
        // the pane is a convenience; never block a prompt over it
      }
    }
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    await refresh($, true)
    return next(e)
  })

  // Keep the meters moving between turns: refresh after every tool call.
  on('tool.call', async ($, e, next) => {
    tools += 1
    counts[e.tool] = (counts[e.tool] ?? 0) + 1
    const call: Call = { id: e.tool_use_id ?? `${e.tool}-${tools}`, tool: e.tool, hint: hintOf(e), isDone: false }
    calls = [...calls, call].slice(-12)
    $.ui.invalidate('ui.render')
    const r = await next(e)
    calls = calls.map(c => (c.id === call.id ? { ...c, isDone: true } : c))
    try {
      await refresh($, false)
    } catch {
      // a failed refresh must never affect the tool call
    }
    return r
  })

  on('ui.render', { component: 'Pane', requestId: USAGE_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    let s: Snap
    let now = 0
    let isTools = true
    let isWhere = true
    let name = ''
    let level = ''
    let sid = ''
    try {
      s = (await read($, snap)) ?? toSnap(await $.session.usage({ breakdown: 'summary' }), null)
      now = await $.clock.now()
      isTools = await read($, showTools)
      isWhere = await read($, showWhere)
      name = await read($, title)
      level = await read($, effort)
      sid = (await $.session.id()).slice(0, 8)
    } catch (err) {
      return <Text color="red">usage error: {String(err)}</Text>
    }

    const width = Math.max(8, (e.props.bodyColumns ?? 30) - 2)
    const age = Math.max(1, now - s.startedAt)
    const perHour = s.usd !== null ? (s.usd / age) * 3600000 : null

    const Meter = ({ label, p, note }: { label: string; p: number; note?: string }) => {
      const b = bar(p, width)
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Box>
            <Text bold>{label}</Text>
            <Text bold color={tone(p)}>  {Math.round(p)}%</Text>
          </Box>
          <Text>
            <Text color={tone(p)}>{b.fill}</Text>
            <Text dimColor>{b.track}</Text>
          </Text>
          {note ? <Text dimColor>{note}</Text> : null}
        </Box>
      )
    }

    const Row = ({ k, v, color }: { k: string; v: string; color?: string }) => (
      <Box>
        <Text dimColor>{k.padEnd(10)}</Text>
        <Text bold color={color}>{v}</Text>
      </Box>
    )

    const top = s.cats.slice(0, 6)
    const biggest = top.length ? top[0].tokens : 1

    return (
      <Box flexDirection="column" paddingX={1}>
        <Text bold color="white">{name || 'untitled session'}</Text>
        <Text dimColor>{sid}</Text>
        <Text>
          {s.model ? <Text bold color="cyan">{s.model}</Text> : null}
          <Text dimColor> · effort </Text>
          <Text bold color={EFFORT_COLOR[level] ?? 'white'}>{level || '—'}</Text>
        </Text>
        <Text dimColor>session {span(age)}</Text>
        <Text> </Text>

        <Meter
          label="CONTEXT"
          p={s.percent}
          note={`${human(s.tokens)} / ${human(s.window)} tokens${
            s.compactAt ? ` · compacts at ${human(s.compactAt)}` : ''
          }`}
        />
        {s.limits.map(l => (
          <Meter key={l.kind} label={LABEL[l.kind] ?? l.kind} p={l.percentUsed} note={reset(l.resetsAt)} />
        ))}

        {top.length ? (
          <Box flexDirection="column" marginBottom={1}>
            <Text bold>WHERE CONTEXT GOES</Text>
            {(isWhere ? top : []).map(c => {
              const b = bar((c.tokens / biggest) * 100, 6)
              return (
                <Text key={c.name}>
                  <Text color="cyan">{b.fill}</Text>
                  <Text dimColor>{b.track} </Text>
                  <Text>{c.name} </Text>
                  <Text dimColor>{human(c.tokens)}</Text>
                </Text>
              )
            })}
            {isWhere && s.cats.length > top.length ? (
              <Text dimColor>+{s.cats.length - top.length} more</Text>
            ) : null}
          </Box>
        ) : null}

        <Box flexDirection="column" marginBottom={1}>
          <Text bold>TOOLS</Text>
          {calls.length === 0 ? <Text dimColor>none yet</Text> : null}
          {(isTools ? calls.slice(-5) : []).map(c => (
            <Text key={c.id} wrap="truncate">
              <Text color={c.isDone ? 'green' : 'yellow'}>{c.isDone ? '✓ ' : '● '}</Text>
              <Text bold={!c.isDone}>{c.tool}</Text>
              <Text dimColor> {c.hint}</Text>
            </Text>
          ))}
          {Object.keys(counts).length ? (
            <Text dimColor>
              {Object.entries(counts)
                .sort((a, z) => z[1] - a[1])
                .slice(0, 4)
                .map(([k, n]) => `${k}×${n}`)
                .join('  ')}
            </Text>
          ) : null}
        </Box>

        <Text bold>SESSION</Text>
        <Row k="turns" v={String(turns)} />
        <Row k="tool calls" v={String(tools)} />
        {s.usd !== null ? <Row k="cost" v={`$${s.usd.toFixed(2)}`} color="green" /> : null}
        {perHour !== null && age > 120000 ? <Row k="burn" v={`$${perHour.toFixed(2)}/h`} /> : null}

        <Box flexDirection="column" marginTop={1}>
          <Box>
            <Button key="refresh" label="Refresh" hotkey="r" onPress={() => refresh($, true)} />
            <Text> </Text>
            <Button
              key="reset"
              label="Reset counts"
              onPress={() => {
                turns = 0
                tools = 0
                calls = []
                for (const k of Object.keys(counts)) delete counts[k]
                $.ui.invalidate('ui.render')
              }}
            />
          </Box>
          <Box>
            <Button
              key="tools"
              label={isTools ? 'Hide tools' : 'Show tools'}
              onPress={() => update($, showTools, v => !v)}
            />
            <Text> </Text>
            <Button
              key="where"
              label={isWhere ? 'Hide breakdown' : 'Show breakdown'}
              onPress={() => update($, showWhere, v => !v)}
            />
          </Box>
        </Box>
      </Box>
    )
  })
}
