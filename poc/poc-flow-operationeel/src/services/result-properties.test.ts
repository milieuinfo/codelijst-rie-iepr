// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { compileTheme } from '../../../poc-json-schema/tests/groundwater-csv-fixture.js'
import { sourceSnapshot } from '../../../poc-json-schema/scripts/source-snapshot.mjs'
import { isObject, SchemaEditor } from './schema-editor.js'

const load = (name: string) => JSON.parse(readFileSync(new URL(
  `../../../poc-json-schema/examples/${name}.json`, import.meta.url), 'utf8'))
const section = (theme: string, name: string) =>
  compileTheme(JSON.parse(sourceSnapshot()), theme).subSchemas.find(item => item.name === name)!.schema

describe('Shared result inputs in the UI', () => {
  it('keeps false once on input and on every reported groundwater result after editing and reopening', () => {
    const schema = section('Grondwater', 'onttrekking')
    const editor = new SchemaEditor(schema, [], load('refs'))
    editor.load(load('grondwater/onttrekking'))
    editor.set(['onttrekking', 0, 'spuiMeegeteld'], false)
    const data = editor.project()
    if (!Array.isArray(data.onttrekking)) throw new Error('Expected groundwater records.')
    const record = data.onttrekking[0]
    if (!isObject(record) || !Array.isArray(record.hasMember)) throw new Error('Expected groundwater observations.')
    expect(editor.get(['onttrekking', 0, 'spuiMeegeteld'])).toBe(false)
    expect(record).not.toHaveProperty('spuiMeegeteld')
    for (const member of record.hasMember) {
      expect(member).toMatchObject({ hasResult: { spuiMeegeteld: false } })
    }
    const reopened = new SchemaEditor(schema)
    reopened.load(data)
    expect(reopened.get(['onttrekking', 0, 'spuiMeegeteld'])).toBe(false)
    expect(reopened.project()).toEqual(data)
  })

  it('preserves duration units and applies the abnormal-emission condition to all nested results', () => {
    const editor = new SchemaEditor(section('Lucht', 'emissie'), [], load('refs'))
    editor.load(load('lucht/emissie'))
    const duration = ['emissie', 0, 'emissieduur'] as const
    expect(editor.get([...duration, 'numericValue'])).toBe(0)
    expect(editor.get([...duration, 'hasUnit'])).toMatch(/\/E_94$/)
    const cause = ['emissie', 0, 'oorzaakAbnormaleEmissie'] as const
    expect(editor.isActive([...cause])).toBe(true)
    editor.set(['emissie', 0, 'type'],
      'https://data.omgeving.vlaanderen.be/id/concept/riepr/emissietype/geleide')
    expect(editor.isActive([...cause])).toBe(false)
    const output = editor.project()
    expect(JSON.stringify(output)).not.toContain('oorzaakAbnormaleEmissie')
    expect(JSON.stringify(output)).not.toContain('additionalProperty')
    const reopened = new SchemaEditor(section('Lucht', 'emissie'))
    reopened.load(output)
    expect(reopened.get([...duration, 'numericValue'])).toBe(0)
    expect(reopened.project()).toEqual(output)
  })
})
