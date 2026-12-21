#!/usr/bin/env node
/**
 * check-bundle-secrets.mjs (Issue #2123)
 *
 * Vite inlines every VITE_* variable into the public JavaScript bundle, so a
 * credential exposed through one ends up readable by anyone who loads the
 * dashboard. This check runs after `vite build` and fails if the production
 * output still references a retired build-time credential variable.
 *
 * Run via: npm run build (chained after vite build)
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { join, dirname, extname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const distDir = join(__dirname, '..', 'dist')

// Build-time credential names that must never reach the bundle.
const FORBIDDEN = ['VITE_DASHBOARD_TOKEN']
const SCANNED_EXTENSIONS = new Set(['.js', '.mjs', '.html', '.css', '.json', '.map'])

if (!existsSync(distDir)) {
  console.error(`[check-bundle-secrets] dist/ not found at ${distDir}; run vite build first`)
  process.exit(1)
}

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      yield* walk(full)
    } else if (SCANNED_EXTENSIONS.has(extname(full))) {
      yield full
    }
  }
}

const violations = []
for (const file of walk(distDir)) {
  const content = readFileSync(file, 'utf8')
  for (const name of FORBIDDEN) {
    if (content.includes(name)) violations.push({ file, name })
  }
}

if (violations.length > 0) {
  for (const { file, name } of violations) {
    console.error(`[check-bundle-secrets] ${name} found in ${file}`)
  }
  console.error('[check-bundle-secrets] FAILED — remove build-time credentials from VITE_ variables')
  process.exit(1)
}

console.log('[check-bundle-secrets] OK — no retired credential variables in dist/')
