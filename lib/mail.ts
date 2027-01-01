import { ImapFlow } from 'imapflow'
import nodemailer from 'nodemailer'
import MailComposer from 'nodemailer/lib/mail-composer/index.js'
import { simpleParser } from 'mailparser'
import type { MailAccount } from './config'

// Marks a credential as an OAuth access token rather than a password.
export const OAUTH_PREFIX = 'oauth2:'

// Nodemailer wants the same distinction spelled differently.
export const smtpAuth = (smtp: { user: string; pass: string }) =>
  smtp.pass.startsWith(OAUTH_PREFIX)
    ? { type: 'OAuth2' as const, user: smtp.user, accessToken: smtp.pass.slice(OAUTH_PREFIX.length) }
    : { user: smtp.user, pass: smtp.pass }

// ─────────────────────────────────────────────────────────────────────────────
//  The mail engine — the same proven imapflow + nodemailer + mailparser core the
//  ZeroAI mailer runs. Serverless-friendly: every call opens a connection, does
//  its work, and closes, so it runs fine in Vercel functions.
// ─────────────────────────────────────────────────────────────────────────────

export interface MailSummary {
  uid: number
  subject: string
  from: string
  fromName: string
  to: string
  date: string
  seen: boolean
  flagged: boolean
  snippet?: string
}
export interface MailAttachmentMeta { filename: string; contentType: string; size: number }
export interface MailFull extends MailSummary {
  html: string | null
  text: string | null
  cc: string
  attachments: MailAttachmentMeta[]
}

// imapflow's own defaults (90s connect, 5min socket) far outlast a serverless
// function's execution budget -- a stalled connection would hang until the
// platform kills the function from outside, producing an opaque 502 our own
// code never gets a chance to catch or explain. Fail fast instead -- but not
// TOO fast: 8s greeting turned out to be tighter than this account's real
// mail host needs under normal (non-stalled) conditions, so every call
// started failing outright instead of just the genuinely-stuck ones.
// A mailbox reached with an OAuth token instead of a password. Stalwart's IMAP
// advertises OAUTHBEARER/XOAUTH2, so a token it issued authenticates directly —
// which is what lets agent access work with no credential stored on our side.
export interface OAuthAuth { user: string; accessToken: string }

interface ImapTimeouts { connectionTimeout: number; greetingTimeout: number; socketTimeout: number }
const DEFAULT_TIMEOUTS: ImapTimeouts = process.env.ZAIM_DESKTOP === '1' ? { connectionTimeout: 5_000, greetingTimeout: 5_000, socketTimeout: 10_000 } : { connectionTimeout: 20_000, greetingTimeout: 15_000, socketTimeout: 30_000 }

export async function withImap<T>(account: MailAccount, fn: (c: ImapFlow) => Promise<T>, timeouts: ImapTimeouts = DEFAULT_TIMEOUTS): Promise<T> {
  const { imap } = account
  // `pass` beginning with the OAuth marker means the caller holds a token, not a
  // password; imapflow then negotiates XOAUTH2/OAUTHBEARER instead of PLAIN.
  const oauthToken = imap.pass.startsWith(OAUTH_PREFIX) ? imap.pass.slice(OAUTH_PREFIX.length) : ''
  const client = new ImapFlow({
    host: imap.host, port: imap.port, secure: imap.secure,
    auth: oauthToken
      ? { user: imap.user, accessToken: oauthToken }
      : { user: imap.user, pass: imap.pass },
    logger: false,
    ...timeouts,
  })
  // A timed-out or reset connection emits 'error' on the client, and an ImapFlow
  // client with no 'error' listener re-throws it as an uncaughtException — which
  // lands outside this promise and takes the whole process down rather than
  // failing just this call. Swallow it here; connect()/fn() still reject.
  client.on('error', () => {})
  await client.connect()
  try { return await fn(client) } finally { await client.logout().catch(() => {}) }
}

const addrText = (a: any): string => (a?.text || a?.value?.[0]?.address || '')
const addrName = (a: any): string => (a?.value?.[0]?.name || a?.value?.[0]?.address || a?.text || '')

