// Import prin lipire: o listă de firme (nume + telefon, câte una pe rând) → fiecare e căutată pe Google
// (rating, recenzii, poze, site, adresă), verificată (are / nu are site) și adăugată în CRM.
import { q, one } from './db'
import { findDuplicate, insertDiscovered, isSuppressed, ownDomain } from './businesses'
import { normalizePhone, categoriesFor, COUNTRY_CFG, type Country } from './countries'
import { enqueueJob } from './jobs'
import { logUsage } from './activity'
import Anthropic from '@anthropic-ai/sdk'
import { aiConfig } from './ai'
import { urlKind } from './classify'
import { searchText, searchTextNew, placeDetails, ApiNotEnabled, textSearchCost, detailsCost, newSearchCost, type DiscoveredBusiness } from './providers/google-places'

export interface ImportLine { name: string; phone: string | null; raw: string; city?: string | null }
export interface ImportResult { line: string; status: 'added' | 'exists' | 'not_found' | 'skipped'; id?: string; name?: string; rating?: number | null; reviews?: number | null; photos?: number; website?: string | null; note?: string; verdict?: 'top' | 'ok' | 'weak'; reason?: string }

const PHONE = /(\+?\s?4?0?[\s.-]?\(?0?\)?[237]\d{2}[\s.-]?\d{3}[\s.-]?\d{3,4}|\+?\d[\d\s.()-]{7,}\d)/

// „MyClean Haica HDS, 0757 398 754” / „0757398754 - MyClean” / „MyClean\t+40 757 398 754”
export function parseLines(text: string, max = 100): ImportLine[] {
  return text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, max).map(raw => {
    const m = raw.match(PHONE)
    const phone = m ? m[1].trim() : null
    const name = (m ? raw.replace(m[0], ' ') : raw).replace(/[,;|\t]+/g, ' ').replace(/\s[-–—]\s/g, ' ').replace(/^\s*[-–—•*\d.)]+\s+/, '').replace(/\s+/g, ' ').trim()
    return { name, phone, raw }
  }).filter(l => l.name.length >= 2 || l.phone)
}

const digits = (s: string | null | undefined) => (s || '').replace(/\D/g, '').replace(/^(00)?40/, '0').replace(/^(00)?36/, '06').replace(/^(00)?44/, '0')
const words = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter(w => w.length > 2)
function nameScore(a: string, b: string) { const A = new Set(words(a)); const B = words(b); return B.length ? B.filter(w => A.has(w)).length / Math.max(A.size, B.length) : 0 }

// Orașul din adresa Google: „Strada X 3, Oradea 410000, România” → „Oradea”
export function cityFromAddress(address: string | null): string {
  const parts = (address || '').split(',').map(p => p.trim()).filter(Boolean)
  if (parts.length < 2) return ''
  return parts[parts.length - 2].replace(/\d{4,6}/g, '').replace(/\bjudețul\b.*$/i, '').trim()
}

// Meseria din tipul Google (lodging, car_repair…) → categoria din aplicație
const TYPE_HINTS: [RegExp, string[]][] = [
  [/lodging|guest_house|hotel|motel|bed_and_breakfast|cottage|campground|resort|hostel/, ['pension', 'cabin', 'apartment', 'guesthouse']],
  [/car_repair|auto/, ['car_repair']], [/car_wash/, ['car_wash']], [/car_rental/, ['car_rental']], [/tire|tyre/, ['tyres']],
  [/beauty|spa/, ['beauty']], [/hair/, ['hairdresser']], [/nail/, ['nails']], [/barber/, ['barber']], [/massage/, ['massage']],
  [/dentist|dental/, ['dentist']], [/veterinar/, ['vet']], [/gym|fitness/, ['gym']], [/bakery|confection|cake|pastry/, ['confectionery']],
  [/florist/, ['florist']], [/caterer|catering/, ['catering']], [/photograph/, ['photographer']], [/driving_school/, ['driving_school']],
  [/plumb/, ['plumber']], [/electric/, ['electrician']], [/roof/, ['roofer']], [/locksmith/, ['locksmith']], [/clean/, ['cleaning']],
  [/moving|storage/, ['removals']], [/accounting/, ['accountant']], [/general_contractor|construction/, ['builder']], [/painter/, ['painter']],
  [/restaurant|cafe|food|meal/, ['catering']],
]
export function categoryFor(primaryType: string | null, name: string, country: Country): string {
  const keys = categoriesFor(country).map(c => c.key)
  const hay = `${primaryType || ''} ${name.toLowerCase()}`
  for (const [re, cands] of TYPE_HINTS) if (re.test(hay)) { const k = cands.find(c => keys.includes(c)); if (k) return k }
  if (/curat|clean/i.test(name) && keys.includes('cleaning')) return 'cleaning'
  if (/pensiun|caban|cazare|vila|hotel/i.test(name)) return keys.find(k => k === 'pension' || k === 'guesthouse') || keys[0]
  return primaryType || 'other'
}

