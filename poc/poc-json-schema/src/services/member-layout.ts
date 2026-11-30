import type { JsonSchemaObject } from '../models/json-schema.js'
import { isCollectionClass } from '../config.js'
import { equalJsonValues, schemaObject } from './schema-registry.js'

interface MemberLayout {
  key: string
  repeatable: boolean
  required: boolean
  annotations: JsonSchemaObject
  unwrapValue?: boolean
}

interface ResultInput {
  key: string
  source: string
  required: boolean
  schema: JsonSchemaObject
}

function resultInputs(node: JsonSchemaObject): ResultInput[] {
  const inputs = node['x-result-inputs']
  if (inputs === undefined) return []
  if (!Array.isArray(inputs)) throw new Error('Invalid shared result inputs.')
  return inputs.map(input => {
    if (!object(input) || typeof input.key !== 'string' || typeof input.source !== 'string' ||
        typeof input.required !== 'boolean' || !object(input.schema)) throw new Error('Invalid shared result input.')
    return { key: input.key, source: input.source, required: input.required, schema: schemaObject(input.schema) }
  })
}

const memberRelation = 'http://www.w3.org/ns/sosa/hasMember'
const propertyRelation = 'https://schema.org/additionalProperty'
const groups = [
  { key: 'hasMember', discriminator: 'observedProperty', relation: memberRelation, annotation: 'x-member-layout' },
  { key: 'additionalProperty', discriminator: 'propertyID', relation: propertyRelation, annotation: 'x-property-layout' },
]
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export function memberLayouts(node: JsonSchemaObject): MemberLayout[] {
  return readLayouts(node, 'x-member-layout')
}

function readLayouts(node: JsonSchemaObject, annotation: string): MemberLayout[] {
  const layouts = node[annotation]
  if (layouts === undefined) return []
  if (!Array.isArray(layouts)) throw new Error('Invalid member layout.')
  return layouts.map(value => {
    if (!object(value) || typeof value.key !== 'string' || typeof value.repeatable !== 'boolean' ||
      typeof value.required !== 'boolean' || !object(value.annotations)) throw new Error('Invalid member layout entry.')
    return {
      key: value.key, repeatable: value.repeatable, required: value.required, annotations: schemaObject(value.annotations),
      ...(value.unwrapValue === true ? { unwrapValue: true } : {})
    }
  })
}

export function memberVariants(node: JsonSchemaObject): JsonSchemaObject[] {
  return relationVariants(node, 'hasMember')
}

function relationVariants(node: JsonSchemaObject, key: string): JsonSchemaObject[] {
  const variants = schemaObject(node.properties?.[key]).items
  const oneOf = schemaObject(variants).oneOf
  if (!Array.isArray(oneOf)) throw new Error('Missing discriminated member schemas.')
  return oneOf.map(schemaObject)
}

export function memberDiscriminator(variant: JsonSchemaObject): string | undefined {
  return ['observedProperty', 'propertyID', '@type'].find(key => {
    const property = variant.properties?.[key]
    return property !== undefined &&
      (schemaObject(property).const !== undefined || Array.isArray(schemaObject(property).enum))
  })
}

