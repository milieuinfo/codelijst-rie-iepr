import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pocRoot = resolve(__dirname, '..')
const repoRoot = resolve(pocRoot, '../..')

const SRC_PATH = resolve(repoRoot, 'src/main/resources/be/vlaanderen/omgeving/data/id/conceptscheme/rie-iepr/rie-iepr.ttl')
const SRC_JSONLD_PATH = resolve(repoRoot, 'src/main/resources/be/vlaanderen/omgeving/data/id/conceptscheme/rie-iepr/rie-iepr.jsonld')
const DST_DIR = resolve(pocRoot, 'public/resources/be/vlaanderen/omgeving/data/id/conceptscheme/rie-iepr')
const DST_PATH = join(DST_DIR, 'rie-iepr.ttl')
const DST_JSONLD_PATH = join(DST_DIR, 'rie-iepr.jsonld')

// Source file missing? Log warning and exit 0 — don't break dev/build.
if (!existsSync(SRC_PATH) || !existsSync(SRC_JSONLD_PATH)) {
  console.warn('[sync-codelist] Warning: source file not found at', !existsSync(SRC_PATH) ? SRC_PATH : SRC_JSONLD_PATH)
  console.warn('[sync-codelist] Skipping sync — leaving existing destination untouched.')
  process.exit(0)
}

// Ensure destination directory exists.
mkdirSync(DST_DIR, { recursive: true })

copyFileSync(SRC_PATH, DST_PATH)
copyFileSync(SRC_JSONLD_PATH, DST_JSONLD_PATH)
console.log('[sync-codelist] Synced rie-iepr.ttl →', DST_PATH)
console.log('[sync-codelist] Synced rie-iepr.jsonld →', DST_JSONLD_PATH)
