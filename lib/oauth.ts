import crypto from 'node:crypto'
import { db, audit } from './store'
import { encryptSecret, decryptSecret, type MailAccount } from './config'
import { toAccount, type MailboxCred } from './mailbox-session'
import { probeImap } from './mail'
import { discover } from './discover'

// ─────────────────────────────────────────────────────────────────────────────
//  OAuth 2.1 for the remote MCP connector (Claude custom connectors, Claude Code).
//
//  Follows the MCP authorization spec and Anthropic's connector guide:
//    · PKCE S256 is mandatory; "plain" and missing challenges are refused.
//    · Only known redirect URIs: Claude's hosted callback and Claude Code's
//      loopback callback. Nothing else can ever receive a code.
//    · Dynamic Client Registration is stateless: the client_id is a signed
//      record of the client's redirect URIs, so nothing is stored per client.
//    · Access tokens live 1 hour, refresh tokens 30 days, a grant at most 90
//      days. Refresh tokens rotate on every use; presenting an old one again
//      (a stolen copy) revokes the whole grant.
//    · Tokens are random and stored only as SHA-256 hashes. The mailbox
//      password is stored AES-256-GCM encrypted (ZAIM_ENC_KEY) and never leaves
//      the server: Claude only ever holds Zaim tokens.
//    · Scopes are chosen by the person on the consent screen; sending and
//      deleting mail are off unless they tick them.
// ─────────────────────────────────────────────────────────────────────────────

export const ACCESS_TTL = 3600 * 1000
export const REFRESH_TTL = 30 * 864e5
export const GRANT_MAX_AGE = 90 * 864e5
export const CODE_TTL = 60 * 1000
export const REQUEST_TTL = 10 * 60 * 1000

// Scopes the connector can ask for. `mail.read` (read + search) is always granted.
export const OAUTH_SCOPES = ['mail.read', 'mail.draft', 'mail.send', 'mail.delete'] as const
export type OAuthScope = (typeof OAUTH_SCOPES)[number]
export const SCOPE_LABELS: Record<OAuthScope, string> = {
  'mail.read': 'Read and search your email and folders',
  'mail.draft': 'Save drafts in your Drafts folder (nothing is sent)',
  'mail.send': 'Send email from your address',
  'mail.delete': 'Delete email (move to Trash)',
}
export const DEFAULT_SCOPES: OAuthScope[] = ['mail.read', 'mail.draft']

export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex')
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url')

function secret(label: string): Buffer {
  const k = process.env.ZAIM_SESSION_SECRET || process.env.ZAIM_ENC_KEY
  if (!k) throw new Error('ZAIM_SESSION_SECRET is required for OAuth')
  return crypto.createHash('sha256').update(`zaim-oauth:${label}:${k}`).digest()
}

// ── Public URLs ──────────────────────────────────────────────────────────────
// Always from configuration, never from the Host header, so a forged Host can't
// change what the metadata advertises.
export function origin(): string {
  return (process.env.ZAIM_PUBLIC_URL || 'https://zaim.zeroaitech.tech').replace(/\/$/, '')
}
export const mcpResource = () => `${origin()}/api/mcp`
export const resourceMetadataUrl = () => `${origin()}/.well-known/oauth-protected-resource/api/mcp`

