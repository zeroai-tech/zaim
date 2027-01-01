import { cacheScope, deleteLocalDraft } from '@/lib/offline-store'
import { json } from '@/lib/auth'
import { resolveForRequest } from '@/lib/resolve'

// Sending may remove the draft it came from, but a caller that is not allowed to
// delete mail must not be able to name any other message. Such a caller may
// only clean up in the account's real Drafts folder, resolved the same way
// saveDraft() picks it (IMAP special-use first), compared exactly.
async function mayCleanUp(account: Parameters<typeof listFolders>[0], scopes: string[] | null | undefined, mailbox: string): Promise<boolean> {
  if (!scopes) return true // signed-in person or a full-access key
  const s = scopes.map((x) => x.toLowerCase())
  if (s.includes('*') || s.includes('all') || s.includes('mail.manage') || s.includes('mail.delete')) return true
  const drafts = (await listFolders(account).catch(() => [])).find((f) => f.key === 'drafts')?.path
  return !!drafts && mailbox === drafts
}
import { sendMail, appendToSent, deleteMessage, listFolders } from '@/lib/mail'
import { discardUploads, resolveAttachments } from '@/lib/uploads'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
// The platform's default function budget is too tight for this route: SMTP
// send plus IMAP cleanup is real network work against a mail host we don't
// control, and getting cut off mid-flight produces an opaque 502 (Cloudflare's
// own error page, generated because the origin never responded in time) rather
// than a catchable error from our own code. Give it real headroom.
export const maxDuration = 60

export async function POST(req: Request) {
  const r = await resolveForRequest(req)
  if (!r.ok) return json({ error: r.error }, r.status)
  let body: Record<string, any>
  try { body = await req.json() } catch { return json({ error: 'Invalid JSON body' }, 400) }
  const { to, subject } = body
  if (!to || !subject) return json({ error: '`to` and `subject` are required' }, 400)
  try {
    // Large attachments arrive as { upload: id }, uploaded beforehand in pieces.
    const { attachments, uploads } = await resolveAttachments(r.ctx.account, body.attachments)
    const { messageId, raw } = await sendMail(r.ctx.account, {
      to, subject, html: body.html, text: body.text, cc: body.cc, bcc: body.bcc, replyTo: body.replyTo, attachments,
    })
    // Sent-copy and draft-cleanup are two independent IMAP connections — run
    // them side by side instead of one after another so the request's total
    // wall-clock time (which is what the platform's patience is measured
    // against) doesn't just keep stacking up, especially with a large
    // attachment already having eaten into the budget for the send itself.
    const wantsCleanup = !!(body.draft?.uid && body.draft?.mailbox)
    const cleanup = wantsCleanup && await mayCleanUp(r.ctx.account, r.ctx.scopes, String(body.draft!.mailbox))
    const [sentResult, draftResult] = await Promise.allSettled([
      body.saveToSent !== false ? appendToSent(r.ctx.account, raw) : Promise.resolve(),
      cleanup ? deleteMessage(r.ctx.account, String(body.draft!.mailbox), Number(body.draft!.uid)) : Promise.resolve(),
      discardUploads(r.ctx.account, uploads),
    ])
    let sentWarning: string | undefined
    if (sentResult.status === 'rejected') {
      sentWarning = 'Sent, but could not save a copy to Sent.'
      console.error('[mail/send] appendToSent failed:', (sentResult.reason as Error)?.message)
    }
    let draftWarning: string | undefined = wantsCleanup && !cleanup
      ? 'Sent, but the original draft was not removed: this connection may only remove drafts from the Drafts folder.' : undefined
    if (draftResult.status === 'rejected') {
      draftWarning = 'Sent, but could not remove the original draft.'
      console.error('[mail/send] deleteMessage (draft cleanup) failed:', (draftResult.reason as Error)?.message)
    }
    if (Number.isSafeInteger(body.localDraftId) && body.localDraftId < 0) {
      try { deleteLocalDraft(cacheScope(r.ctx.account, r.ctx.userId), body.localDraftId) }
      catch { draftWarning = 'Sent, but the local draft could not be removed. Do not send it again.' }
    }
    return json({ ok: true, messageId, ...(sentWarning && { sentWarning }), ...(draftWarning && { draftWarning }) })
  } catch (e) {
    return json({ ok: false, error: (e as Error).message }, 502)
  }
}