async function search(textQuery: string, country: Country, apiKey: string | null, fetchImpl?: typeof fetch): Promise<DiscoveredBusiness[]> {
  const cfg = COUNTRY_CFG[country]
  try {
    const r = await searchTextNew({ textQuery, fetchImpl, apiKey, regionCode: cfg.regionCode, languageCode: cfg.lang })
    await logUsage({ provider: 'google_places', operation: 'textSearchNew', costUsd: newSearchCost() })
    return r.results.slice(0, 5)
  } catch (e) {
    if (!(e instanceof ApiNotEnabled)) throw e
    const r = await searchText({ textQuery, fetchImpl, pageDelayMs: 0, apiKey, region: cfg.legacyRegion, language: cfg.lang })
    await logUsage({ provider: 'google_places', operation: 'textSearch', costUsd: textSearchCost() })
    const top = r.results.slice(0, 3)
    await logUsage({ provider: 'google_places', operation: 'placeDetails', units: top.length, costUsd: top.length * detailsCost() })
    return Promise.all(top.map(b => placeDetails(b, fetchImpl, apiKey, cfg.lang).catch(() => b)))
  }
}

// Alege rezultatul care e chiar firma din listă: întâi după telefon, apoi după nume
function pick(results: DiscoveredBusiness[], line: ImportLine): DiscoveredBusiness | null {
  const ph = digits(line.phone)
  if (ph.length >= 8) {
    const byPhone = results.find(r => { const d = digits(r.phoneIntl || r.phone); return d.length >= 8 && (d.endsWith(ph.slice(-9)) || ph.endsWith(d.slice(-9))) })
    if (byPhone) return byPhone
  }
  // fără potrivire de telefon acceptăm doar un nume aproape identic (și din orașul dat), ca să nu luăm datele altei firme
  const fold = (x: string) => x.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  const inCity = (r: DiscoveredBusiness) => !line.city || fold(r.address || '').includes(fold(line.city).split(/[\s-]/)[0])
  const best = results.filter(inCity).map(r => ({ r, s: Math.min(nameScore(r.name, line.name), nameScore(line.name, r.name)) })).sort((a, b) => b.s - a.s)[0]
  return best && best.s >= 0.8 ? best.r : null
}

export async function importOne(line: ImportLine, opts: { country: Country; jobId: string; apiKey: string | null; fetchImpl?: typeof fetch }): Promise<ImportResult> {
  const { country } = opts
  const e164 = line.phone ? normalizePhone(line.phone, country) : null
  if (e164) {
    const known = await one<{ id: string; name: string }>('SELECT id, name FROM businesses WHERE phone_e164 = $1', [e164])
    if (known) return { line: line.raw, status: 'exists', id: known.id, name: known.name, note: 'deja în CRM' }
  }
  // 1) nume + telefon, 2) doar numele (în țara aleasă)
  let found: DiscoveredBusiness | null = null
  const where = line.city ? ` ${line.city}` : ''
  for (const qy of [line.phone && line.name ? `${line.name} ${line.phone}` : null, line.name ? `${line.name}${where}` : null, line.phone || null].filter(Boolean) as string[]) {
    found = pick(await search(qy, country, opts.apiKey, opts.fetchImpl), line)
    if (found) break
  }
  if (found) {
    if (await isSuppressed({ google_place_id: found.providerId, website_domain: ownDomain(found.websiteUrl), phone_e164: normalizePhone(found.phoneIntl || found.phone, country) })) return { line: line.raw, status: 'skipped', name: found.name, note: 'exclus (pe lista de neconectat)' }
    const dup = await findDuplicate({ placeId: found.providerId, websiteUrl: found.websiteUrl, phone: found.phoneIntl || found.phone, name: found.name, address: found.address, country })
    const photos = Array.isArray((found.raw as { photos?: unknown[] }).photos) ? ((found.raw as { photos: unknown[] }).photos.length) : 0
    if (dup.kind === 'duplicate') return { line: line.raw, status: 'exists', id: dup.id, name: found.name, rating: found.rating, reviews: found.reviewCount, photos, website: found.websiteUrl, note: 'deja în CRM' }
    // telefonul din listă e cel bun pentru WhatsApp, dacă Google are altul (fix)
    const biz = e164 && !normalizePhone(found.phoneIntl || found.phone, country) ? { ...found, phone: line.phone, phoneIntl: e164 } : found
    const id = await insertDiscovered(biz, { city: cityFromAddress(found.address) || '-', region: null, category: categoryFor(found.primaryType, found.name, country), jobId: opts.jobId, possibleDuplicateOf: dup.kind === 'possible' ? dup.id : null, country })
    if (e164 && e164 !== normalizePhone(found.phoneIntl || found.phone, country)) await q('UPDATE businesses SET phone = $2, phone_e164 = $3 WHERE id = $1', [id, line.phone, e164])
    await q(`UPDATE businesses SET tags = array_append(tags, 'import') WHERE id = $1`, [id])
    await enqueueJob('audit', id, {}, { key: `audit:${id}:initial` })
    return { line: line.raw, status: 'added', id, name: found.name, rating: found.rating, reviews: found.reviewCount, photos, website: found.websiteUrl }
  }
  // negăsită pe Google: o adăugăm oricum, cu ce avem (nume + telefon), ca să o poți contacta
  if (!line.name) return { line: line.raw, status: 'not_found', note: 'nu am găsit firma pe Google' }
  const r = await one<{ id: string }>(
    `INSERT INTO businesses (name, category, city, phone, phone_e164, website_status, lead_source, country, discovery_job_id, tags)
     VALUES ($1, 'other', '-', $2, $3, 'NO_WEBSITE', 'manual', $4, $5, ARRAY['import']) RETURNING id`,
    [line.name, line.phone, e164, country, opts.jobId])
  await q(`INSERT INTO pipeline_events (business_id, from_stage, to_stage, changed_by) VALUES ($1, NULL, 'new_lead', 'import')`, [r!.id])
  return { line: line.raw, status: 'not_found', id: r!.id, name: line.name, note: 'negăsită pe Google: adăugată doar cu numele și telefonul' }
}

