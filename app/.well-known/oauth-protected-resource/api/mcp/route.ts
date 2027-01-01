import { protectedResource } from '@/lib/oauth-meta'
export const dynamic = 'force-dynamic'
export const GET = () => protectedResource()
