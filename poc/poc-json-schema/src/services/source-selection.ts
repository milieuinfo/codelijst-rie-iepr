import type { JsonSchemaObject } from '../models/json-schema.js'
import { schemaObject } from './schema-registry.js'
import { presentationSchema, transformMemberData } from './member-layout.js'

export interface SelectionScope { schema: JsonSchemaObject; value: unknown }

/** Resolve a source-authored selector without crossing independent repeated records. */
export function sourceSelections(
  sourceConcept: string, scopes: SelectionScope[],
  resolve: (schema: JsonSchemaObject) => JsonSchemaObject = schema => schema,
): string[] {
  const { value } = sourceSelection(sourceConcept, scopes, resolve)
  if (value === undefined) return []
  const values = Array.isArray(value) ? value : [value]
  if (!values.every(item => typeof item === 'string')) throw new Error(`Invalid source selector ${sourceConcept}.`)
  return values
}

export function sourceSelection(
  sourceConcept: string, scopes: SelectionScope[],
  resolve: (schema: JsonSchemaObject) => JsonSchemaObject = schema => schema,
): SelectionScope {
  for (const scope of scopes) {
    const matches: SelectionScope[] = []
    const visit = (input: JsonSchemaObject, value: unknown): void => {
      let schema = resolve(input)
      if (schema['x-property-layout'] || schema['x-member-layout']) {
        value = transformMemberData(schema, value, 'presentation')
        schema = presentationSchema(schema)
      }
      if (schema['x-source-concept'] === sourceConcept) {
        const path = schema['x-value-path']
        if (path !== undefined) {
          if (!Array.isArray(path) || !path.every(key => typeof key === 'string')) throw new Error('Invalid x-value-path.')
          for (const key of path) value = value && typeof value === 'object' ? Reflect.get(value, key) : undefined
        }
        matches.push({ schema, value })
        return
      }
      if (schema.type !== 'object') return
      for (const [key, child] of Object.entries(schema.properties ?? {})) {
        visit(schemaObject(child), value && typeof value === 'object' ? Reflect.get(value, key) : undefined)
      }
    }
    visit(scope.schema, scope.value)
    if (matches.length > 1) throw new Error(`Ambiguous source selector ${sourceConcept}.`)
    if (matches.length) return matches[0]
  }
  throw new Error(`Unresolved source selector ${sourceConcept}.`)
}