/** Keep predicate arrays canonical while retaining their source-authored input layout. */
export function canonicalMemberSchema(input: JsonSchemaObject): JsonSchemaObject {
  const node = structuredClone(input)
  const visit = (node: JsonSchemaObject): void => {
    for (const child of Object.values(node.properties ?? {})) visit(schemaObject(child))
    if (node.items) visit(schemaObject(node.items))
    for (const group of groups) {
      const members = Object.entries(node.properties ?? {}).filter(([, child]) =>
        schemaObject(child)['x-jsonld-id'] === group.relation)
      if (!members.length) continue
      const constraints = Object.fromEntries(['allOf', 'anyOf', 'dependentRequired'].filter(key => node[key] !== undefined)
        .map(key => [key, structuredClone(node[key])]))
      if (group.key === 'additionalProperty') node['x-property-input-constraints'] = constraints
      const required = new Set(node.required ?? [])
      const layouts: MemberLayout[] = []
      const variants: JsonSchemaObject[] = []
      for (const [key, child] of members) {
        const schema = schemaObject(child)
        const repeatable = schema.type === 'array'
        const { items, ...annotations } = schema
        const variant = repeatable ? schemaObject(items) : schema
        const unwrapValue = group.key === 'additionalProperty' && repeatable &&
          !!variant.properties?.value && !variant.properties?.unitCode
        layouts.push({
          key, repeatable, required: required.has(key), annotations: repeatable ? annotations : {},
          ...(unwrapValue ? { unwrapValue: true } : {})
        })
        if (group.key === 'hasMember' && isCollectionClass(String(variant['x-jsonld-type'])) &&
            !variant.properties?.observedProperty) {
          variant.properties!['@type'] = {
            type: 'string', const: variant['x-jsonld-type'], 'x-jsonld-id': '@type', 'x-ui-hidden': true,
          }
        }
        const discriminator = group.key === 'hasMember' ? memberDiscriminator(variant)
          : variant.properties?.propertyID ? 'propertyID' : undefined
        const observed = discriminator && variant.properties?.[discriminator]
        if (!discriminator || !observed ||
            (schemaObject(observed).const === undefined && !schemaObject(observed).enum)) {
          throw new Error(`${key} requires a ${group.discriminator} discriminator.`)
        }
        variant.required = [...new Set([...(variant.required ?? []), discriminator])]
        if (discriminator === '@type' && variants.some(other =>
          memberDiscriminator(other) === '@type' &&
          schemaObject(other.properties!['@type']).const === schemaObject(observed).const)) {
          throw new Error(`${key} has an ambiguous collection class discriminator.`)
        }
        variants.push(variant)
        delete node.properties![key]
        required.delete(key)
      }
      const mustExist = group.key === 'hasMember' || layouts.some(layout => layout.required)
      node.properties![group.key] = {
        type: 'array', title: group.key === 'hasMember' ? 'Observaties' : 'Aanvullende eigenschappen', minItems: 1,
        'x-jsonld-id': group.relation,
        items: { oneOf: variants },
        allOf: variants.map((variant, index) => ({
          contains: discriminatorSchema(variant, memberDiscriminator(variant)!),
          minContains: layouts[index].required ? (layouts[index].annotations.minItems ?? 1) : 0,
          ...(!layouts[index].repeatable ? { maxContains: 1 }
            : layouts[index].annotations.maxItems === undefined ? {} : { maxContains: layouts[index].annotations.maxItems }),
        })),
      }
      if (mustExist) required.add(group.key)
      node.required = [...required]
      if (group.key === 'hasMember') delete node.anyOf
      else {
        const rewritten = rewritePropertyConstraints(constraints, layouts, variants)
        for (const key of Object.keys(constraints)) node[key] = rewritten[key]
      }
      node[group.annotation] = layouts
    }
  }
  visit(node)
  const owners = new Map<string, JsonSchemaObject>()
  const inputs: { owner: string; input: ResultInput }[] = []
  const collect = (node: JsonSchemaObject): void => {
    const source = node['x-source-concept']
    if (typeof source === 'string') owners.set(source, node)
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      const field = schemaObject(child)
      const owner = field['x-result-input-owner']
      if (typeof owner === 'string') {
        if (typeof field['x-source-concept'] !== 'string') throw new Error('Shared result input without a source concept.')
        const schema = { ...field }
        delete schema['x-ui-hidden']
        delete schema['x-result-input-owner']
        inputs.push({ owner, input: { key, source: field['x-source-concept'], required: node.required?.includes(key) ?? false, schema } })
      }
      collect(field)
    }
    if (node.items) collect(schemaObject(node.items))
    for (const variant of Array.isArray(node.oneOf) ? node.oneOf : []) collect(schemaObject(variant))
  }
  collect(node)
  for (const { owner, input } of inputs) {
    const parent = owners.get(owner)
    if (!parent) throw new Error(`Missing shared result input owner ${owner}.`)
    parent['x-result-inputs'] = [...resultInputs(parent), input]
  }
  return node
}

