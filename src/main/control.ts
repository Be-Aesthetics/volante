// The app's own tools, served next to the tools it routes, so an AI app can
// look after its servers without driving the window.
//
// Whatever an AI reads can try to steer it, so these tools never widen access
// on their own. Reading, restarting and narrowing work right away. Anything
// that adds a server, turns on more tools, deletes or edits another app's
// config waits for a click in a native dialog. The access token, saved secrets
// and security settings can't be read or changed from here at all.

import { z } from 'zod'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { WEBFLOW_PREFIX, WEBFLOW_URL, slugPrefix, type ActivityEntry, type ClientId, type ClientView, type RouterStatus, type ServerConfig, type ToolPolicy } from '../shared/types'
import { BRAND } from '../shared/brand'
import { errMsg, type Upstream, type UpstreamManager } from './upstream'

export interface Approval {
  title: string
  detail: string
  /** Label of the button that goes ahead. */
  action: string
}

export interface ControlDeps {
  version: string
  ups: UpstreamManager
  enabled: () => boolean
  router: () => RouterStatus
  activity: () => ActivityEntry[]
  clients: () => ClientView[]
  connectApp: (id: ClientId) => void
  disconnectApp: (id: ClientId) => void
  addServer: (p: Partial<ServerConfig>) => ServerConfig
  /** Opens the provider's sign-in page in the browser; false when none is needed. */
  signIn: (id: string) => Promise<boolean>
  /** Asks the person at the computer. Resolves true only if they click the action. */
  approve: (a: Approval, signal?: AbortSignal) => Promise<boolean>
}

const PREFIX = `${BRAND.clientKey}__`
/** From narrowest to widest: each level exposes everything the one before it does. */
const WIDTH: Record<ToolPolicy, number> = { custom: 0, readonly: 1, safe: 2, all: 3 }
const POLICY_LABEL: Record<ToolPolicy, string> = { all: 'Allow everything', readonly: 'Look only', safe: 'No deleting', custom: 'Choose tools' }
const APPS = ['claude-desktop', 'claude-code', 'cursor', 'vscode', 'windsurf', 'antigravity', 'gemini', 'codex'] as const satisfies readonly ClientId[]
/** How long an action waits for a server to come up before answering anyway. */
const SETTLE_MS = 15_000

/** One line, no control or direction-changing characters: a caller can't fake extra lines in a dialog. */
export function plain(s: string, max = 300): string {
  const t = s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim()
  return t.length > max ? t.slice(0, max) + '…' : t
}

/** An address without its login, query or fragment, where keys tend to live. */
function bareUrl(url: string): string {
  try {
    const u = new URL(url)
    return u.origin + u.pathname
  } catch {
    return '(invalid address)'
  }
}

/** Blanks a server's own secrets (env, headers, arguments, address query) out of its logs and errors. */
export function redact(cfg: ServerConfig, text: string): string {
  const secrets = new Set<string>()
  for (const v of [...Object.values(cfg.env ?? {}), ...Object.values(cfg.headers ?? {})]) {
    secrets.add(v)
    const bearer = /^(?:bearer|basic|token)\s+(.+)$/i.exec(v)
    if (bearer) secrets.add(bearer[1])
  }
  for (const a of cfg.args ?? []) {
    secrets.add(a)
    const eq = a.indexOf('=')
    if (eq > 0) secrets.add(a.slice(eq + 1))
  }
  if (cfg.url) {
    try {
      const u = new URL(cfg.url)
      for (const v of [u.search, u.username, u.password, ...u.searchParams.values()]) secrets.add(v)
    } catch {
      /* an invalid address holds nothing to hide */
    }
  }
  let out = text
  for (const s of [...secrets].filter((x) => x.length >= 6).sort((a, b) => b.length - a.length)) out = out.split(s).join('[hidden]')
  return out
}

