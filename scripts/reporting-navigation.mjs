import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const reportingNavigationPath = 'poc/reporting-navigation.json'

export function loadReportingNavigation(root, entries) {
  const groups = JSON.parse(readFileSync(join(root, reportingNavigationPath), 'utf8'))
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) {
    throw new Error(`${reportingNavigationPath}: expected an object of reporting-entry slugs.`)
  }
  const slugs = new Set(entries.map(entry => entry.slug))
  for (const [source, target] of Object.entries(groups)) {
    if (!slugs.has(source) || typeof target !== 'string' || !slugs.has(target) ||
        source === target || Object.hasOwn(groups, target)) {
      throw new Error(`${reportingNavigationPath}: invalid navigation group ${source} -> ${target}.`)
    }
  }
  return groups
}
