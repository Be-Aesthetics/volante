// Reproduces the OAuth refresh race: several tool calls hit an expired access token at
// once, and the authorization server rotates refresh tokens (a reused one gets
// invalid_grant). Passes when every call succeeds and the saved sign-in survives.
// Usage: node scripts/test-refresh-race.cjs [path/to/upstream.ts]
// (`startServer` is exported for end-to-end runs against a dev build.)
const { build } = require('esbuild')
const http = require('node:http')
const { randomBytes } = require('node:crypto')
const { join, resolve } = require('node:path')
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js')
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js')
const { UnauthorizedError } = require('@modelcontextprotocol/sdk/client/auth.js')
const { z } = require('zod')

const PARALLEL = 5
const root = resolve(__dirname, '..')
const source = resolve(process.argv[2] ?? join(root, 'src/main/upstream.ts'))

// ---------------------------------------------------------------------------
// Mock MCP server + authorization server with refresh-token rotation.

function startServer() {
  const access = new Map() // token -> { expired }
  let refresh = null // the only refresh token currently valid
  const stats = { refreshes: 0, invalidGrant: 0, unauthorized: 0, calls: 0 }
  const issue = () => {
    const at = 'at_' + randomBytes(8).toString('hex')
    refresh = 'rt_' + randomBytes(8).toString('hex')
    access.set(at, { expired: false })
    return { access_token: at, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600 }
  }
  const initial = issue()

  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify(body))
  }
  const readBody = (req) =>
    new Promise((ok) => {
      let s = ''
      req.on('data', (d) => (s += d))
      req.on('end', () => ok(s))
    })

  const srv = http.createServer(async (req, res) => {
    const base = `http://127.0.0.1:${srv.address().port}`
    const path = new URL(req.url, base).pathname
    if (path.startsWith('/.well-known/oauth-protected-resource')) {
      return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] })
    }
    if (path.startsWith('/.well-known/oauth-authorization-server') || path.startsWith('/.well-known/openid-configuration')) {
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none']
      })
    }
    if (path === '/token' && req.method === 'POST') {
      const p = new URLSearchParams(await readBody(req))
      await new Promise((r) => setTimeout(r, 60)) // a real token endpoint takes a moment
      if (p.get('grant_type') !== 'refresh_token') return json(res, 400, { error: 'unsupported_grant_type' })
      if (p.get('refresh_token') !== refresh) {
        stats.invalidGrant++
        return json(res, 400, { error: 'invalid_grant', error_description: 'refresh token already used' })
      }
      stats.refreshes++
      return json(res, 200, issue())
    }
    if (path === '/mcp') {
      const at = (req.headers.authorization ?? '').replace(/^Bearer /, '')
      const t = access.get(at)
      if (!t || t.expired) {
        stats.unauthorized++
        return json(res, 401, { error: 'invalid_token' }, {
          'www-authenticate': `Bearer error="invalid_token", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`
        })
      }
      const body = req.method === 'POST' ? JSON.parse((await readBody(req)) || 'null') : undefined
      const mcp = new McpServer({ name: 'race-fixture', version: '1.0.0' })
      mcp.registerTool('echo', { inputSchema: { n: z.number() } }, async ({ n }) => {
        stats.calls++
        return { content: [{ type: 'text', text: `echo ${n}` }] }
      })
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      res.on('close', () => void transport.close())
      await mcp.connect(transport)
      return transport.handleRequest(req, res, body)
    }
    json(res, 404, { error: 'not_found' })
  })

  return new Promise((ok) =>
    srv.listen(0, '127.0.0.1', () =>
      ok({
        url: `http://127.0.0.1:${srv.address().port}/mcp`,
        initial,
        stats,
        expireAll: () => access.forEach((t) => (t.expired = true)),
        revokeRefresh: () => (refresh = null),
        close: () => new Promise((r) => (srv.closeAllConnections(), srv.close(r)))
      })
    )
  )
}

// ---------------------------------------------------------------------------