const server = z.string().min(1).max(200).describe('The server, by name or tool prefix as status lists it. A Webflow workspace also works by its own name.')
const permission = z.enum(['everything', 'look_only', 'no_deleting', 'choose_tools'])
const TO_POLICY: Record<z.infer<typeof permission>, ToolPolicy> = { everything: 'all', look_only: 'readonly', no_deleting: 'safe', choose_tools: 'custom' }
const FROM_POLICY = Object.fromEntries(Object.entries(TO_POLICY).map(([k, v]) => [v, k])) as Record<ToolPolicy, z.infer<typeof permission>>

interface Ctx {
  client: string
  signal?: AbortSignal
}
interface OwnTool {
  description: string
  schema: z.ZodType
  annotations: Tool['annotations']
  run: (args: never, ctx: Ctx) => Promise<unknown>
}

function own<S extends z.ZodType>(t: { description: string; schema: S; annotations: Tool['annotations']; run: (args: z.infer<S>, ctx: Ctx) => Promise<unknown> }): OwnTool {
  return t as unknown as OwnTool
}

const READ = { readOnlyHint: true, openWorldHint: false }
const CHANGE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
const DELETE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false }

export class Control {
  private asking = false
  private readonly tools: Record<string, OwnTool>

  constructor(private d: ControlDeps) {
    this.tools = this.define()
  }

  list(): Tool[] {
    if (!this.d.enabled()) return []
    return Object.entries(this.tools).map(([name, t]) => {
      const { $schema: _, ...inputSchema } = z.toJSONSchema(t.schema) as Record<string, unknown>
      return { name: PREFIX + name, description: `[${BRAND.name}] ${t.description}`, inputSchema: inputSchema as Tool['inputSchema'], annotations: t.annotations }
    })
  }

  has(name: string): boolean {
    return this.d.enabled() && name.startsWith(PREFIX) && Object.hasOwn(this.tools, name.slice(PREFIX.length))
  }