function discriminatorSchema(variant: JsonSchemaObject, key: string): JsonSchemaObject {
  return { type: 'object', required: [key], properties: { [key]: variant.properties![key] } }
}

function rewritePropertyConstraints(
  input: JsonSchemaObject, layouts: MemberLayout[], variants: JsonSchemaObject[],
): JsonSchemaObject {
  const visit = (rule: JsonSchemaObject): JsonSchemaObject => {
    const output = { ...rule }
    for (const key of ['if', 'then', 'else', 'not']) if (object(rule[key])) output[key] = visit(schemaObject(rule[key]))
    for (const key of ['allOf', 'anyOf', 'oneOf']) {
      if (Array.isArray(rule[key])) output[key] = rule[key].map(value => visit(schemaObject(value)))
    }
    const checks: JsonSchemaObject[] = []
    const required = new Set(rule.required ?? [])
    const properties = { ...rule.properties }
    layouts.forEach((layout, index) => {
      const constraint = properties[layout.key]
      if (constraint !== undefined) {
        delete properties[layout.key]
        checks.push({
          properties: {
            additionalProperty: {
              items: { if: discriminatorSchema(variants[index], 'propertyID'), then: schemaObject(constraint) },
            }
          }
        })
      }
      if (required.delete(layout.key)) checks.push({
        required: ['additionalProperty'], properties: {
          additionalProperty: {
            contains: discriminatorSchema(variants[index], 'propertyID'), minContains: 1,
          }
        },
      })
    })
    if (rule.properties) output.properties = properties
    if (rule.required) output.required = [...required]
    if (checks.length) output.allOf = [...(output.allOf ?? []), ...checks]
    return output
  }
  return visit(input)
}

export function presentationSchema(input: JsonSchemaObject): JsonSchemaObject {
  const node = structuredClone(input)
  const visit = (node: JsonSchemaObject): void => {
    for (const group of groups) {
      const layouts = readLayouts(node, group.annotation)
      if (layouts.length) {
        const variants = relationVariants(node, group.key)
        delete node.properties![group.key]
        node.required = (node.required ?? []).filter(key => key !== group.key)
        layouts.forEach((layout, index) => {
          node.properties![layout.key] = layout.repeatable
            ? { ...layout.annotations, items: layout.unwrapValue ? variants[index].properties!.value : variants[index] }
            : variants[index]
          if (layout.required) node.required!.push(layout.key)
        })
        if (group.key === 'hasMember') node.anyOf = layouts.map(layout => ({
          required: [layout.key],
          ...(layout.repeatable ? { properties: { [layout.key]: { minItems: 1 } } } : {}),
        }))
        if (group.key === 'additionalProperty') {
          for (const key of ['allOf', 'anyOf', 'dependentRequired']) delete node[key]
          Object.assign(node, node['x-property-input-constraints'])
          delete node['x-property-input-constraints']
        }
        delete node[group.annotation]
      }
    }
    for (const input of resultInputs(node)) {
      if (node.properties?.[input.key]) throw new Error(`Duplicate shared result input ${input.key}.`)
      node.properties ??= {}
      node.properties[input.key] = input.schema
      if (input.required) node.required = [...new Set([...(node.required ?? []), input.key])]
    }
    delete node['x-result-inputs']
    for (const child of Object.values(node.properties ?? {})) visit(schemaObject(child))
    if (node.items) visit(schemaObject(node.items))
  }
  visit(node)
  return node
}

export function matchingMemberVariant(node: JsonSchemaObject, value: unknown): JsonSchemaObject | undefined {
  if (!Array.isArray(node.oneOf)) return node
  if (!object(value)) return undefined
  const candidates = node.oneOf.map(schemaObject).filter(variant => {
    const key = memberDiscriminator(variant)
    const observed = key && variant.properties?.[key]
    if (!key || !observed) return false
    const discriminator = schemaObject(observed)
    return discriminator.const !== undefined ? discriminator.const === value[key]
      : discriminator.enum?.includes(value[key])
  })
  return candidates.length === 1 ? candidates[0] : undefined
}

