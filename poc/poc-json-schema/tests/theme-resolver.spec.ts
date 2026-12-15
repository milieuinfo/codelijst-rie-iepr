import { describe, expect, it } from 'vitest'
import { ThemeResolver } from '../src/services/theme-resolver.js'

const scheme = (id: string) => ({ id, _type: ['skos:ConceptScheme'] })

describe('Explicit reporting entries', () => {
  it('resolves each declared operational reporting entry', () => {
    const result = {
      reportingProfile: 'operational-csv-v1',
      reportingEntries: [
        { schemeId: 'scheme:air', slug: 'lucht', label: 'Lucht' },
        { schemeId: 'scheme:water', slug: 'water', label: 'Water' },
      ],
      schemes: new Map([['scheme:air', scheme('scheme:air')], ['scheme:water', scheme('scheme:water')]]),
      concepts: new Map(),
    } as never

    const themes = new ThemeResolver().resolveAllThemes(result)
    expect([...themes.keys()]).toEqual(['Lucht', 'Water'])
    expect(themes.get('Lucht')?.schemeIds).toEqual(['scheme:air'])
  })

  it('rejects missing and duplicate reporting entries', () => {
    const resolver = new ThemeResolver()
    const missing = {
      reportingProfile: 'operational-csv-v1',
      reportingEntries: [{ schemeId: 'scheme:missing', slug: 'missing', label: 'Missing' }],
      schemes: new Map(),
      concepts: new Map(),
    } as never
    expect(() => resolver.resolveAllThemes(missing)).toThrow('Missing reporting entry scheme')

    const duplicate = {
      reportingProfile: 'operational-csv-v1',
      reportingEntries: [
        { schemeId: 'scheme:air', slug: 'same', label: 'Lucht' },
        { schemeId: 'scheme:water', slug: 'same', label: 'Water' },
      ],
      schemes: new Map([['scheme:air', scheme('scheme:air')], ['scheme:water', scheme('scheme:water')]]),
      concepts: new Map(),
    } as never
    expect(() => resolver.resolveAllThemes(duplicate)).toThrow('Duplicate reporting entry')
  })

  it('groups navigation without merging source schemes or schema slugs', () => {
    const result = {
      reportingProfile: 'operational-csv-v1',
      reportingEntries: [
        { schemeId: 'scheme:air', slug: 'lucht', label: 'Lucht' },
        { schemeId: 'scheme:capacity', slug: 'lucht-productie', label: 'Lucht: productie', uiTheme: 'lucht' },
      ],
      schemes: new Map([['scheme:air', scheme('scheme:air')], ['scheme:capacity', scheme('scheme:capacity')]]),
      concepts: new Map(),
    } as never
    const themes = new ThemeResolver().resolveAllThemes(result)
    expect(themes.get('Lucht: productie')).toMatchObject({
      slug: 'lucht-productie', schemeIds: ['scheme:capacity'],
      navigationTheme: { schemeId: 'scheme:air', label: 'Lucht' },
    })
  })

  it('rejects missing, cyclic and nested navigation themes', () => {
    const resolve = (entries: { schemeId: string; slug: string; label: string; uiTheme?: string }[]) =>
      new ThemeResolver().resolveAllThemes({
        reportingProfile: 'operational-csv-v1', reportingEntries: entries,
        schemes: new Map(entries.map(entry => [entry.schemeId, scheme(entry.schemeId)])), concepts: new Map(),
      } as never)
    const air = { schemeId: 'scheme:air', slug: 'lucht', label: 'Lucht' }
    const production = { schemeId: 'scheme:capacity', slug: 'productie', label: 'Productie', uiTheme: 'lucht' }
    expect(() => resolve([{ ...production, uiTheme: 'missing' }])).toThrow('Invalid navigation theme')
    expect(() => resolve([{ ...air, uiTheme: 'lucht' }])).toThrow('Invalid navigation theme')
    expect(() => resolve([{ ...air, uiTheme: 'productie' }, production])).toThrow('Invalid navigation theme')
  })
})
