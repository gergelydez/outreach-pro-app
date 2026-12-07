import { describe, it, expect, beforeEach } from 'vitest'
import { freshDb } from './helpers'
import { one } from '@/lib/crm/db'
import { parseLines, cityFromAddress, categoryFor, importOne, startImportJob } from '@/lib/crm/bulk-import'

describe('import from a pasted list', () => {
  it('reads name + phone in different formats', () => {
    const l = parseLines('MyClean Haica HDS, 0757 398 754\n0744123456 - Pensiunea Bradul\n1. Cabanele Rus\t+40 722 889 733\n\nDoar Nume Firmă')
    expect(l.map(x => [x.name, x.phone])).toEqual([
      ['MyClean Haica HDS', '0757 398 754'],
      ['Pensiunea Bradul', '0744123456'],
      ['Cabanele Rus', '+40 722 889 733'],
      ['Doar Nume Firmă', null],
    ])
  })
  it('city and category from Google data', () => {
    expect(cityFromAddress('Strada Corneliu Coposu 3, Oradea 410000, România')).toBe('Oradea')
    expect(categoryFor('lodging', 'Pensiunea Bradul', 'RO')).toBe('pension')
    expect(categoryFor(null, 'MyClean Haica HDS curățenie', 'RO')).toBe('cleaning')
  })

  describe('lookup on Google', () => {
    beforeEach(async () => { await freshDb() })
    const place = { id: 'pl_1', displayName: { text: 'MyClean Haica HDS' }, formattedAddress: 'Strada Corneliu Coposu 3, Oradea 410000, România', nationalPhoneNumber: '0757 398 754', internationalPhoneNumber: '+40 757 398 754', rating: 4.9, userRatingCount: 37, businessStatus: 'OPERATIONAL', primaryType: 'house_cleaning_service', photos: [{}, {}, {}] }
    const fake = (places: unknown[]) => (async () => new Response(JSON.stringify({ places }))) as unknown as typeof fetch

    it('finds the business by phone, saves it with rating, reviews and photos, and does not add it twice', async () => {
      const jobId = await startImportJob(1)
      const [line] = parseLines('MyClean Haica HDS, 0757 398 754')
      const r = await importOne(line, { country: 'RO', jobId, apiKey: 'k', fetchImpl: fake([{ ...place, id: 'other', displayName: { text: 'Alt Clean' }, internationalPhoneNumber: '+40 700 000 000' }, place]) })
      expect(r).toMatchObject({ status: 'added', name: 'MyClean Haica HDS', rating: 4.9, reviews: 37, photos: 3, website: null })
      const b = await one<{ city: string; phone_e164: string; google_place_id: string; tags: string[]; category: string }>('SELECT city, phone_e164, google_place_id, tags, category FROM businesses WHERE id = $1', [r.id])
      expect(b).toMatchObject({ city: 'Oradea', phone_e164: '+40757398754', google_place_id: 'pl_1', category: 'cleaning' })
      expect(b!.tags).toContain('import')
      const again = await importOne(line, { country: 'RO', jobId, apiKey: 'k', fetchImpl: fake([place]) })
      expect(again.status).toBe('exists')
    })

    it('not on Google: still added with the name and phone', async () => {
      const jobId = await startImportJob(1)
      const r = await importOne(parseLines('Firmă Fără Profil, 0745 111 222')[0], { country: 'RO', jobId, apiKey: 'k', fetchImpl: fake([]) })
      expect(r.status).toBe('not_found')
      const b = await one<{ name: string; phone_e164: string }>('SELECT name, phone_e164 FROM businesses WHERE id = $1', [r.id])
      expect(b).toEqual({ name: 'Firmă Fără Profil', phone_e164: '+40745111222' })
    })
  })
})

