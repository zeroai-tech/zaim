import { revokeToken } from '@/lib/oauth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// RFC 7009: always 200, whether or not the token existed.
export async function POST(req: Request) {
  const type = req.headers.get('content-type') || ''
  const token = type.includes('application/json')
    ? String(((await req.json().catch(() => ({}))) as { token?: unknown }).token ?? '')
    : new URLSearchParams(await req.text()).get('token') || ''
  if (token) await revokeToken(token).catch(() => {})
  return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } })
}
