import { ZaimApiClient, handleMcpRequest, makeErrorResponse } from '@/lib/mcp/index.mjs'
import { findByApiKey, audit } from '@/lib/store'
import { apiKey } from '@/lib/auth'
import { accountForAccessToken, resourceMetadataUrl, origin, DEFAULT_SCOPES } from '@/lib/oauth'
import crypto from 'node:crypto'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

// ─────────────────────────────────────────────────────────────────────────────
//  Remote MCP endpoint (Streamable HTTP, JSON responses).
//
//  Auth is a Bearer header only, never a URL parameter (URLs end up in logs).
//  Accepted: an OAuth access token from the Claude connector sign-in
//  (zat_…, see lib/oauth.ts), or a Zaim agent key. Anything else gets a 401
//  pointing at the OAuth metadata, which is how Claude starts the sign-in.
//  Claude calls this server-to-server, so there is no browser CORS to allow.
// ─────────────────────────────────────────────────────────────────────────────

const MAX_BODY = 256 * 1024

const base = (extra: Record<string, string> = {}) => ({
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra,
})
const jsonRes = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: base({ 'content-type': 'application/json', ...extra }) })

function unauthorized(reason: 'missing' | 'invalid') {
  const challenge = `Bearer resource_metadata="${resourceMetadataUrl()}", scope="${DEFAULT_SCOPES.join(' ')}"` +
    (reason === 'invalid' ? ', error="invalid_token", error_description="The access token is invalid or expired"' : '')
  return jsonRes(makeErrorResponse(null, -32001, 'Unauthorized: sign in to Zaim to use this connector.'), 401, { 'www-authenticate': challenge })
}

async function scopesFor(token: string): Promise<string[] | null | false> {
  // A token issued by the mail server itself: the mail routes hand it to IMAP,
  // which decides whether it is valid (lib/resolve.ts). Unrestricted, as before.
  if (token.startsWith('stalwart ')) {
    const [, email, t] = token.split(' ')
    return email && t ? null : false
  }
  if (token.startsWith('zat_')) {
    const g = await accountForAccessToken(token).catch(() => null)
    return g ? g.scopes : false
  }
  const owner = await findByApiKey(token).catch(() => null)
  if (owner) return owner.scopes
  const serverKey = apiKey()
  if (serverKey && token.length === serverKey.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(serverKey))) {
    return process.env.ZAIM_SCOPES ? process.env.ZAIM_SCOPES.split(',').map((s) => s.trim()).filter(Boolean) : null
  }
  return false
}

export async function GET(req: Request) {
  if (new URL(req.url).searchParams.get('health') === '1') return jsonRes({ status: 'ok', service: 'zaim-mcp' })
  // No server-initiated stream: every answer comes back on its POST.
  return new Response(null, { status: 405, headers: base({ allow: 'POST' }) })
}
export const DELETE = () => new Response(null, { status: 405, headers: base({ allow: 'POST' }) })

export async function POST(req: Request) {
  const auth = req.headers.get('authorization') || ''
  const token = /^Bearer /i.test(auth) ? auth.slice(7).trim() : ''
  if (!token) return unauthorized('missing')
  if (token.length > 512) return unauthorized('invalid')

  const scopes = await scopesFor(token)
  if (scopes === false) return unauthorized('invalid')

  const len = Number(req.headers.get('content-length') || 0)
  if (len > MAX_BODY) return jsonRes(makeErrorResponse(null, -32600, 'Request too large.'), 413)
  const text = await req.text()
  if (text.length > MAX_BODY) return jsonRes(makeErrorResponse(null, -32600, 'Request too large.'), 413)

  let body: any
  try { body = JSON.parse(text) } catch {
    return jsonRes(makeErrorResponse(null, -32700, 'Parse error: Malformed JSON.'), 400)
  }
  if (Array.isArray(body)) return jsonRes(makeErrorResponse(null, -32600, 'Batch requests are not supported.'), 400)
  if (!body || typeof body !== 'object' || !body.method) {
    return jsonRes(makeErrorResponse(body?.id ?? null, -32600, 'Invalid Request: Missing `method`.'), 400)
  }

  // Tools call Zaim's own mail API with the same token. The base URL comes
  // from configuration, never from the Host header, so the token can't be
  // sent anywhere else.
  const client = new ZaimApiClient({ baseUrl: process.env.ZAIM_INTERNAL_URL || origin() })

  if (body.method === 'tools/call' && token.startsWith('zat_')) {
    void audit('mcp-tool', null, String(body.params?.name || '').slice(0, 40), (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || null)
  }

  try {
    const response = await handleMcpRequest(body, { client, authToken: token, scopes })
    if (response == null) return new Response(null, { status: 202, headers: base() })
    return jsonRes(response)
  } catch (err: any) {
    console.error('[mcp] request failed:', err?.message)
    return jsonRes(makeErrorResponse(body.id ?? null, -32603, 'Internal server error.'), 500)
  }
}
