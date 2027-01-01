import crypto from 'node:crypto'
import { apiKey, json } from '@/lib/auth'
import { isConfigured } from '@/lib/config'
import { userIdFromReq } from '@/lib/session'
import { resolveAccount, findByApiKey } from '@/lib/store'
import { mailboxFromReq } from '@/lib/mailbox-session'
import { accountForAccessToken } from '@/lib/oauth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// GET → is the current caller authenticated + is a mailbox configured for them.
// Same identity resolution as resolveForRequest() (lib/resolve.ts), except a
// missing mailbox means `configured: false` rather than failing the request —
// this endpoint's whole job is to report that distinction, not enforce it.
export async function GET(req: Request) {
  // A signed-in mailbox is authenticated and configured by definition — its
  // credentials were verified against IMAP and travel in the sealed cookie.
  if (mailboxFromReq(req)) return json({ authed: true, configured: true })

  const uid = userIdFromReq(req)
  if (uid) {
    const account = await resolveAccount(uid)
    return json({ authed: true, configured: !!account })
  }

  const auth = req.headers.get('authorization') || ''
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  const cookieKey = (req.headers.get('cookie') || '').match(/(?:^|;\s*)zaim_key=([^;]+)/)?.[1]
  const provided = bearer || (cookieKey ? decodeURIComponent(cookieKey) : '')
  if (!provided) return json({ authed: false, configured: false })

  // A token issued by the mail server. Nothing to look up — the mail routes
  // hand it straight to IMAP, so status must agree rather than reporting the
  // caller unauthenticated for a credential that demonstrably works.
  if (provided.startsWith('stalwart ')) {
    const [, email, token] = provided.split(' ')
    return json({ authed: !!(email && token), configured: !!(email && token), via: 'mail-server token', email })
  }

  if (provided.startsWith('zat_')) {
    const g = await accountForAccessToken(provided).catch(() => null)
    return g ? json({ authed: true, configured: true, via: 'oauth', email: g.email, scopes: g.scopes }) : json({ authed: false, configured: false })
  }

  const owner = await findByApiKey(provided)
  if (owner) {
    const account = await resolveAccount(owner.userId, owner.accountId || undefined)
    return json({ authed: true, configured: !!account, scopes: owner.scopes || ['*'] })
  }

  const key = apiKey()
  if (key && provided.length === key.length && crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(key))) {
    const envScopes = process.env.ZAIM_SCOPES ? process.env.ZAIM_SCOPES.split(',').map(s => s.trim()).filter(Boolean) : ['*']
    return json({ authed: true, configured: isConfigured(), scopes: envScopes })
  }
  return json({ authed: false, configured: false })
}

// POST { key } → exchange the API key for an httpOnly session cookie (webapp login).
// Accepts either a per-user vault key or the legacy shared env key.
export async function POST(req: Request) {
  let body: { key?: string }
  try { body = await req.json() } catch { return json({ error: 'Invalid body' }, 400) }
  const provided = body.key || ''
  if (!provided) return json({ error: 'Wrong key' }, 401)

  const owner = await findByApiKey(provided)
  const key = apiKey()
  const legacyMatch = !!key && provided.length === key.length && crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(key))
  if (!owner && !legacyMatch) return json({ error: 'Wrong key' }, 401)

  const secure = process.env.NODE_ENV === 'production' && process.env.ZAIM_LOCAL_HTTP !== '1'
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'set-cookie': `zaim_key=${encodeURIComponent(provided)}; HttpOnly; Path=/; SameSite=Strict; Max-Age=2592000${secure ? '; Secure' : ''}`,
    },
  })
}