// The named folders a mailbox exposes. Providers disagree on paths (Namecheap:
// "INBOX.Sent"; Gmail: "[Gmail]/Sent Mail"), so we resolve by IMAP special-use
// flags first, then by name, and only return folders that actually exist.
export interface FolderInfo { key: string; label: string; icon: string; path: string }
export async function listFolders(account: MailAccount): Promise<FolderInfo[]> {
  return withImap(account, async (c) => {
    const boxes = await c.list()
    const find = (special: string, re: RegExp) =>
      boxes.find((b) => b.specialUse === special)?.path ||
      boxes.find((b) => re.test(b.path) || re.test(b.name))?.path || ''
    const all: FolderInfo[] = [
      { key: 'INBOX', label: 'Inbox', icon: '📥', path: 'INBOX' },
      { key: 'starred', label: 'Starred', icon: '⭐', path: 'INBOX' }, // flagged view over inbox
      { key: 'sent', label: 'Sent', icon: '📤', path: find('\\Sent', /(^|[./])sent/i) },
      { key: 'drafts', label: 'Drafts', icon: '📝', path: find('\\Drafts', /(^|[./])draft/i) },
      { key: 'archive', label: 'Archive', icon: '🗄️', path: find('\\Archive', /(^|[./])archive/i) },
      { key: 'junk', label: 'Spam', icon: '⚠️', path: find('\\Junk', /(^|[./])(junk|spam)/i) },
      { key: 'trash', label: 'Trash', icon: '🗑️', path: find('\\Trash', /(^|[./])(trash|deleted)/i) },
    ]
    return all.filter((f) => f.path)
  })
}

export async function listMailbox(account: MailAccount, mailbox = "INBOX", limit = 40, opts?: { flaggedOnly?: boolean, page?: number, onGeneration?: (value: string) => void }): Promise<MailSummary[]> {
  return withImap(account, async (c) => {
    const lock = await c.getMailboxLock(mailbox)
    try {
      if (c.mailbox) opts?.onGeneration?.(String(c.mailbox.uidValidity))
      const total = (c.mailbox && typeof c.mailbox === 'object' ? c.mailbox.exists : 0) || 0
      if (!total) return []
      const out: MailSummary[] = []
      const page = opts?.page || 1
      
      // Starred: search this mailbox for flagged messages, newest `limit`.
      if (opts?.flaggedOnly) {
        const uids = (await c.search({ flagged: true }, { uid: true })) || []
        if (!uids.length) return []
        
        const end = uids.length - (page - 1) * limit
        if (end <= 0) return []
        const start = Math.max(0, end - limit)
        const pick = uids.slice(start, end)
        if (!pick.length) return []
        
        for await (const m of c.fetch(pick, { uid: true, envelope: true, flags: true }, { uid: true })) {
          const env = m.envelope
          out.push({
            uid: m.uid, subject: env?.subject || '(no subject)',
            from: env?.from?.[0]?.address ?? '', fromName: env?.from?.[0]?.name || env?.from?.[0]?.address || '',
            to: env?.to?.[0]?.address || '', date: (env?.date || new Date()).toString(),
            seen: m.flags?.has('\\Seen') ?? false, flagged: true,
          })
        }
        return out.reverse()
      }
      
      const end = total - (page - 1) * limit
      if (end < 1) return []
      const start = Math.max(1, end - limit + 1)
      
      for await (const m of c.fetch(`${start}:${end}`, { uid: true, envelope: true, flags: true })) {
        const env = m.envelope
        out.push({
          uid: m.uid,
          subject: env?.subject || '(no subject)',
          from: env?.from?.[0]?.address ?? '',
          fromName: env?.from?.[0]?.name || env?.from?.[0]?.address || '',
          to: env?.to?.[0]?.address || '',
          date: (env?.date || new Date()).toString(),
          seen: m.flags?.has('\\Seen') ?? false,
          flagged: m.flags?.has('\\Flagged') ?? false,
        })
      }
      return out.reverse() // newest first
    } finally { lock.release() }
  })
}

