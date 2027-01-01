import { readClient, takeCode, pkceOk, createGrant, refreshGrant, sha256, rateLimited } from '@/lib/oauth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const out = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache' },
})
const err = (error: string, error_description: string, status = 400) => out({ error, error_description }, status)
const ip = (req: Request) => (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || null

async function params(req: Request): Promise<URLSearchParams> {
  const type = req.headers.get('content-type') || ''
  if (type.includes('application/json')) {
    const j = await req.json().catch(() => ({})) as Record<string, unknown>
    return new URLSearchParams(Object.entries(j).filter(([, v]) => typeof v === 'string') as [string, string][])
  }
  return new URLSearchParams(await req.text())
}

export async function POST(req: Request) {
  if (await rateLimited(`token:${ip(req) || 'unknown'}`, 120, 600_000)) return err('slow_down', 'Too many requests.', 429)
  const p = await params(req)
  const clientId = p.get('client_id') || ''
  const client = readClient(clientId)
  if (!client) return err('invalid_client', 'Unknown client.', 401)
  const clientHash = sha256(clientId)

  switch (p.get('grant_type')) {
    case 'authorization_code': {
      const code = p.get('code') || '', verifier = p.get('code_verifier') || '', redirect = p.get('redirect_uri') || ''
      if (!code || !verifier) return err('invalid_request', 'code and code_verifier are required.')
      const c = await takeCode(code)
      if (!c || c.clientHash !== clientHash || c.redirectUri !== redirect || !pkceOk(verifier, c.challenge)) {
        return err('invalid_grant', 'The authorization code is invalid, expired or already used.')
      }
      return out(await createGrant(c, ip(req)))
    }
    case 'refresh_token': {
      const t = await refreshGrant(p.get('refresh_token') || '', clientHash, ip(req))
      return t ? out(t) : err('invalid_grant', 'The refresh token is invalid, expired or revoked.')
    }
    default:
      return err('unsupported_grant_type', 'Use authorization_code or refresh_token.')
  }
}
