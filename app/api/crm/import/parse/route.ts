import { route, json, body, str, HttpError } from '@/lib/crm/api'
import { aiParseList } from '@/lib/crm/bulk-import'

export const maxDuration = 60
export const dynamic = 'force-dynamic'

// Citește lista lipită (orice format) și întoarce firmele găsite în ea, înainte de căutarea pe Google
export const POST = route(async (req: Request) => {
  const b = await body<{ text?: string; anthropic_key?: string }>(req)
  const text = String(b.text || '').trim()
  if (!text) throw new HttpError(400, 'Lipește lista de firme.')
  return json(await aiParseList(text, str(b.anthropic_key, 300)))
})