export async function startImportJob(count: number) {
  const job = await one<{ id: string }>(`INSERT INTO discovery_jobs (city, region, category, query, requested, filters) VALUES ('import', NULL, 'import', 'import listă', $1, '{}') RETURNING id`, [count])
  return job!.id
}

// site propriu = domeniu al firmei (sau un site gratuit de tip wix); Facebook, Booking și directoarele nu contează
export const ownSite = (url: string) => !['social', 'directory'].includes(urlKind(url))

// Verdict: merită contactată acum? (fără site + mobil + recenzii bune = prioritar)
export function verdict(r: ImportResult, country: Country): Pick<ImportResult, 'verdict' | 'reason'> {
  if (r.status === 'skipped') return { verdict: 'weak', reason: r.note || 'exclusă' }
  if (r.website && ownSite(r.website)) return { verdict: 'weak', reason: 'are deja site' }
  const onlyListing = r.website ? (urlKind(r.website) === 'social' ? 'doar Facebook / Instagram' : 'doar pe Booking / directoare') : ''
  const reasons: string[] = []
  const good = (r.rating ?? 0) >= 4.2 && (r.reviews ?? 0) >= 8
  if (good) reasons.push(`★ ${Number(r.rating).toFixed(1)} din ${r.reviews} recenzii`)
  if ((r.photos ?? 0) >= 5) reasons.push('poze bune pentru demo')
  else if (r.status !== 'not_found') reasons.push('puține poze (demo cu ilustrații)')
  if (r.status === 'not_found') return { verdict: 'ok', reason: 'nu e pe Google: o poți contacta direct' }
  if (onlyListing) reasons.unshift(`fără site propriu (${onlyListing})`)
  return { verdict: good ? 'top' : 'ok', reason: reasons.join(' · ') || 'fără site' }
}

// Orice listă lipită (din Google Maps, Excel, WhatsApp, notițe) → firme cu nume, telefon, oraș, citite de Claude.
// Fără cheie Claude (sau dacă nu reușește), cade pe citirea simplă rând cu rând.
const LIST_SCHEMA = {
  type: 'object',
  properties: {
    businesses: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: { type: 'string' }, phone: { type: 'string' }, city: { type: 'string' } },
        required: ['name', 'phone', 'city'],
        additionalProperties: false,
      },
    },
  },
  required: ['businesses'],
  additionalProperties: false,
}

export async function aiParseList(text: string, apiKey?: string | null, client?: Pick<Anthropic, 'messages'>): Promise<{ items: ImportLine[]; ai: boolean }> {
  const fallback = { items: parseLines(text, 100), ai: false }
  const key = aiConfig().key || apiKey || ''
  if (!client && !key) return fallback
  const c = client || new Anthropic({ apiKey: key })
  try {
    const res = await c.messages.create({
      model: aiConfig().model,
      max_tokens: 16000,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: LIST_SCHEMA } },
      messages: [{
        role: 'user',
        content: `Mai jos e o listă de firme lipită de utilizator (poate fi copiată din Google Maps, Excel, WhatsApp sau notițe, în orice format, cu rânduri în plus precum ratinguri, program, „Website”, „Directions”).
Extrage fiecare firmă o singură dată: numele exact (fără ratinguri, categorii sau adrese lipite de el), telefonul exact cum apare (sau "" dacă lipsește) și orașul/localitatea dacă reiese din text (sau ""). Nu inventa firme sau telefoane. Maximum 100 de firme.

<lista>
${text.slice(0, 30000)}
</lista>`,
      }],
    })
    if (res.stop_reason === 'refusal') return fallback
    const block = res.content.find(b => b.type === 'text')
    const data = JSON.parse(block && block.type === 'text' ? block.text : '{}') as { businesses?: { name: string; phone: string; city: string }[] }
    const items = (data.businesses || []).filter(b => b.name?.trim()).slice(0, 100)
      .map(b => ({ name: b.name.trim(), phone: b.phone?.trim() || null, city: b.city?.trim() || null, raw: [b.name, b.phone].filter(Boolean).join(', ') }))
    return items.length ? { items, ai: true } : fallback
  } catch {
    return fallback
  }
}
