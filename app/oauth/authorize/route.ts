import {
  readClient, redirectAllowed, redirectHost, sign, verify, origin, mcpResource,
  OAUTH_SCOPES, SCOPE_LABELS, DEFAULT_SCOPES, normalizeScopes,
  rateLimited, clearAttempts, verifyMailbox, issueCode, sha256, REQUEST_TTL,
} from '@/lib/oauth'
import { audit } from '@/lib/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 30 // signing in opens a real IMAP connection

// ─────────────────────────────────────────────────────────────────────────────
//  /oauth/authorize — the page Claude opens when someone connects Zaim.
//  GET shows the sign-in + permissions form; POST checks the mailbox password
//  against the mail server and sends the browser back to Claude with a
//  one-time code. Errors about the client or redirect are shown here and never
//  redirected, so an unknown site can't receive anything.
// ─────────────────────────────────────────────────────────────────────────────

interface AuthReq { cid: string; ru: string; cc: string; st: string; sc: string[]; exp: number }

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
const ip = (req: Request) => (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown'

const CSP = [
  "default-src 'none'", "style-src 'unsafe-inline'", "img-src 'self' data:", "frame-ancestors 'none'", "base-uri 'none'",
  // A form's redirect after submit must also be allowed by form-action.
  "form-action 'self' https://claude.ai https://claude.com http://localhost:* http://127.0.0.1:*",
].join('; ')

function page(body: string, status = 200): Response {
  return new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="same-origin">
<title>Connect to Zaim</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f4f2;color:#161616;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;padding:20px}
main{width:100%;max-width:420px;background:#fff;border:1px solid #e2e2e2;border-radius:16px;padding:28px}
h1{font-size:24px;line-height:1.2;margin:0 0 6px}p{margin:0 0 14px;color:#444}.app{font-weight:600;color:#161616}
label{display:block;font-size:14px;font-weight:600;margin:14px 0 6px}input[type=email],input[type=password]{width:100%;font:inherit;font-size:16px;padding:11px 12px;border:1px solid #c8c8c8;border-radius:10px}
fieldset{border:1px solid #e2e2e2;border-radius:12px;padding:10px 14px;margin:18px 0 0}legend{font-size:14px;font-weight:600;padding:0 6px}
.s{display:flex;gap:10px;align-items:flex-start;margin:8px 0;font-weight:400;font-size:15px}.s input{margin-top:4px;width:18px;height:18px}
.warn{color:#8a4b00}button{width:100%;margin-top:20px;font:inherit;font-weight:600;font-size:16px;padding:12px;border:0;border-radius:10px;background:#0a3cff;color:#fff;cursor:pointer}
.err{background:#fdecec;color:#9b1c1c;border-radius:10px;padding:10px 12px;margin:0 0 14px;font-size:15px}.small{font-size:13px;color:#666;margin-top:16px}
</style></head><body><main>${body}</main></body></html>`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': CSP,
      'x-frame-options': 'DENY', 'referrer-policy': 'same-origin', 'x-content-type-options': 'nosniff',
    },
  })
}
const fail = (msg: string) => page(`<h1>Can't connect</h1><p>${esc(msg)}</p>`, 400)

function back(ru: string, q: Record<string, string>): Response {
  const u = new URL(ru)
  for (const [k, v] of Object.entries(q)) if (v) u.searchParams.set(k, v)
  return new Response(null, { status: 303, headers: { location: u.toString(), 'cache-control': 'no-store' } })
}

function form(r: AuthReq, clientName: string, opts: { error?: string; email?: string; picked?: string[] } = {}): Response {
  const picked = new Set(opts.picked ?? r.sc)
  const scopes = OAUTH_SCOPES.map((s) => {
    const fixed = s === 'mail.read', risky = s === 'mail.send' || s === 'mail.delete'
    return `<label class="s"><input type="checkbox" name="scope" value="${s}"${picked.has(s) || fixed ? ' checked' : ''}${fixed ? ' disabled' : ''}>
<span class="${risky ? 'warn' : ''}">${esc(SCOPE_LABELS[s])}</span></label>`
  }).join('')
  return page(`<h1>Connect to Zaim</h1>
<p><span class="app">${esc(clientName)}</span> wants to use your mailbox. After you sign in you will be sent back to <span class="app">${esc(redirectHost(r.ru))}</span>.</p>
${opts.error ? `<div class="err" role="alert">${esc(opts.error)}</div>` : ''}
<form method="post" action="/oauth/authorize" autocomplete="on">
<input type="hidden" name="req" value="${esc(sign(r, 'authreq'))}">
<label for="email">Email address</label><input id="email" name="email" type="email" required autocomplete="username" value="${esc(opts.email || '')}">
<label for="password">Mailbox password</label><input id="password" name="password" type="password" required autocomplete="current-password">
<fieldset><legend>What it may do</legend>${scopes}</fieldset>
<button type="submit">Sign in and allow</button>
</form>
<p class="small">Your password is checked with your mail server and stays on Zaim's server. The app only receives a token, which expires after an hour and can be cut off at any time by changing your mailbox password.</p>`, opts.error ? 401 : 200)
}

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams
  const clientId = q.get('client_id') || '', ru = q.get('redirect_uri') || ''
  const client = readClient(clientId)
  if (!client) return fail('This app is not registered with Zaim. Remove the connector and add it again.')
  if (!client.r.includes(ru) || !redirectAllowed(ru)) return fail('This app asked to send you to an address that is not allowed.')

  // From here on the redirect URI is trusted, so errors go back to the app.
  const state = q.get('state') || ''
  if (q.get('response_type') !== 'code') return back(ru, { error: 'unsupported_response_type', state })
  const cc = q.get('code_challenge') || ''
  if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(cc)) {
    return back(ru, { error: 'invalid_request', error_description: 'PKCE with S256 is required.', state })
  }
  const resource = q.get('resource')
  if (resource && resource.replace(/\/$/, '') !== mcpResource()) return back(ru, { error: 'invalid_target', state })

  const asked = (q.get('scope') || '').split(/\s+/).filter(Boolean)
  // Sending and deleting are never pre-ticked, whatever the app asks for.
  const sc = normalizeScopes(asked.length ? asked : DEFAULT_SCOPES).filter((s) => s !== 'mail.send' && s !== 'mail.delete')
  return form({ cid: clientId, ru, cc, st: state, sc, exp: Date.now() + REQUEST_TTL }, client.n)
}

export async function POST(req: Request) {
  // The form can only be submitted from this page. Browsers may send
  // `Origin: null` (Safari does under some referrer policies), so a same-origin
  // Sec-Fetch-Site also counts; any other site is refused.
  const o = req.headers.get('origin'), site = req.headers.get('sec-fetch-site')
  const sameSite = o === origin() || ((!o || o === 'null') && (site === 'same-origin' || site === null))
  if (!sameSite || (site && site !== 'same-origin' && site !== 'none')) return fail('This sign-in form was submitted from somewhere else.')
  const f = new URLSearchParams(await req.text())
  const r = verify<AuthReq>(f.get('req'), 'authreq')
  if (!r || r.exp < Date.now()) return fail('This sign-in page expired. Go back to the app and connect again.')
  const client = readClient(r.cid)
  if (!client || !client.r.includes(r.ru) || !redirectAllowed(r.ru)) return fail('This app is not allowed.')

  const email = (f.get('email') || '').trim().toLowerCase()
  const password = f.get('password') || ''
  const picked = f.getAll('scope')
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254 || !password || password.length > 1024) {
    return form(r, client.n, { error: 'Enter your email address and mailbox password.', email, picked })
  }
  const who = ip(req)
  if (await rateLimited(`ip:${who}`, 10, 15 * 60_000) || await rateLimited(`email:${email}`, 5, 15 * 60_000)) {
    void audit('oauth-signin-throttled', email, client.n, who)
    return form(r, client.n, { error: 'Too many sign-in attempts. Wait 15 minutes and try again.', email, picked })
  }

  const v = await verifyMailbox(email, password)
  if (!v.ok) {
    void audit('oauth-signin-failed', email, v.authFailed ? 'wrong password' : 'no mailbox found', who)
    return form(r, client.n, { error: v.authFailed ? 'Your mail server rejected that email and password.' : "Couldn't sign in to that mailbox.", email, picked })
  }
  await clearAttempts(`email:${email}`)

  const scopes = normalizeScopes(picked)
  const code = await issueCode({ clientHash: sha256(r.cid), redirectUri: r.ru, challenge: r.cc, scopes, clientName: client.n, cred: v.cred })
  void audit('oauth-consent', email, `${client.n} → ${redirectHost(r.ru)}; scopes ${scopes.join(' ')}`, who)
  return back(r.ru, { code, state: r.st, iss: origin() })
}