describe('AI reading of any pasted list + verdict', () => {
  it('Claude turns a messy Google Maps paste into businesses; falls back to lines without a key or on refusal', async () => {
    const { aiParseList, verdict } = await import('@/lib/crm/bulk-import')
    const seen: unknown[] = []
    const fakeClaude = { messages: { create: async (p: unknown) => { seen.push(p); return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ businesses: [{ name: 'MyClean Haica HDS', phone: '0757 398 754', city: 'Oradea' }, { name: 'Pensiunea Bradul', phone: '', city: 'Sinaia' }] }) }] } } } } as never
    const r = await aiParseList('MyClean Haica HDS\n4.9 (37) · Curățenie\nOradea · 0757 398 754\nWebsite Directions\nPensiunea Bradul ...', null, fakeClaude)
    expect(r.ai).toBe(true)
    expect(r.items).toEqual([
      { name: 'MyClean Haica HDS', phone: '0757 398 754', city: 'Oradea', raw: 'MyClean Haica HDS, 0757 398 754' },
      { name: 'Pensiunea Bradul', phone: null, city: 'Sinaia', raw: 'Pensiunea Bradul' },
    ])
    expect((seen[0] as { output_config: { format: { type: string } } }).output_config.format.type).toBe('json_schema')
    const refused = { messages: { create: async () => ({ stop_reason: 'refusal', content: [] }) } } as never
    expect((await aiParseList('Firma A, 0744 111 222', null, refused))).toMatchObject({ ai: false, items: [{ name: 'Firma A', phone: '0744 111 222' }] })
    // verdict: fără site + recenzii bune = prioritar; cu site = de sărit
    expect(verdict({ line: '', status: 'added', rating: 4.8, reviews: 40, photos: 12, website: null }, 'RO')).toEqual({ verdict: 'top', reason: '★ 4.8 din 40 recenzii · poze bune pentru demo' })
    expect(verdict({ line: '', status: 'added', rating: 4.8, reviews: 40, photos: 2, website: 'https://x.ro' }, 'RO').verdict).toBe('weak')
    expect(verdict({ line: '', status: 'added', rating: 3.9, reviews: 3, photos: 1, website: null }, 'RO')).toEqual({ verdict: 'ok', reason: 'puține poze (demo cu ilustrații)' })
  })
})

describe('website check after import is right', () => {
  it('Booking / Facebook links are not an own site; a similar name without the phone is not the same business', async () => {
    const { urlKind } = await import('@/lib/crm/classify')
    const { verdict, ownSite } = await import('@/lib/crm/bulk-import')
    expect(urlKind('https://www.booking.com/hotel/ro/pensiunea-ana.ro.html')).toBe('directory')
    expect(urlKind('https://travelminit.ro/pensiunea-ana')).toBe('directory')
    expect(urlKind('https://m.facebook.com/pensiuneaana')).toBe('social')
    expect(ownSite('https://pensiuneaana.ro')).toBe(true)
    expect(ownSite('https://www.booking.com/hotel/ro/x.html')).toBe(false)
    const v = verdict({ line: '', status: 'added', rating: 4.7, reviews: 30, photos: 8, website: 'https://www.booking.com/hotel/ro/x.html' }, 'RO')
    expect(v.verdict).toBe('top')
    expect(v.reason).toMatch(/fără site propriu \(doar pe Booking/)
    expect(verdict({ line: '', status: 'added', rating: 4.7, reviews: 30, photos: 8, website: 'https://pensiuneaana.ro' }, 'RO').verdict).toBe('weak')
  })
})

describe('strict matching on Google', () => {
  beforeEach(async () => { await freshDb() })
  it('does not take another business with a similar name when the phone does not match', async () => {
    const { importOne, startImportJob, parseLines } = await import('@/lib/crm/bulk-import')
    const other = { id: 'pl_x', displayName: { text: 'Pensiunea Ancuța' }, formattedAddress: 'Strada 1, Cavnic 435300, România', internationalPhoneNumber: '+40 744 000 000', websiteUri: 'https://ancuta.ro', businessStatus: 'OPERATIONAL' }
    const jobId = await startImportJob(1)
    const line = { ...parseLines('Pensiunea Ana, 0740 696 898')[0], city: 'Cavnic' }
    const r = await importOne(line, { country: 'RO', jobId, apiKey: 'k', fetchImpl: (async () => new Response(JSON.stringify({ places: [other] }))) as unknown as typeof fetch })
    expect(r.status).toBe('not_found')
    expect(r.website ?? null).toBeNull()
  })
})