async function loadUpstream() {
  const outfile = join(root, 'out', 'test', `upstream-${Date.now()}.cjs`)
  await build({
    entryPoints: [source],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'error',
    external: ['@modelcontextprotocol/sdk', 'electron']
  })
  return require(outfile)
}

async function main() {
  const { Upstream } = await loadUpstream()
  const server = await startServer()

  const auth = new Map()
  const store = {
    getAuth: (id) => (auth.has(id) ? JSON.parse(auth.get(id)) : undefined),
    setAuth: (id, v) => (v === undefined ? auth.delete(id) : auth.set(id, JSON.stringify(v)))
  }
  // A server that was signed in earlier: client registration and tokens on file.
  const issuer = new URL(server.url).origin + '/'
  store.setAuth('race', {
    client: { client_id: 'volante-test', redirect_uris: ['http://127.0.0.1:1/oauth/callback'], issuer },
    tokens: { ...server.initial, issuer }
  })
  const mgr = { store, callbackUrl: () => 'http://127.0.0.1:1/oauth/callback', emit() {}, changed() {} }
  const cfg = { id: 'race', name: 'Race', prefix: 'race', transport: 'http', url: server.url, headers: {}, enabled: true, policy: 'all', overrides: {} }
  const up = new Upstream(cfg, mgr)

  let failed = 0
  const check = (name, ok, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
    if (!ok) failed++
  }

  try {
    await up.start()
    check('connects with the saved sign-in', up.status === 'ready', up.status + (up.error ? ` (${up.error})` : ''))
    if (up.status !== 'ready') throw new Error('not connected')

    for (let round = 1; round <= 3; round++) {
      // An hour has passed: every access token the server issued is now expired.
      server.expireAll()
      const before = { ...server.stats }
      const results = await Promise.allSettled(
        Array.from({ length: PARALLEL }, (_, i) => up.client.callTool({ name: 'echo', arguments: { n: i } }))
      )
      const ok = results.filter((r) => r.status === 'fulfilled' && !r.value.isError).length
      const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason?.message ?? String(r.reason))
      const saved = store.getAuth('race')?.tokens
      const refreshes = server.stats.refreshes - before.refreshes
      const reused = server.stats.invalidGrant - before.invalidGrant
      console.log(`round ${round}: ${ok}/${PARALLEL} calls ok, ${refreshes} refresh(es), ${reused} invalid_grant, status ${up.status}`)
      if (errors.length) console.log('  errors: ' + [...new Set(errors)].join(' | '))
      check(`round ${round}: all ${PARALLEL} parallel calls succeed after expiry`, ok === PARALLEL)
      check(`round ${round}: tokens still saved`, !!saved?.access_token && !!saved?.refresh_token)
      check(`round ${round}: one refresh for the whole burst`, refreshes === 1, `${refreshes}`)
      check(`round ${round}: no reused refresh token`, reused === 0, `${reused}`)
    }

    // The refresh token itself is revoked: a real sign-in is needed, and the app should say so
    // (the router calls authLost() when a tool call fails with UnauthorizedError).
    server.revokeRefresh()
    server.expireAll()
    const results = await Promise.allSettled(
      Array.from({ length: PARALLEL }, (_, i) =>
        up.client.callTool({ name: 'echo', arguments: { n: i } }).catch((e) => {
          if (e instanceof UnauthorizedError) void up.authLost?.()
          throw e
        })
      )
    )
    await new Promise((r) => setTimeout(r, 200))
    const failedCalls = results.filter((r) => r.status === 'rejected').length
    console.log(`revoked: ${failedCalls}/${PARALLEL} calls failed, status ${up.status}`)
    check('revoked sign-in: calls fail', failedCalls === PARALLEL)
    check('revoked sign-in: shows "Sign-in required"', up.status === 'needs-auth', up.status)
  } catch (e) {
    check('run', false, e?.message ?? String(e))
  } finally {
    await up.stop().catch(() => {})
    await server.close()
  }
  console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed')
  process.exit(failed ? 1 : 0)
}

if (require.main === module) main()
module.exports = { startServer }
