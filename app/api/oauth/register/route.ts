import { registerClient, redirectAllowed, rateLimited } from '@/lib/oauth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// RFC 7591 Dynamic Client Registration. Public clients only (PKCE, no secret),
// and only Claude's own callback URLs. The client_id is a signed record of the
// redirect URIs, so nothing is stored.
const out = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
})
const ip = (req: Request) => (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown'

export async function POST(req: Request) {
  if (await rateLimited(`register:${ip(req)}`, 30, 3600_000)) return out({ error: 'slow_down', error_description: 'Too many registrations.' }, 429)
  let b: { redirect_uris?: unknown; client_name?: unknown; token_endpoint_auth_method?: unknown; grant_types?: unknown; response_types?: unknown }
  try { b = await req.json() } catch { return out({ error: 'invalid_client_metadata', error_description: 'Body must be JSON.' }, 400) }
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u): u is string => typeof u === 'string') : []
  if (!uris.length || uris.length > 5 || uris.length !== (b.redirect_uris as unknown[]).length) {
    return out({ error: 'invalid_redirect_uri', error_description: 'redirect_uris is required.' }, 400)
  }
  const bad = uris.find((u) => !redirectAllowed(u))
  if (bad) return out({ error: 'invalid_redirect_uri', error_description: `Redirect URI not allowed: ${bad.slice(0, 200)}` }, 400)
  const method = b.token_endpoint_auth_method ?? 'none'
  if (method !== 'none') return out({ error: 'invalid_client_metadata', error_description: 'Only public clients (token_endpoint_auth_method "none") are supported.' }, 400)
  const name = typeof b.client_name === 'string' && b.client_name.trim() ? b.client_name.trim() : 'MCP client'
  return out({
    client_id: registerClient(uris, name),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: uris,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }, 201)
}
