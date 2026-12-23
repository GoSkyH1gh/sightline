import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Make sure the generated fixtures exist before any test runs.
 * Fixtures are synthetic images from scripts/gen_fixtures.py (never personal
 * photos) and live in tests/fixtures/, which is gitignored.
 */
export default async function globalSetup(): Promise<void> {
  const fixturesDir = path.resolve(process.cwd(), 'tests/fixtures')
  if (fs.existsSync(path.join(fixturesDir, 'manifest.json'))) return
  const huge = process.env.UI_FIXTURES_HUGE ? ` --huge ${process.env.UI_FIXTURES_HUGE}` : ''
  const py = process.platform === 'win32' ? 'python' : 'python3'
  try {
    execSync(`${py} ../scripts/gen_fixtures.py --out tests/fixtures${huge}`, { stdio: 'inherit' })
  } catch {
    execSync(`python3 ../scripts/gen_fixtures.py --out tests/fixtures${huge}`, { stdio: 'inherit' })
  }
}