  async call(name: string, args: unknown, client = 'An AI app', signal?: AbortSignal): Promise<CallToolResult> {
    try {
      const t = this.tools[name.slice(PREFIX.length)]
      const parsed = t.schema.safeParse(args ?? {})
      if (!parsed.success) throw new Error(z.prettifyError(parsed.error))
      const r = await t.run(parsed.data as never, { client: plain(client, 60), signal })
      return { content: [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 2) }] }
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: errMsg(e) }] }
    }
  }

  // -------------------------------------------------------------------------

  private find(q: string): Upstream {
    const all = this.d.ups.all()
    const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    const label = (u: Upstream): string => `${u.cfg.name} (${u.cfg.prefix})`
    const exact = all.filter((u) => u.cfg.prefix === q || u.cfg.name === q)
    const hits = exact.length ? exact : all.filter((u) => [u.cfg.prefix, u.cfg.name, u.cfg.name.replace(WEBFLOW_PREFIX, '')].some((s) => norm(s) === norm(q)))
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) throw new Error(`Several servers match "${plain(q)}": ${hits.map(label).join(', ')}. Use the prefix.`)
    throw new Error(`No server called "${plain(q)}". ${all.length ? `Servers: ${all.map(label).join(', ')}` : 'None have been added yet.'}`)
  }

  private brief(u: Upstream): Record<string, unknown> {
    const v = u.view()
    return {
      name: v.config.name,
      prefix: v.config.prefix,
      status: v.config.enabled ? v.status : 'off',
      error: v.error && redact(v.config, v.error),
      permission: FROM_POLICY[v.config.policy],
      tools: `${v.exposedCount} of ${v.tools.length} on`
    }
  }

  private async settle(u: Upstream): Promise<void> {
    const until = Date.now() + SETTLE_MS
    while (u.status === 'starting' && Date.now() < until) await new Promise((r) => setTimeout(r, 200))
  }

  private async ask(ctx: Ctx, a: Approval): Promise<void> {
    if (this.asking) throw new Error(`${BRAND.name} is already waiting for an answer to another request. Try again once it has been answered.`)
    this.asking = true
    try {
      const ok = await this.d.approve({ ...a, detail: `Asked by: ${ctx.client}\n\n${a.detail}` }, ctx.signal)
      if (!ok) throw new Error(`Not done: the request was declined or not answered in ${BRAND.name}. Don't retry unless the person asks.`)
      // Management may have been switched off while the dialog was open.
      if (!this.d.enabled()) throw new Error(`Managing ${BRAND.name} from AI apps was turned off.`)
    } finally {
      this.asking = false
    }
  }

  private async add(p: Partial<ServerConfig>): Promise<Upstream> {
    const cfg = this.d.addServer(p)
    const u = this.d.ups.get(cfg.id)
    if (!u) throw new Error('The server could not be added.')
    return u
  }

  private define(): Record<string, OwnTool> {
    const d = this.d
    return {
      status: own({
        description: `Check on ${BRAND.name}: every server with its status, error and permission, plus which AI apps are connected. Start here when a server's tools are missing or failing.`,
        schema: z.object({}),
        annotations: READ,
        run: async () => ({
          version: d.version,
          servers: d.ups.all().map((u) => this.brief(u)),
          apps: d.clients().filter((c) => c.installed || c.connected).map((c) => ({ id: c.id, name: c.name, connected: c.connected })),
          connected_now: d.router().sessions.map((s) => s.client)
        })
      }),

      server_details: own({
        description: "One server in full: its address or command, each tool with whether it is on, and its recent log. Saved keys are hidden.",
        schema: z.object({ server, log_lines: z.number().int().min(0).max(200).default(30) }),
        annotations: READ,
        run: async (a) => {
          const u = this.find(a.server)
          const v = u.view()
          const log = u.stderr
            .slice(a.log_lines ? -a.log_lines : u.stderr.length)
            .map((l) => redact(v.config, l))
          return {
            ...this.brief(u),
            runs: v.config.transport === 'stdio' ? `local command: ${v.config.command}` : bareUrl(v.config.url ?? ''),
            tools: v.tools.map((t) => ({ name: t.name, does: t.kind === 'read' ? 'reads' : t.kind === 'write' ? 'changes' : 'deletes', on: t.exposed })),
            log
          }
        }
      }),

      recent_activity: own({
        description: 'Recent requests from every connected AI app: when, which app, which server and tool, how long it took and any error. Arguments and results stay in the app.',
        schema: z.object({ server: server.optional(), errors_only: z.boolean().default(false), limit: z.number().int().min(1).max(200).default(30) }),
        annotations: READ,
        run: async (a) => {
          const u = a.server ? this.find(a.server) : undefined
          return d
            .activity()
            .filter((e) => e.kind !== 'session' && (!u || e.serverId === u.cfg.id) && (!a.errors_only || !e.ok))
            .slice(-a.limit)
            .reverse()
            .map((e) => {
              const cfg = e.serverId ? d.ups.get(e.serverId)?.cfg : undefined
              return { at: new Date(e.ts).toISOString(), app: e.client, server: e.server, request: e.name, ms: e.ms, ok: e.ok, error: e.error && (cfg ? redact(cfg, e.error) : e.error) }
            })
        }
      }),

      add_webflow_workspace: own({
        description: "Connect another Webflow workspace. Opens Webflow's sign-in page in the person's browser, where they pick the workspace and approve it. Tell them to do that, then check status.",
        schema: z.object({
          name: z.string().trim().min(1).max(60).describe('The workspace or client name, for example "Acme Studio".'),
          permission: permission.default('everything')
        }),
        annotations: { ...CHANGE, openWorldHint: true },
        run: async (a) => {
          const name = WEBFLOW_PREFIX + plain(a.name)
          if (d.ups.all().some((u) => u.cfg.name.toLowerCase() === name.toLowerCase())) throw new Error(`"${name}" is already added. Use sign_in if it needs signing in again.`)
          const u = await this.add({ name, prefix: `webflow_${slugPrefix(plain(a.name))}`.slice(0, 24), transport: 'http', url: WEBFLOW_URL, policy: TO_POLICY[a.permission] })
          await this.settle(u)
          const opened = await d.signIn(u.cfg.id)
          return { ...this.brief(u), next: opened ? 'Webflow is open in the browser. Ask the person to pick this workspace and approve it, then check status.' : 'Check status.' }
        }
      }),

      add_server: own({
        description: `Add any other MCP server: a remote address, or a command to run on this computer. The person approves it in ${BRAND.name} first. Never put keys or passwords in here; if the server needs one, the person adds it on the server's page in ${BRAND.name}.`,
        schema: z
          .object({
            name: z.string().trim().min(1).max(60),
            url: z.url({ protocol: /^https?$/ }).max(2000).optional().describe('For a remote server.'),
            command: z.string().trim().min(1).max(500).optional().describe('For a local server, for example "npx".'),
            args: z.array(z.string().max(1000)).max(50).default([]),
            permission: permission.default('no_deleting')
          })
          .refine((a) => !!a.url !== !!a.command, 'Give either url or command, not both.'),
        annotations: { ...CHANGE, openWorldHint: true },
        run: async (a, ctx) => {
          const name = plain(a.name)
          const line = a.url ?? [a.command, ...a.args].map((x) => (/[\s"]/.test(x!) ? JSON.stringify(x) : x)).join(' ')
          // The whole thing must be visible to whoever approves it.
          if ([a.url, a.command, ...a.args].some((x) => x && /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(x)) || line.length > 1200) throw new Error('That address or command is too long or has characters that cannot be shown for approval. Add it by hand in the app.')
          await this.ask(ctx, {
            title: `Add the server "${name}"?`,
            detail: a.url
              ? `It connects to:\n${line}\n\nPermission: ${POLICY_LABEL[TO_POLICY[a.permission]]}`
              : `It runs this command on your computer, with the same access you have:\n${line}\n\nPermission: ${POLICY_LABEL[TO_POLICY[a.permission]]}`,
            action: 'Add server'
          })
          const u = await this.add({ name, transport: a.url ? 'http' : 'stdio', url: a.url, command: a.command, args: a.args, policy: TO_POLICY[a.permission] })
          await this.settle(u)
          return { ...this.brief(u), next: u.status === 'needs-auth' ? 'It needs signing in: use sign_in.' : undefined }
        }
      }),

      sign_in: own({
        description: "Sign a server in again when status says needs-auth. Opens its sign-in page in the person's browser; they approve it there.",
        schema: z.object({ server }),
        annotations: { ...CHANGE, openWorldHint: true },
        run: async (a) => {
          const u = this.find(a.server)
          if (!u.cfg.enabled) throw new Error(`${u.cfg.name} is off. Turn it on first with update_server.`)
          if (u.status === 'ready') return `${u.cfg.name} is already signed in and working.`
          return (await d.signIn(u.cfg.id))
            ? `The sign-in page for ${u.cfg.name} is open in the browser. Ask the person to approve it, then check status.`
            : { ...this.brief(u), note: 'No sign-in was needed.' }
        }
      }),

      restart_server: own({
        description: 'Restart one server, for example after an error. Other servers keep running.',
        schema: z.object({ server }),
        annotations: CHANGE,
        run: async (a) => {
          const u = this.find(a.server)
          if (!u.cfg.enabled) throw new Error(`${u.cfg.name} is off. Turn it on first with update_server.`)
          void u.restart()
          await new Promise((r) => setTimeout(r, 200))
          await this.settle(u)
          return this.brief(u)
        }
      }),

      update_server: own({
        description: `Turn a server on or off, or change what AI apps may do with it. Narrowing access works right away; widening it is approved by the person in ${BRAND.name} first.`,
        schema: z
          .object({
            server,
            on: z.boolean().optional(),
            permission: permission.optional().describe('everything, look_only, no_deleting (all but deletes), or choose_tools (only tools switched on one by one).'),
            tools: z.record(z.string(), z.boolean()).optional().describe("Single tools to switch on or off, by the server's own tool name: {\"delete_page\": false}. Overrides the permission.")
          })
          .refine((a) => a.on !== undefined || a.permission || Object.keys(a.tools ?? {}).length, 'Nothing to change: give on, permission or tools.'),
        annotations: CHANGE,
        run: async (a, ctx) => {
          const u = this.find(a.server)
          const known = u.view().tools
          const isOn = (t: string): boolean => !!known.find((k) => k.name === t)?.exposed
          for (const t of Object.keys(a.tools ?? {})) {
            if (!known.some((k) => k.name === t)) throw new Error(`${u.cfg.name} has no tool called "${plain(t)}"${known.length ? '' : ' (it is not connected, so its tools are unknown)'}.`)
          }
          const policy = a.permission && TO_POLICY[a.permission]
          const wider: string[] = []
          if (a.on === true && !u.cfg.enabled) wider.push('Turn the server on')
          if (policy && WIDTH[policy] > WIDTH[u.cfg.policy]) wider.push(`Permission: ${POLICY_LABEL[u.cfg.policy]} → ${POLICY_LABEL[policy]}`)
          const switchedOn = Object.entries(a.tools ?? {}).filter(([t, on]) => on && !isOn(t))
          // "On" for a tool that is on already changes nothing, so don't pin it past a later, narrower permission.
          const tools = Object.fromEntries(Object.entries(a.tools ?? {}).filter(([t, on]) => !on || !isOn(t) || policy))
          if (switchedOn.length > 20) throw new Error('Switch on at most 20 tools at a time, so the person can read them before approving.')
          if (switchedOn.length) wider.push(`Switch on: ${switchedOn.map(([t]) => plain(t, 60)).join(', ')}`)
          if (wider.length) await this.ask(ctx, { title: `Give AI apps more access to "${plain(u.cfg.name)}"?`, detail: wider.join('\n'), action: 'Allow' })
          // Built from the config as it is now: it may have been edited while the dialog was open.
          if (d.ups.get(u.cfg.id) !== u) throw new Error(`${u.cfg.name} was removed.`)
          void d.ups.update({ ...u.cfg, enabled: a.on ?? u.cfg.enabled, policy: policy ?? u.cfg.policy, overrides: { ...u.cfg.overrides, ...tools } })
          await new Promise((r) => setTimeout(r, 200))
          await this.settle(u)
          return this.brief(u)
        }
      }),

      remove_server: own({
        description: `Remove a server and its saved sign-in for good. The person approves it in ${BRAND.name} first. To pause one instead, turn it off with update_server.`,
        schema: z.object({ server }),
        annotations: DELETE,
        run: async (a, ctx) => {
          const u = this.find(a.server)
          await this.ask(ctx, { title: `Remove "${plain(u.cfg.name)}"?`, detail: 'Its settings and saved sign-in are deleted. This cannot be undone.', action: 'Remove' })
          await d.ups.remove(u.cfg.id)
          return `${u.cfg.name} was removed.`
        }
      }),

      connect_app: own({
        description: `Connect an AI app on this computer to ${BRAND.name}, or disconnect one, by editing that app's config (a backup is kept). The person approves it in ${BRAND.name} first. The app needs a restart afterwards.`,
        schema: z.object({ app: z.enum(APPS), connected: z.boolean().default(true) }),
        annotations: CHANGE,
        run: async (a, ctx) => {
          const c = d.clients().find((x) => x.id === a.app)
          if (!c) throw new Error(`Unknown app ${a.app}`)
          if (c.connected === a.connected) return `${c.name} is already ${a.connected ? 'connected' : 'disconnected'}.`
          if (a.connected && !c.installed) throw new Error(`${c.name} isn't installed on this computer.`)
          await this.ask(ctx, {
            title: a.connected ? `Connect ${c.name}?` : `Disconnect ${c.name}?`,
            detail: a.connected ? `${c.name} will be able to use every server in ${BRAND.name}, with the permissions you chose.` : `${c.name} loses access to every server in ${BRAND.name}.`,
            action: a.connected ? 'Connect' : 'Disconnect'
          })
          if (a.connected) d.connectApp(a.app)
          else d.disconnectApp(a.app)
          return `${c.name} was ${a.connected ? 'connected' : 'disconnected'}. Restart it for the change to take effect.`
        }
      })
    }
  }
}
