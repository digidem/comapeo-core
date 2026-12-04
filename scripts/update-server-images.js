#!/usr/bin/env node
// Rewrites test-e2e/server-images.json from the comapeo-cloud releases on
// GitHub: the newest patch release of each minor version, from the oldest
// version already in the file on. Prereleases are left out, because they are
// not deployed on servers people use.
//
// Usage: node scripts/update-server-images.js [--check]
// With --check it changes nothing and exits with 1 if the file is out of date.
// It exits with 2 if it could not list the releases.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const FILE = new URL('../test-e2e/server-images.json', import.meta.url)
const check = process.argv.includes('--check')

/** @type {string[]} */
const current = JSON.parse(fs.readFileSync(FILE, 'utf8'))
const oldest = current[0]
if (!oldest) throw new Error('test-e2e/server-images.json is empty')

/** @type {Map<string, string>} newest version of each major.minor */
const newest = new Map()
/** @type {string[]} */
let released
try {
  released = await stableReleases()
} catch (err) {
  console.error('Could not list the comapeo-cloud releases:', err)
  process.exit(2)
}
for (const version of released) {
  if (compare(version, oldest) < 0) continue
  const minor = version.split('.').slice(0, 2).join('.')
  const seen = newest.get(minor)
  if (!seen || compare(version, seen) > 0) newest.set(minor, version)
}
const updated = [...newest.values()].sort(compare)

if (JSON.stringify(updated) === JSON.stringify(current)) {
  console.log(`Up to date: ${current.join(', ')}`)
} else if (check) {
  console.error(
    [
      'test-e2e/server-images.json is out of date.',
      `  Now:      ${current.join(', ')}`,
      `  Expected: ${updated.join(', ')}`,
      'Run: node scripts/update-server-images.js',
    ].join('\n')
  )
  process.exitCode = 1
} else {
  fs.writeFileSync(FILE, JSON.stringify(updated))
  execFileSync('npx', ['prettier', '--write', fileURLToPath(FILE)])
  console.log(`Updated: ${updated.join(', ')}`)
}

async function stableReleases() {
  /** @type {Record<string, string>} */
  const headers = { accept: 'application/vnd.github+json' }
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  if (token) headers.authorization = `Bearer ${token}`
  /** @type {string[]} */
  const versions = []
  for (let page = 1; ; page++) {
    const res = await fetch(
      `https://api.github.com/repos/digidem/comapeo-cloud/releases?per_page=100&page=${page}`,
      { headers }
    )
    if (!res.ok) throw new Error(`${res.status} listing comapeo-cloud releases`)
    const releases =
      /** @type {Array<{ tag_name: string, draft: boolean, prerelease: boolean }>} */ (
        await res.json()
      )
    for (const { tag_name, draft, prerelease } of releases) {
      const version = tag_name.replace(/^v/, '')
      if (!draft && !prerelease && /^\d+\.\d+\.\d+$/.test(version)) {
        versions.push(version)
      }
    }
    if (releases.length < 100) return versions
  }
}

/**
 * @param {string} a
 * @param {string} b
 */
function compare(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number))
  for (let i = 0; i < 3; i++) {
    const diff = (x?.[i] ?? 0) - (y?.[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}