export async function getMessage(account: MailAccount, uid: number, mailbox = "INBOX", options?: { markSeen?: boolean; onGeneration?: (value: string) => void }): Promise<MailFull | null> {
  return withImap(account, async (c) => {
    const lock = await c.getMailboxLock(mailbox)
    try {
      const msg = await c.fetchOne(String(uid), { uid: true, source: true }, { uid: true })
      if (!msg || !msg.source) return null
      const parsed = await simpleParser(msg.source as Buffer)
      if (c.mailbox) options?.onGeneration?.(String(c.mailbox.uidValidity))
      // Background downloads must not mark unread messages as read.
      if (options?.markSeen !== false) await c.messageFlagsAdd({ uid: String(uid) }, ['\\Seen'], { uid: true }).catch(() => {})
      return {
        uid,
        subject: parsed.subject || '(no subject)',
        from: addrText(parsed.from),
        fromName: addrName(parsed.from),
        to: addrText(parsed.to),
        date: (parsed.date || new Date()).toISOString(),
        seen: options?.markSeen !== false,
        flagged: false,
        html: parsed.html || null,
        text: parsed.text || null,
        cc: addrText(parsed.cc),
        attachments: (parsed.attachments || []).map((a) => ({
          filename: a.filename || 'attachment', contentType: a.contentType || 'application/octet-stream', size: a.size || (a.content?.length ?? 0),
        })),
      }
    } finally { lock.release() }
  })
}

// Fetch one attachment's bytes (by index) for download.
export async function getAttachment(account: MailAccount, uid: number, mailbox = "INBOX", index = 0, onGeneration?: (value: string) => void): Promise<{ filename: string; contentType: string; content: Buffer } | null> {
  return withImap(account, async (c) => {
    const lock = await c.getMailboxLock(mailbox)
    try {
      if (c.mailbox) onGeneration?.(String(c.mailbox.uidValidity))
      const msg = await c.fetchOne(String(uid), { uid: true, source: true }, { uid: true })
      if (!msg || !msg.source) return null
      const parsed = await simpleParser(msg.source as Buffer)
      const a = (parsed.attachments || [])[index]
      if (!a) return null
      return { filename: a.filename || 'attachment', contentType: a.contentType || 'application/octet-stream', content: a.content as Buffer }
    } finally { lock.release() }
  })
}

export interface SendAttachment { filename: string; content: string; encoding?: string; contentType?: string }
export interface SendInput { to: string; subject: string; html?: string; text?: string; cc?: string; bcc?: string; replyTo?: string; attachments?: SendAttachment[]
  // Extra RFC 5322 headers. Bulk sends need List-Unsubscribe here: Gmail and
  // Yahoo have required it of bulk senders since 2024, and mail without it is
  // far more likely to be foldered no matter how clean the authentication is.
  headers?: Record<string, string> }

// Build the full raw MIME once, so the exact same bytes we send can also be
// saved to the Sent folder.
// Request bodies are JSON, so a caller could send {"path": "/etc/..."} or
// {"href": "http://..."} where text is expected, and nodemailer would read that
// file or fetch that URL into the message. Only plain strings get through, and
// file and URL access are switched off in the composer as well (review 2027-01-01).
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
function plainHeaders(h: unknown): Record<string, string> | undefined {
  if (!h || typeof h !== 'object' || Array.isArray(h)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(h as Record<string, unknown>)) if (typeof v === 'string') out[k] = v
  return out
}

export function buildRaw(account: MailAccount, input: SendInput): Promise<Buffer> {
  const { from, replyTo } = account
  const html = str(input.html), text = str(input.text)
  const attachments = Array.isArray(input.attachments) ? input.attachments : []
  if (attachments.some((a) => !a || typeof a.content !== 'string')) {
    return Promise.reject(new Error('Attachment content must be base64 text.'))
  }
  const mc = new MailComposer({
    from: `"${from.name}" <${from.email}>`,
    to: str(input.to), cc: str(input.cc), bcc: str(input.bcc),
    replyTo: str(input.replyTo) || replyTo,
    subject: str(input.subject),
    html, text: text || (html ? undefined : ''),
    headers: plainHeaders(input.headers),
    attachments: attachments.map((a) => ({
      filename: str(a.filename), content: a.content, encoding: str(a.encoding) || 'base64', contentType: str(a.contentType),
    })),
    disableFileAccess: true,
    disableUrlAccess: true,
  })
  return new Promise((resolve, reject) => mc.compile().build((e: Error | null, msg: Buffer) => (e ? reject(e) : resolve(msg))))
}