// ── Redirect URIs ────────────────────────────────────────────────────────────
const HOSTED_CALLBACKS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback']
export function redirectAllowed(uri: string): boolean {
  if (HOSTED_CALLBACKS.includes(uri)) return true
  // Claude Code listens on a random local port.
  let u: URL
  try { u = new URL(uri) } catch { return false }
  if (u.protocol !== 'http:' || (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1')) return false
  if (u.pathname !== '/callback' || u.search || u.hash || u.username || u.password) return false
  return /^\d{2,5}$/.test(u.port)
}
export const redirectHost = (uri: string) => { try { return new URL(uri).host } catch { return '' } }

// ── Signed values (client ids, consent requests) ────────────────────────────
export function sign(obj: unknown, label: string): string {
  const body = Buffer.from(JSON.stringify(obj)).toString('base64url')
  const mac = crypto.createHmac('sha256', secret(label)).update(body).digest('base64url')
  return `${body}.${mac}`
}
export function verify<T>(token: string | null | undefined, label: string): T | null {
  if (!token || token.length > 4096) return null
  const [body, mac] = token.split('.')
  if (!body || !mac) return null
  const want = crypto.createHmac('sha256', secret(label)).update(body).digest()
  const got = Buffer.from(mac, 'base64url')
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null
  try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T } catch { return null }
}

export interface Client { r: string[]; n: string; t: number }
export function registerClient(redirectUris: string[], name: string): string {
  return 'zc_' + sign({ r: redirectUris, n: name.slice(0, 80), t: Date.now() } satisfies Client, 'client')
}
export function readClient(clientId: string | null | undefined): Client | null {
  if (!clientId?.startsWith('zc_')) return null
  const c = verify<Client>(clientId.slice(3), 'client')
  return c && Array.isArray(c.r) && c.r.every(redirectAllowed) ? c : null
}

// ── PKCE ─────────────────────────────────────────────────────────────────────
export function pkceOk(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false
  const got = Buffer.from(crypto.createHash('sha256').update(verifier).digest('base64url'))
  const want = Buffer.from(challenge)
  return got.length === want.length && crypto.timingSafeEqual(got, want)
}

// ── Rate limiting (protects the mail server from password guessing) ─────────
// Our mail server bans an IP after repeated bad passwords, and every Zaim
// sign-in comes from the same few Vercel IPs, so guessing must stop here.
export async function rateLimited(key: string, max: number, windowMs: number): Promise<boolean> {
  // One statement creates, resets or increments the counter and returns the new
  // count, so parallel attempts cannot all see "below the limit".
  const now = Date.now(), reset = now + windowMs
  const row = await (await db()).get<{ n: number }>(
    `INSERT INTO oauth_attempts (k,n,reset_at) VALUES ($1,1,$2)
     ON CONFLICT(k) DO UPDATE SET
       n = CASE WHEN oauth_attempts.reset_at < $3 THEN 1 ELSE oauth_attempts.n + 1 END,
       reset_at = CASE WHEN oauth_attempts.reset_at < $4 THEN $5 ELSE oauth_attempts.reset_at END
     RETURNING n`, [sha256(key), reset, now, now, reset])
  return !row || Number(row.n) > max
}
export async function clearAttempts(key: string) {
  await (await db()).run('DELETE FROM oauth_attempts WHERE k = $1', [sha256(key)])
}

// ── Mailbox sign-in ──────────────────────────────────────────────────────────
export async function verifyMailbox(email: string, password: string):
  Promise<{ ok: true; cred: Omit<MailboxCred, 'exp'> } | { ok: false; authFailed: boolean }> {
  // Only mail servers the address's own DNS points to. The last-resort guess
  // (our hosted server for any address) is skipped, so a made-up address can't
  // make Zaim try passwords against our mail server.
  const candidates = (await discover(email)).filter((c) => !c.fallback)
  const deadline = Date.now() + 20_000
  for (const c of candidates.slice(0, 3)) {
    if (Date.now() > deadline) break
    const cred = {
      email, pass: password,
      imapHost: c.imapHost, imapPort: c.imapPort, imapSecure: c.imapSecure,
      smtpHost: c.smtpHost, smtpPort: c.smtpPort, smtpSecure: c.smtpSecure,
      name: email.split('@')[0], label: c.label,
    }
    const probe = await probeImap(toAccount({ ...cred, exp: 0 }))
    if (probe.ok) return { ok: true, cred }
    if (probe.authFailed) return { ok: false, authFailed: true } // never retry a wrong password elsewhere
  }
  return { ok: false, authFailed: false }
}

// encryptSecret() stores plain text when ZAIM_ENC_KEY is unset; a mailbox
// password must never be stored that way, so the connector refuses instead.
function sealed(plain: string): string {
  if (!process.env.ZAIM_ENC_KEY) throw new Error('ZAIM_ENC_KEY is required for the connector')
  return encryptSecret(plain)
}

// ── Authorization codes ──────────────────────────────────────────────────────
interface CodeData {
  clientHash: string; redirectUri: string; challenge: string; scopes: string[]
  clientName: string; cred: Omit<MailboxCred, 'exp'>
}
export async function issueCode(data: CodeData): Promise<string> {
  const code = 'zac_' + rand()
  const d = await db()
  await d.run('DELETE FROM oauth_codes WHERE exp < $1', [Date.now()])
  await d.run('INSERT INTO oauth_codes (code_hash,data,exp) VALUES ($1,$2,$3)',
    [sha256(code), sealed(JSON.stringify(data)), Date.now() + CODE_TTL])
  return code
}
// Single use: the row is deleted as it is read.
export async function takeCode(code: string): Promise<CodeData | null> {
  const row = await (await db()).get<{ data: string; exp: number }>(
    'DELETE FROM oauth_codes WHERE code_hash = $1 RETURNING data, exp', [sha256(code)])
  if (!row || row.exp < Date.now()) return null
  try { return JSON.parse(decryptSecret(row.data)) as CodeData } catch { return null }
}

// ── Grants and tokens ────────────────────────────────────────────────────────
export interface TokenSet { access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string }
function newTokens(scopes: string[]) {
  const access = 'zat_' + rand(), refresh = 'zrt_' + rand(), now = Date.now()
  return {
    access, refresh, accessExp: now + ACCESS_TTL, refreshExp: now + REFRESH_TTL,
    out: { access_token: access, token_type: 'Bearer' as const, expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope: scopes.join(' ') },
  }
}

export async function createGrant(c: CodeData, ip: string | null): Promise<TokenSet> {
  const t = newTokens(c.scopes), gid = crypto.randomUUID(), now = Date.now()
  await (await db()).run('DELETE FROM oauth_used_refresh WHERE used_at < $1', [now - GRANT_MAX_AGE - 864e5])
  await (await db()).run(
    `INSERT INTO oauth_grants (id,email,cred,scopes,client_hash,client_name,redirect_host,access_hash,access_exp,refresh_hash,refresh_exp,created_at,last_used)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [gid, c.cred.email, sealed(JSON.stringify(c.cred)), c.scopes.join(' '), c.clientHash, c.clientName,
     redirectHost(c.redirectUri), sha256(t.access), t.accessExp, sha256(t.refresh), t.refreshExp, now, now])
  void audit('oauth-grant', c.cred.email, `${c.clientName} → ${redirectHost(c.redirectUri)}; scopes ${c.scopes.join(' ')}`, ip)
  return t.out
}

type GrantRow = { id: string; email: string; cred: string; scopes: string; client_hash: string; created_at: number; refresh_exp: number; revoked_at: number | null; prev_refresh_hash: string | null }

async function revokeGrant(id: string, email: string, why: string, ip: string | null) {
  await (await db()).run('UPDATE oauth_grants SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL', [Date.now(), id])
  void audit('oauth-refresh-replay', email, `grant ${id} revoked: ${why}`, ip)
}

export async function refreshGrant(refresh: string, clientHash: string, ip: string | null):
  Promise<TokenSet | null> {
  const d = await db(), h = sha256(refresh), now = Date.now()
  const g = await d.get<GrantRow>('SELECT * FROM oauth_grants WHERE refresh_hash = $1', [h])
  if (!g) {
    // A spent refresh token came back (any earlier one, not just the last): someone kept a copy.
    // Grants made before the spent-token table existed only remember their last token.
    const used = await d.get<{ grant_id: string }>('SELECT grant_id FROM oauth_used_refresh WHERE hash = $1', [h])
      ?? await d.get<{ grant_id: string }>('SELECT id AS grant_id FROM oauth_grants WHERE prev_refresh_hash = $1', [h])
    if (used) {
      const owner = await d.get<{ email: string }>('SELECT email FROM oauth_grants WHERE id = $1', [used.grant_id])
      await revokeGrant(used.grant_id, owner?.email || '', 'spent refresh token reused', ip)
    }
    return null
  }
  if (g.revoked_at || g.client_hash !== clientHash || g.refresh_exp < now || g.created_at + GRANT_MAX_AGE < now) return null
  // Record the token as spent BEFORE rotating, together with the grant's older
  // remembered token (grants made before this table only kept that one). If
  // this write fails the request fails (HTTP 500) and the token stays current,
  // so the client's retry works and no history is ever lost. Idempotent.
  const remember = 'INSERT INTO oauth_used_refresh (hash,grant_id,used_at) VALUES ($1,$2,$3) ON CONFLICT(hash) DO NOTHING'
  if (g.prev_refresh_hash) await d.run(remember, [g.prev_refresh_hash, g.id, now])
  await d.run(remember, [h, g.id, now])
  const scopes = g.scopes.split(' ').filter(Boolean)
  const t = newTokens(scopes)
  // Rotate with compare-and-swap on the current token: only one request can
  // move the grant off this token. A database error throws (HTTP 500) and
  // leaves the token current, so the client's retry still works.
  const moved = await d.get<{ id: string }>(
    `UPDATE oauth_grants SET access_hash=$1, access_exp=$2, refresh_hash=$3, refresh_exp=$4, prev_refresh_hash=$5, last_used=$6
     WHERE id=$7 AND refresh_hash=$8 AND revoked_at IS NULL RETURNING id`,
    [sha256(t.access), t.accessExp, sha256(t.refresh), t.refreshExp, h, now, g.id, h])
  if (!moved) {
    // Another request spent this token a moment ago: treat it as a replay.
    await revokeGrant(g.id, g.email, 'refresh token used twice at once', ip)
    return null
  }
  return t.out
}

export async function revokeToken(token: string): Promise<void> {
  const d = await db(), h = sha256(token)
  const g = await d.get<{ id: string; email: string }>('SELECT id, email FROM oauth_grants WHERE (access_hash = $1 OR refresh_hash = $2) AND revoked_at IS NULL', [h, h])
  if (!g) return
  await d.run('UPDATE oauth_grants SET revoked_at = $1 WHERE id = $2', [Date.now(), g.id])
  void audit('oauth-revoke', g.email, `grant ${g.id}`, null)
}

// Used by lib/resolve.ts for `Authorization: Bearer zat_…`.
export async function accountForAccessToken(token: string): Promise<{ account: MailAccount; scopes: string[]; email: string } | null> {
  if (!token.startsWith('zat_') || token.length > 200) return null
  const d = await db(), now = Date.now()
  const g = await d.get<GrantRow & { access_exp: number; last_used: number }>(
    'SELECT * FROM oauth_grants WHERE access_hash = $1', [sha256(token)])
  if (!g || g.revoked_at || g.access_exp < now || g.created_at + GRANT_MAX_AGE < now) return null
  if (!g.last_used || now - g.last_used > 5 * 60 * 1000) {
    void d.run('UPDATE oauth_grants SET last_used = $1 WHERE id = $2', [now, g.id]).catch(() => {})
  }
  const cred = JSON.parse(decryptSecret(g.cred)) as Omit<MailboxCred, 'exp'>
  return { account: toAccount({ ...cred, exp: 0 }), scopes: g.scopes.split(' ').filter(Boolean), email: g.email }
}

export function normalizeScopes(picked: string[]): OAuthScope[] {
  const set = new Set<OAuthScope>(['mail.read'])
  for (const s of picked) if ((OAUTH_SCOPES as readonly string[]).includes(s)) set.add(s as OAuthScope)
  return OAUTH_SCOPES.filter((s) => set.has(s))
}