export function selectMemberVariant(node: JsonSchemaObject, value: unknown): JsonSchemaObject {
  const variant = matchingMemberVariant(node, value)
  if (variant) return variant
  if (!object(value)) throw new Error('An observation member must be an object.')
  throw new Error(`Unknown or ambiguous observedProperty/propertyID/@type: ${String(value.observedProperty ?? value.propertyID ?? value['@type'])}.`)
}

export function transformMemberData(schema: JsonSchemaObject, data: unknown, direction: 'canonical' | 'presentation'): unknown {
  const sharedValue = (node: JsonSchemaObject, value: unknown, source: string): unknown => {
    const matches: unknown[] = []
    const scan = (node: JsonSchemaObject, value: unknown): void => {
      if (node['x-source-concept'] === source || node['x-derived-from-source'] === source) {
        if (value !== undefined) matches.push(value)
        return
      }
      if (Array.isArray(value) && node.type === 'array') {
        for (const item of value) scan(selectMemberVariant(schemaObject(node.items), item), item)
      } else if (object(value)) {
        for (const [key, child] of Object.entries(node.properties ?? {})) scan(schemaObject(child), value[key])
      }
    }
    scan(node, value)
    if (matches.some(value => !equalJsonValues(value, matches[0]))) {
      throw new Error(`Conflicting shared result values for ${source}.`)
    }
    return matches[0]
  }
  const visit = (node: JsonSchemaObject, value: unknown, inherited = new Map<string, unknown>()): unknown => {
    if (node.type === 'array' && Array.isArray(value)) return value.map(item => visit(schemaObject(node.items), item, inherited))
    if (!object(value)) return value
    const output = { ...value }
    const shared = new Map(inherited)
    for (const input of resultInputs(node)) {
      const selected = direction === 'canonical' ? value[input.key] : sharedValue(node, value, input.source)
      shared.set(input.source, selected)
      if (direction === 'canonical') delete output[input.key]
      else if (selected !== undefined) output[input.key] = structuredClone(selected)
    }
    const grouped = groups.filter(group => readLayouts(node, group.annotation).length)
    for (const group of grouped) {
      const layouts = readLayouts(node, group.annotation)
      const variants = relationVariants(node, group.key)
      if (direction === 'canonical') {
        const members: unknown[] = []
        layouts.forEach((layout, index) => {
          if (!Object.hasOwn(value, layout.key)) return
          const items = layout.repeatable ? value[layout.key] : [value[layout.key]]
          if (!Array.isArray(items)) throw new Error(`Expected member array at ${layout.key}.`)
          members.push(...items.map(item => visit(variants[index], layout.unwrapValue
            ? { propertyID: schemaObject(variants[index].properties!.propertyID).const, value: item } : item, shared)))
          delete output[layout.key]
        })
        if (members.length || Object.hasOwn(value, group.key)) output[group.key] = members
      } else {
        delete output[group.key]
        const members = value[group.key]
        if (members !== undefined) {
          if (!Array.isArray(members)) throw new Error(`${group.key} must be an array.`)
          for (const item of members) {
            const variant = selectMemberVariant(schemaObject(schemaObject(node.properties![group.key]).items), item)
            const index = variants.indexOf(variant)
            const layout = layouts[index]
            const converted = visit(variant, item, shared)
            const child = layout.unwrapValue && object(converted) ? converted.value : converted
            if (layout.repeatable) {
              const entries = output[layout.key] ?? []
              if (!Array.isArray(entries)) throw new Error('Conflicting member representation.')
              entries.push(child)
              output[layout.key] = entries
            } else {
              if (Object.hasOwn(output, layout.key)) throw new Error(`Duplicate singleton ${layout.key}.`)
              output[layout.key] = child
            }
          }
        }
      }
    }
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      if (grouped.some(group => key === group.key)) continue
      const field = schemaObject(child)
      const source = field['x-source-concept'] ?? field['x-derived-from-source']
      if (typeof source === 'string' && shared.has(source)) {
        if (direction === 'presentation') delete output[key]
        else {
          const selected = shared.get(source)
          if (selected !== undefined) output[key] = structuredClone(selected)
          else delete output[key]
        }
      } else if (Object.hasOwn(value, key)) output[key] = visit(field, value[key], shared)
    }
    return output
  }
  return visit(schema, data)
}