// nodemailer's own default connectionTimeout is 2 minutes -- same problem as
// imapflow's defaults in withImap() above, same fix: fail fast rather than
// outlasting the serverless function that's waiting on it.
const smtpTimeouts = { connectionTimeout: 20_000, greetingTimeout: 15_000, socketTimeout: 30_000 }

export async function sendMail(account: MailAccount, input: SendInput): Promise<{ messageId: string; raw: Buffer }> {
  const { smtp, from } = account
  const raw = await buildRaw(account, input)
  const t = nodemailer.createTransport({ host: smtp.host, port: smtp.port, secure: smtp.secure, auth: smtpAuth(smtp), ...smtpTimeouts })
  const to = [input.to, input.cc, input.bcc].filter(Boolean).join(',')
  const info = await t.sendMail({ envelope: { from: from.email, to }, raw })
  return { messageId: info.messageId, raw }
}

// Save a copy of an outgoing message into the account's Sent folder.
export async function appendToSent(account: MailAccount, raw: Buffer): Promise<void> {
  return withImap(account, async (c) => {
    const boxes = await c.list()
    const sent = boxes.find((b) => b.specialUse === '\\Sent')?.path
      || boxes.find((b) => /(^|[./])sent/i.test(b.path) || /(^|[./])sent/i.test(b.name))?.path
    if (!sent) return
    await c.append(sent, raw, ['\\Seen'])
  })
}

// Compose a message and save it to the account's Drafts folder — never sent
// via SMTP, purely an IMAP APPEND, so it's safe to prepare outreach drafts
// for review without any risk of them going out unreviewed.
export async function saveDraft(account: MailAccount, input: SendInput): Promise<void> {
  const raw = await buildRaw(account, input)
  return withImap(account, async (c) => {
    const boxes = await c.list()
    const drafts = boxes.find((b) => b.specialUse === '\\Drafts')?.path
      || boxes.find((b) => /(^|[./])draft/i.test(b.path) || /(^|[./])draft/i.test(b.name))?.path
    if (!drafts) throw new Error('No Drafts folder found on this account')
    await c.append(drafts, raw, ['\\Draft'])
  })
}

// Delete a message (used to remove a draft once it's been sent). Permanent —
// sets \Deleted and expunges, no Trash copy.
export async function deleteMessage(account: MailAccount, mailbox: string, uid: number): Promise<void> {
  return withImap(account, async (c) => {
    const lock = await c.getMailboxLock(mailbox)
    try { await c.messageDelete(String(uid), { uid: true }) } finally { lock.release() }
  })
}

// Move a message to another folder (e.g. INBOX → Trash), so a user-facing
// "delete" is recoverable rather than an immediate permanent expunge.
export async function moveMessage(account: MailAccount, mailbox: string, uid: number, destination: string): Promise<void> {
  return withImap(account, async (c) => {
    const lock = await c.getMailboxLock(mailbox)
    try { await c.messageMove(String(uid), destination, { uid: true }) } finally { lock.release() }
  })
}

// Walk imapflow's MIME bodyStructure tree down to its leaf parts.
function flattenParts(node: any, out: any[] = []): any[] {
  if (!node) return out
  if (Array.isArray(node.childNodes) && node.childNodes.length) {
    for (const child of node.childNodes) flattenParts(child, out)
  } else {
    out.push(node)
  }
  return out
}
// A leaf part counts as an attachment if it carries a filename — covers both
// Content-Disposition: attachment and named inline parts (e.g. embedded images
// some clients mark inline). Plain text/html body parts have no filename.
function attachmentFilename(part: any): string | null {
  return part?.dispositionParameters?.filename || part?.parameters?.name || null
}

export interface AttachmentHit { mailbox: string; uid: number; subject: string; from: string; fromName: string; date: string; attachments: MailAttachmentMeta[] }

