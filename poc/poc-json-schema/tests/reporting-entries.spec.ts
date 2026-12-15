import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadReportingEntries, reportingEntriesPath } from '../../../scripts/reporting-entries.mjs'
import { loadReportingNavigation, reportingNavigationPath } from '../../../scripts/reporting-navigation.mjs'
import { sourceSnapshot, canonicalSource } from '../scripts/source-snapshot.mjs'

const root = resolve(import.meta.dirname, '../../..')
const temporary: string[] = []
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('Shared reporting entry declaration', () => {
  it('uses the same explicit entries as the MCP instead of deriving availability from filenames', () => {
    const navigation = loadReportingNavigation(root, loadReportingEntries(root))
    expect(JSON.parse(sourceSnapshot())['x-reporting-entries']).toEqual(
      loadReportingEntries(root).map(({ schemeId, slug, label }) =>
        ({ schemeId, slug, label, ...(navigation[slug] ? { uiTheme: navigation[slug] } : {}) })),
    )
  })

  it('takes enabled themes, labels and slugs from the declaration', () => {
    const directory = mkdtempSync(join(tmpdir(), 'codelijst-snapshot-entries-'))
    temporary.push(directory)
    cpSync(join(root, 'src/source'), join(directory, 'src/source'), { recursive: true })
    mkdirSync(join(directory, 'poc'))
    writeFileSync(join(directory, reportingNavigationPath), '{}')
    const entry = { ...loadReportingEntries(root)[1], label: 'Luchtrapportering', slug: 'luchtrapportering' }
    writeFileSync(join(directory, reportingEntriesPath), JSON.stringify([entry]))
    const snapshot = JSON.parse(sourceSnapshot(canonicalSource, undefined, directory))
    expect(snapshot['x-reporting-entries']).toEqual([{
      schemeId: entry.schemeId, label: entry.label, slug: entry.slug,
    }])
    expect(snapshot.graph.some((node: { id: string }) => node.id === 'conceptscheme:operationeel_grondwater')).toBe(false)
    entry.schemeId = 'conceptscheme:operationeel_water'
    writeFileSync(join(directory, reportingEntriesPath), JSON.stringify([entry]))
    expect(() => sourceSnapshot(canonicalSource, undefined, directory)).toThrow('Missing or ambiguous reporting entry')
  })

  it('does not silently invent entries for unconfigured operational files', () => {
    expect(() => sourceSnapshot(canonicalSource, join(root, 'src/source/operationeel_misc.csv')))
      .toThrow('No reporting entry declared')
    expect(readFileSync(join(root, reportingEntriesPath), 'utf8')).toContain('operationeel_lucht.csv')
  })

  it('exports every reporting entry when several schemes share one CSV', () => {
    const directory = mkdtempSync(join(tmpdir(), 'codelijst-snapshot-shared-file-'))
    temporary.push(directory)
    mkdirSync(join(directory, 'src/source'), { recursive: true })
    mkdirSync(join(directory, 'poc'))
    writeFileSync(join(directory, reportingNavigationPath), '{}')
    const file = 'operationeel_gedeeld.csv'
    writeFileSync(join(directory, 'src/source/operationeel_misc.csv'),
      readFileSync(join(root, 'src/source/operationeel_misc.csv')))
    writeFileSync(join(directory, 'src/source', file), [
      '_id,_type,prefLabel',
      'conceptscheme:operationeel_een,skos:ConceptScheme,Eerste',
      'conceptscheme:operationeel_twee,skos:ConceptScheme,Tweede',
    ].join('\n'))
    writeFileSync(join(directory, reportingEntriesPath), JSON.stringify([
      { file, schemeId: 'conceptscheme:operationeel_een', slug: 'eerste', label: 'Eerste' },
      { file, schemeId: 'conceptscheme:operationeel_twee', slug: 'tweede', label: 'Tweede' },
    ]))
    expect(JSON.parse(sourceSnapshot(canonicalSource, undefined, directory))['x-reporting-entries']).toEqual([
      { schemeId: 'conceptscheme:operationeel_een', slug: 'eerste', label: 'Eerste' },
      { schemeId: 'conceptscheme:operationeel_twee', slug: 'tweede', label: 'Tweede' },
    ])
  })

  it('preserves note cells as text, including commas and boolean-looking messages', () => {
    const directory = mkdtempSync(join(tmpdir(), 'codelijst-snapshot-note-'))
    temporary.push(directory)
    mkdirSync(join(directory, 'src/source'), { recursive: true })
    mkdirSync(join(directory, 'poc'))
    writeFileSync(join(directory, reportingNavigationPath), '{}')
    const entry = loadReportingEntries(root)[0]
    writeFileSync(join(directory, reportingEntriesPath), JSON.stringify([entry]))
    cpSync(join(root, 'src/source/operationeel_misc.csv'), join(directory, 'src/source/operationeel_misc.csv'))
    writeFileSync(join(directory, 'src/source', entry.file), [
      '_id,_type,inScheme,prefLabel,note',
      `${entry.schemeId},skos:ConceptScheme,,,`,
      `grondwater:message,skos:Concept,${entry.schemeId},Bericht,"Vul een getal in, niet tekst."`,
      `grondwater:boolean-message,skos:Concept,${entry.schemeId},Bericht,true`,
    ].join('\n'))
    const snapshot = JSON.parse(sourceSnapshot(canonicalSource, undefined, directory))
    expect(snapshot.graph.find((node: { id: string }) => node.id === 'grondwater:message').note)
      .toBe('Vul een getal in, niet tekst.')
    expect(snapshot.graph.find((node: { id: string }) => node.id === 'grondwater:boolean-message').note).toBe('true')
  })

  it('rejects invalid navigation targets and cycles', () => {
    const directory = mkdtempSync(join(tmpdir(), 'codelijst-navigation-'))
    temporary.push(directory)
    mkdirSync(join(directory, 'poc'))
    const entries = [
      { slug: 'lucht' }, { slug: 'productie' }, { slug: 'water' },
    ]
    for (const invalid of [
      { productie: 'missing' }, { missing: 'lucht' }, { lucht: 'lucht' },
      { lucht: 'productie', productie: 'lucht' }, { water: 'productie', productie: 'lucht' },
    ]) {
      writeFileSync(join(directory, reportingNavigationPath), JSON.stringify(invalid))
      expect(() => loadReportingNavigation(directory, entries)).toThrow('invalid navigation group')
    }
    writeFileSync(join(directory, reportingNavigationPath), JSON.stringify({ productie: 'lucht' }))
    expect(loadReportingNavigation(directory, entries)).toEqual({ productie: 'lucht' })
  })
})