function resultTargetPath(node: JsonSchemaObject, source: string, value?: unknown, concrete = false): (string | number)[] | undefined {
  const grouped = groups.filter(group => readLayouts(node, group.annotation).length)
  for (const group of grouped) {
    const variants = relationVariants(node, group.key)
    for (const [index, layout] of readLayouts(node, group.annotation).entries()) {
      const current = object(value) ? value[layout.key] : undefined
      if (concrete && current === undefined) continue
      if (layout.repeatable && concrete) {
        if (!Array.isArray(current)) throw new Error('Invalid shared result member array.')
        for (const [item, data] of current.entries()) {
          const found = resultTargetPath(variants[index], source, data, true)
          if (found) return [layout.key, item, ...found]
        }
      } else {
        const found = resultTargetPath(variants[index], source, current, concrete)
        if (found) return [layout.key, ...found]
      }
    }
  }
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    if (grouped.some(group => key === group.key)) continue
    const field = schemaObject(child)
    if (field['x-source-concept'] === source || field['x-derived-from-source'] === source) return [key]
    const current = object(value) ? value[key] : undefined
    if (concrete && current === undefined) continue
    const found = resultTargetPath(field, source, current, concrete)
    if (found) return [key, ...found]
  }
  return undefined
}

export function canonicalDataPath(schema: JsonSchemaObject, data: unknown, path: (string | number)[]): (string | number)[] {
  const walk = (node: JsonSchemaObject, value: unknown, remaining: (string | number)[]): (string | number)[] => {
    if (!remaining.length) return []
    const [key, ...rest] = remaining
    if (node.type === 'array') {
      if (typeof key !== 'number' || !Array.isArray(value)) throw new Error('Invalid presentation array path.')
      return [key, ...walk(schemaObject(node.items), value[key], rest)]
    }
    const input = resultInputs(node).find(input => input.key === key)
    if (input) {
      const target = resultTargetPath(node, input.source, value, true)
      if (!target) throw new Error(`No reported result for shared input ${input.source}.`)
      return walk(node, value, [...target, ...rest])
    }
    for (const group of groups) {
      const layouts = readLayouts(node, group.annotation)
      const index = layouts.findIndex(layout => layout.key === key)
      if (index >= 0 && object(value)) {
        const layout = layouts[index]
        const offset = layouts.slice(0, index).reduce((total, entry) => {
          const items = value[entry.key]
          return total + (entry.repeatable ? Array.isArray(items) ? items.length : 0 : Object.hasOwn(value, entry.key) ? 1 : 0)
        }, 0)
        const variant = relationVariants(node, group.key)[index]
        const items = value[key]
        if (layout.repeatable) {
          const [item, ...tail] = rest
          if (typeof item !== 'number' || !Array.isArray(items)) throw new Error('Invalid repeated member path.')
          return [group.key, offset + item, ...(layout.unwrapValue ? ['value', ...tail] : walk(variant, items[item], tail))]
        }
        return [group.key, offset, ...walk(variant, items, rest)]
      }
    }
    return [key, ...walk(schemaObject(node.properties?.[key]), object(value) ? value[key] : undefined, rest)]
  }
  return walk(schema, data, path)
}

export function canonicalRecordPath(schema: JsonSchemaObject, path: string[]): string[] {
  if (!path.length) return []
  const [key, ...rest] = path
  for (const group of groups) {
    const index = readLayouts(schema, group.annotation).findIndex(layout => layout.key === key)
    if (index >= 0) return [group.key, ...canonicalRecordPath(relationVariants(schema, group.key)[index], rest)]
  }
  return [key, ...canonicalRecordPath(schemaObject(schema.properties?.[key]), rest)]
}

