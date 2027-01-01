import { authorizationServer } from '@/lib/oauth-meta'
export const dynamic = 'force-dynamic'
export const GET = () => authorizationServer()