// Scans every folder for messages carrying attachments, optionally filtered by
// a case-insensitive filename match. Uses bodyStructure only (no attachment
// bytes fetched), and is bounded per-folder + total hits so a large mailbox
// can't hang a serverless request.
export async function searchAttachments(account: MailAccount, query: string, opts?: { perFolder?: number; limit?: number }): Promise<AttachmentHit[]> {
  const perFolder = opts?.perFolder ?? 150
  const limit = opts?.limit ?? 25
  const q = query.trim().toLowerCase()
  return withImap(account, async (c) => {
    const boxes = await c.list()
    const paths = [...new Set(boxes.map((b) => b.path))]
    const hits: AttachmentHit[] = []
    for (const path of paths) {
      if (hits.length >= limit) break
      let lock
      try { lock = await c.getMailboxLock(path) } catch { continue }
      try {
        const total = (c.mailbox && typeof c.mailbox === 'object' ? c.mailbox.exists : 0) || 0
        if (!total) continue
        const start = Math.max(1, total - perFolder + 1)
        for await (const m of c.fetch(`${start}:*`, { uid: true, envelope: true, bodyStructure: true })) {
          if (hits.length >= limit) break
          const atts = flattenParts(m.bodyStructure)
            .map((p) => ({ part: p, filename: attachmentFilename(p) }))
            .filter((p): p is { part: any; filename: string } => !!p.filename)
          if (!atts.length) continue
          const matched = q ? atts.filter((a) => a.filename.toLowerCase().includes(q)) : atts
          if (q && !matched.length) continue
          const env = m.envelope
          hits.push({
            mailbox: path, uid: m.uid,
            subject: env?.subject || '(no subject)',
            from: env?.from?.[0]?.address || '', fromName: env?.from?.[0]?.name || env?.from?.[0]?.address || '',
            date: (env?.date || new Date()).toString(),
            attachments: matched.map((a) => ({ filename: a.filename, contentType: a.part.type ? `${a.part.type}/${a.part.subtype || 'octet-stream'}` : 'application/octet-stream', size: a.part.size || 0 })),
          })
        }
      } finally { if (lock) lock.release() }
    }
    return hits.sort((a, b) => +new Date(b.date) - +new Date(a.date))
  })
}

export async function verify(account: MailAccount): Promise<{ imap: boolean; smtp: boolean; error?: string }> {
  const res = { imap: false, smtp: false as boolean, error: undefined as string | undefined }
  try { await withImap(account, async () => {}); res.imap = true } catch (e) { res.error = 'IMAP: ' + (e as Error).message }
  try {
    const { smtp } = account
    const t = nodemailer.createTransport({ host: smtp.host, port: smtp.port, secure: smtp.secure, auth: smtpAuth(smtp), ...smtpTimeouts })
    await t.verify(); res.smtp = true
  } catch (e) { res.error = (res.error ? res.error + ' | ' : '') + 'SMTP: ' + (e as Error).message }
  return res
}

// Sign-in check: can these credentials actually open this mailbox? Only IMAP is
// tried — SMTP is a separate service that can be down or relayed elsewhere, and
// failing sign-in over it would lock people out of reading their own mail.
export interface ImapProbe { ok: boolean; authFailed: boolean; error?: string }
// Sign-in runs against several candidate hosts in turn, so a wrong guess has to
// give up quickly — the defaults above would stack into a request that outlives
// the serverless function's own budget and 504s.
const SIGNIN_TIMEOUTS: ImapTimeouts = { connectionTimeout: 7_000, greetingTimeout: 6_000, socketTimeout: 10_000 }

export async function probeImap(account: MailAccount): Promise<ImapProbe> {
  try {
    await withImap(account, async () => {}, SIGNIN_TIMEOUTS)
    return { ok: true, authFailed: false }
  } catch (e) {
    // imapflow reports a rejected login as the generic "Command failed"; the
    // usable signal is the authenticationFailed flag and the server's own
    // response text, so read those rather than pattern-matching the message.
    const err = e as Error & { authenticationFailed?: boolean; responseText?: string }
    return { ok: false, authFailed: !!err.authenticationFailed, error: err.responseText || err.message }
  }
}