export function presentationDataPath(schema: JsonSchemaObject, data: unknown, path: (string | number)[]): (string | number)[] {
  const sourceTail = (node: JsonSchemaObject, value: unknown, path: (string | number)[], source: string): (string | number)[] | undefined => {
    if (node['x-source-concept'] === source || node['x-derived-from-source'] === source) return path
    const [key, ...rest] = path
    if (key === undefined) return undefined
    if (node.type === 'array' && typeof key === 'number' && Array.isArray(value)) {
      return sourceTail(selectMemberVariant(schemaObject(node.items), value[key]), value[key], rest, source)
    }
    const child = node.properties?.[key]
    return child ? sourceTail(schemaObject(child), object(value) ? value[key] : undefined, rest, source) : undefined
  }
  const walk = (node: JsonSchemaObject, value: unknown, remaining: (string | number)[]): (string | number)[] => {
    if (!remaining.length) return []
    const [key, ...rest] = remaining
    if (node.type === 'array' && typeof key === 'number' && Array.isArray(value)) {
      return [key, ...walk(schemaObject(node.items), value[key], rest)]
    }
    for (const input of resultInputs(node)) {
      const tail = sourceTail(node, value, remaining, input.source)
      if (tail) return [input.key, ...tail]
    }
    for (const group of groups) {
      const layouts = readLayouts(node, group.annotation)
      const members = object(value) ? value[group.key] : undefined
      if (layouts.length && key === group.key && Array.isArray(members)) {
        const [index, ...tail] = rest
        if (typeof index !== 'number' || !members[index]) return remaining
        const union = schemaObject(schemaObject(node.properties![group.key]).items)
        const variant = selectMemberVariant(union, members[index])
        const layout = layouts[relationVariants(node, group.key).indexOf(variant)]
        const itemIndex = members.slice(0, index).filter(item => selectMemberVariant(union, item) === variant).length
        return [
          layout.key, ...(layout.repeatable ? [itemIndex] : []),
          ...(layout.unwrapValue ? tail.filter((key, index) => index !== 0 || key !== 'value') : walk(variant, members[index], tail)),
        ]
      }
    }
    const child = node.properties?.[key]
    return child ? [key, ...walk(schemaObject(child), object(value) ? value[key] : undefined, rest)] : remaining
  }
  return walk(schema, data, path)
}

/** Predicate arrays use a discriminator filter instead of a fixed item index. */
export function canonicalColumnPath(schema: JsonSchemaObject, path: string[]): string {
  const walk = (node: JsonSchemaObject, remaining: string[]): string => {
    if (!remaining.length) return ''
    const [key, ...rest] = remaining
    const input = resultInputs(node).find(input => input.key === key)
    if (input) {
      const target = resultTargetPath(node, input.source)
      if (!target || target.at(-2) !== 'hasResult' || typeof target.at(-1) !== 'string') {
        throw new Error(`Missing result column for ${input.source}.`)
      }
      return `..["hasResult"][${JSON.stringify(target.at(-1))}]${walk(input.schema, rest)}`
    }
    for (const group of groups) {
      const layouts = readLayouts(node, group.annotation)
      const index = layouts.findIndex(layout => layout.key === key)
      if (index >= 0) {
        const variant = relationVariants(node, group.key)[index]
        const key = memberDiscriminator(variant)!
        const discriminator = schemaObject(variant.properties![key])
        const accessor = key === '@type' ? '@["@type"]' : `@.${key}`
        const test = discriminator.const !== undefined
          ? `${accessor} == ${JSON.stringify(discriminator.const)}`
          : (discriminator.enum ?? []).map(value => `${accessor} == ${JSON.stringify(value)}`).join(' || ')
        return `[${JSON.stringify(group.key)}][?(${test})]${layouts[index].unwrapValue ? '["value"]' : ''}${walk(variant, rest)}`
      }
    }
    return `[${JSON.stringify(key)}]${walk(schemaObject(node.properties?.[key]), rest)}`
  }
  return '$' + walk(schema, path)
}
