#!/usr/bin/env node
// Keeps the release honest. Four uses:
//   node scripts/check-release.mjs                 in npm run lint: the two version numbers agree, the CHANGELOG has an entry for that
//                                                  version, the Python commands point at real code, the wheel's page folder exists
//   node scripts/check-release.mjs --release vX.Y.Z  what .github/workflows/release.yml runs first: the tag is that version, its CHANGELOG
//                                                  entry has a date, and no text a visitor reads still holds the CONTACT_EMAIL placeholder
//   node scripts/check-release.mjs --notes         prints the CHANGELOG entry of the current version (the text of the GitHub release)
//   node scripts/check-release.mjs --pypi-readme <commit>  prints the README with its relative links pointed at GitHub at that commit
//                                                  (release.yml packs it into the wheel, whose README is the page PyPI shows)
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (p) => readFileSync(join(root, p), 'utf8')

/** The version in pyproject.toml's [project] table, or null. */
export function pyprojectVersion(text) {
  const project = text.split(/^\[project\]\s*$/m)[1]?.split(/^\[/m)[0] ?? ''
  return /^version\s*=\s*"([^"]+)"/m.exec(project)?.[1] ?? null
}

/** The name in pyproject.toml's [project] table, or null. */
export function pyprojectName(text) {
  const project = text.split(/^\[project\]\s*$/m)[1]?.split(/^\[/m)[0] ?? ''
  return /^name\s*=\s*"([^"]+)"/m.exec(project)?.[1] ?? null
}

/**
 * The wheel links in a text: [version in the tag, version in the file] for each release link to a roco_telemetry wheel, and how
 * many places still use the name before PyPI (a roco-x.y.z or roco-*.whl wheel, or the pipx environment `roco`).
 */
export function wheelLinks(text) {
  return {
    links: [...text.matchAll(/releases\/download\/v([\d.]+)\/roco_telemetry-([\d.]+)-py3-none-any\.whl/g)].map((m) => [m[1], m[2]]),
    old: [...text.matchAll(/\broco-(?:\d[\d.]*|\*)-py3-none-any\.whl|\broco-\*\.whl|\broco-\d[\d.]*-py3|pipx (?:inject|runpip|uninstall) roco(?=\s|$)(?! first)/gm)].length,
  }
}

/** What is wrong with release.yml's job pypi: an empty list when it uploads only on a pushed tag, through the environment pypi. */
export function pypiJobProblems(yml) {
  const job = /^ {2}pypi:\n((?: {4}.*\n|[ \t]*\n)*)/m.exec(yml)?.[1]
  if (!job) return ['release.yml has no job pypi']
  const problems = []
  const perms = /^ {4}permissions:\n((?: {6}.*\n)*)/m.exec(job)?.[1] ?? ''
  if (!/^ {4}needs: release$/m.test(job)) problems.push('it does not wait for the job release')
  if (!/^ {4}if: github\.event_name == 'push'$/m.test(job)) problems.push("it does not run on a pushed tag only (if: github.event_name == 'push')")
  if (!/^ {4}environment:(?: pypi$|\n {6}name: pypi$)/m.test(job)) problems.push('it does not run in the environment pypi')
  if (!/^ {6}id-token: write\b/m.test(perms) || perms.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).length !== 1)
    problems.push('its permissions are not id-token: write alone')
  if (!/uses: pypa\/gh-action-pypi-publish@[0-9a-f]{40}\b/.test(job)) problems.push('it does not use pypa/gh-action-pypi-publish pinned to a commit')
  if (!/^ {10}packages-dir: dist-py\/?$/m.test(job)) problems.push('it does not upload dist-py/')
  if (/\bpassword:|secrets\./.test(job)) problems.push('it uses a password or a secret (trusted publishing needs none)')
  return problems
}

/** The retention-days of release.yml's step that keeps the wheel for the job pypi, or null. A re-run of the job pypi after the
 * artifact expires has no wheel to upload, so it must outlive a failed upload by days, not hours. */
export function wheelRetentionDays(yml) {
  const step = /uses: actions\/upload-artifact@[^\n]*\n((?: {8,}.*\n)*)/.exec(yml)?.[1] ?? ''
  if (!/^ {10}path: dist-py\/\*\.whl$/m.test(step)) return null
  const days = /^ {10}retention-days: (\d+)\s*$/m.exec(step)?.[1]
  return days === undefined ? null : Number(days)
}

const absolute = (url) => /^[a-z][a-z0-9+.-]*:|^\/\//i.test(url)

/**
 * The README as PyPI shows it, which has none of the repository's files: each relative image becomes the file on
 * raw.githubusercontent.com at `ref` (it answers with the image type), each relative link the file on GitHub at `ref`, and each
 * #anchor that heading of the README there. Absolute links and mailto: stay as they are.
 */
export function pypiReadme(md, ref) {
  const page = `https://github.com/orvane-sys/ROCO/blob/${ref}/`
  const raw = `https://raw.githubusercontent.com/orvane-sys/ROCO/${ref}/`
  const to = (base, url) => (absolute(url) ? url : url.startsWith('#') ? `${page}README.md${url}` : base + url.replace(/^\.\//, ''))
  return md
    // images first, so a relative image inside a link is already absolute when the links are rewritten
    .replace(/!\[([^\]]*)\]\((\s*)([^)\s]+)/g, (_, alt, sp, url) => `![${alt}](${sp}${to(raw, url)}`)
    .replace(/\b(src|srcset)="([^"]+)"/g, (_, a, url) => `${a}="${to(raw, url)}"`)
    .replace(/\]\((\s*)([^)\s]+)/g, (_, sp, url) => `](${sp}${to(page, url)}`)
    .replace(/\bhref="([^"]+)"/g, (_, url) => `href="${to(page, url)}"`)
}

/** The links and images in a Markdown text that are still relative (PyPI would show them broken). */
export function relativeLinks(md) {
  return [...md.matchAll(/\]\(\s*([^)\s]+)|\b(?:src|srcset|href)="([^"]+)"|^\s*\[[^\]]+\]:\s*(\S+)/gm)].map((m) => m[1] ?? m[2] ?? m[3]).filter((u) => !absolute(u))
}

/** The CHANGELOG entry for a version: its heading text after the version, and its body. null when there is none. */
export function changelogEntry(text, version) {
  const heading = new RegExp(`^## \\[${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\](.*)$`, 'm')
  const m = heading.exec(text)
  if (!m) return null
  const rest = text.slice(m.index + m[0].length)
  const end = rest.search(/^## \[/m)
  return { heading: m[1].trim(), body: (end < 0 ? rest : rest.slice(0, end)).trim() }
}

/** A dated entry reads "- 2026-11-20"; "- Unreleased" or no date is not releasable. */
export const hasDate = (heading) => /^-\s*\d{4}-\d{2}-\d{2}$/.test(heading)

/** True when a text still holds the placeholder for the project's contact address. */
export const hasPlaceholder = (text) => /CONTACT_EMAIL/.test(text)

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  const pkg = JSON.parse(read('package.json'))
  const py = read('pyproject.toml')
  const log = read('CHANGELOG.md')
  const version = pkg.version

  if (args.includes('--notes')) {
    const e = changelogEntry(log, version)
    if (!e) {
      console.error(`CHANGELOG.md has no entry for ${version}`)
      process.exit(1)
    }
    console.log(e.body)
    process.exit(0)
  }

  const r = args.indexOf('--pypi-readme')
  if (r >= 0) {
    const ref = args[r + 1] ?? ''
    if (!/^[0-9a-f]{40}$/.test(ref)) {
      console.error(`--pypi-readme takes the commit the links point at, 40 hex digits (is "${ref}")`)
      process.exit(1)
    }
    const out = pypiReadme(read('README.md'), ref)
    const left = relativeLinks(out)
    if (left.length) {
      console.error(`the README for PyPI still has relative links: ${left.join(', ')}`)
      process.exit(1)
    }
    process.stdout.write(out)
    process.exit(0)
  }

  let failed = 0
  let passed = 0
  const check = (ok, what) => {
    if (ok) passed++
    else {
      failed++
      console.error('FAIL: ' + what)
    }
  }

  // the helpers, on small texts, so a wrong regular expression shows up here and not on release day
  check(pyprojectVersion('[build-system]\nrequires = []\n\n[project]\nname = "x"\nversion = "1.2.3" # c\n\n[tool.x]\nversion = "9"\n') === '1.2.3', 'self-test: reads the version of the [project] table')
  const sample = '# Changelog\n\n## [1.0.0] - 2026-01-02\n\nfirst\n\n### Added\n- a\n\n## [0.9.0] - Unreleased\n\nold\n'
  check(changelogEntry(sample, '1.0.0')?.body.startsWith('first') && !changelogEntry(sample, '1.0.0')?.body.includes('old'), 'self-test: an entry ends at the next one')
  check(changelogEntry(sample, '1.0')=== null && changelogEntry(sample, '2.0.0') === null, 'self-test: only the exact version matches')
  check(changelogEntry(sample, '1.0.0+') === null && changelogEntry(sample, '1.0.0|0.9.0') === null && changelogEntry(sample, '1.(0') === null && changelogEntry('## [1.0.0+b] - 2026-01-02\n\nbuild\n', '1.0.0+b')?.body === 'build', 'self-test: a version is matched as plain text, not as a pattern')
  check(hasDate('- 2026-01-02') && !hasDate('- Unreleased') && !hasDate(''), 'self-test: a date is told from "Unreleased"')
  check(hasPlaceholder('write to **CONTACT_EMAIL**.') && !hasPlaceholder('write to a@b.org'), 'self-test: the placeholder is found')
  check(pyprojectName('[project]\nname = "a-b"\nversion = "1"\n\n[tool.x]\nname = "c"\n') === 'a-b' && pyprojectName('[tool.x]\nname = "c"\n') === null, 'self-test: reads the name of the [project] table')
  const okReadme = 'pipx install roco-telemetry\npipx inject roco-telemetry x\nreleases/download/v1.2.3/roco_telemetry-1.2.3-py3-none-any.whl\ngh attestation verify roco_telemetry-*.whl\nIf you had 0.1.x: run `pipx uninstall roco` first.\n'
  check(JSON.stringify(wheelLinks(okReadme)) === '{"links":[["1.2.3","1.2.3"]],"old":0}', `self-test: reads the wheel links (${JSON.stringify(wheelLinks(okReadme))})`)
  check(['releases/download/v1.2.3/roco-1.2.3-py3-none-any.whl', 'pipx install ./roco-*.whl', 'pipx inject roco cyclonedds', 'pipx runpip roco install -e x', 'ls dist-py/roco-*.whl'].every((t) => wheelLinks(t).old === 1),
    'self-test: an old wheel name or the old pipx environment is found')
  const goodJob = `jobs:\n  release:\n    runs-on: x\n\n  pypi:\n    needs: release\n    if: github.event_name == 'push'\n    environment:\n      name: pypi\n      url: https://pypi.org/project/roco-telemetry/\n    permissions:\n      id-token: write # why\n    steps:\n      - uses: pypa/gh-action-pypi-publish@${'a'.repeat(40)} # v1\n        with:\n          packages-dir: dist-py/\n`
  check(pypiJobProblems(goodJob).length === 0, `self-test: a right job pypi passes (${pypiJobProblems(goodJob).join('; ')})`)
  const bad = {
    'no environment': goodJob.replace('    environment:\n      name: pypi\n      url: https://pypi.org/project/roco-telemetry/\n', ''),
    'run by hand too': goodJob.replace("    if: github.event_name == 'push'\n", ''),
    'run on workflow_dispatch': goodJob.replace("github.event_name == 'push'", "github.event_name == 'workflow_dispatch'"),
    'another environment': goodJob.replace('name: pypi', 'name: testpypi'),
    'more permissions': goodJob.replace('      id-token: write # why\n', '      id-token: write # why\n      contents: write\n'),
    'not pinned': goodJob.replace(/@a{40}/, '@release/v1'),
    'a token': goodJob.replace('packages-dir: dist-py/', 'packages-dir: dist-py/\n          password: ${{ secrets.PYPI_TOKEN }}'),
    'no job': goodJob.replace('  pypi:', '  pypy:'),
  }
  for (const [what, yml] of Object.entries(bad)) check(pypiJobProblems(yml).length > 0, `self-test: a job pypi with ${what} fails`)
  const keep = (days) => `      - name: Keep the wheel\n        uses: actions/upload-artifact@${'b'.repeat(40)} # v7\n        with:\n          name: wheel\n          path: dist-py/*.whl\n          retention-days: ${days}\n\n      - name: Next\n        run: x\n`
  check(wheelRetentionDays(keep(14)) === 14 && wheelRetentionDays(keep(1)) === 1 && wheelRetentionDays(keep(14).replace('dist-py/*.whl', 'dist/*.zip')) === null,
    'self-test: reads the retention of the step that keeps the wheel, and only that step')
  check(!(wheelRetentionDays(keep(1)) >= 7), 'self-test: a wheel kept for 1 day fails the 7-day minimum')
  const sha = 'a'.repeat(40)
  const mdIn = '<img src="docs/l.svg" alt="x">\n<source srcset="./docs/d.svg">\n[![b](https://x.org/b.svg)](LICENSE)\n[![r](docs/r.png)](docs/r.png)\n' +
    '| ![a](docs/a.png) |\nsee [the format](docs/f.md#top), [Install](#install), [mail](mailto:someone), [site](https://o.org/p) and <a href="SECURITY.md">s</a>\n'
  const mdOut = `<img src="https://raw.githubusercontent.com/orvane-sys/ROCO/${sha}/docs/l.svg" alt="x">\n<source srcset="https://raw.githubusercontent.com/orvane-sys/ROCO/${sha}/docs/d.svg">\n` +
    `[![b](https://x.org/b.svg)](https://github.com/orvane-sys/ROCO/blob/${sha}/LICENSE)\n[![r](https://raw.githubusercontent.com/orvane-sys/ROCO/${sha}/docs/r.png)](https://github.com/orvane-sys/ROCO/blob/${sha}/docs/r.png)\n` +
    `| ![a](https://raw.githubusercontent.com/orvane-sys/ROCO/${sha}/docs/a.png) |\nsee [the format](https://github.com/orvane-sys/ROCO/blob/${sha}/docs/f.md#top), ` +
    `[Install](https://github.com/orvane-sys/ROCO/blob/${sha}/README.md#install), [mail](mailto:someone), [site](https://o.org/p) and <a href="https://github.com/orvane-sys/ROCO/blob/${sha}/SECURITY.md">s</a>\n`
  check(pypiReadme(mdIn, sha) === mdOut, 'self-test: the README for PyPI points images at raw.githubusercontent.com, links and #anchors at GitHub, and keeps absolute links')
  check(relativeLinks(mdIn).length === 9 && relativeLinks(mdOut).length === 0 && relativeLinks('[a]: docs/x.md\n').length === 1, `self-test: relative links are found (${relativeLinks(mdIn).length} of 9)`)

  check(/^\d+\.\d+\.\d+$/.test(version), `package.json has a plain x.y.z version (${version})`)
  check(pyprojectVersion(py) === version, `pyproject.toml and package.json have the same version (${pyprojectVersion(py)} and ${version})`)
  const entry = changelogEntry(log, version)
  check(entry !== null && entry.body.length > 40, `CHANGELOG.md has an entry for ${version}`)
  check(/\[project\.scripts\][^[]*roco\s*=\s*"roco_launcher:main"[^[]*roco-dds-bridge\s*=\s*"roco_dds_bridge:main"/.test(py), 'pyproject.toml installs the commands roco and roco-dds-bridge')
  check(/^def main\(/m.test(read('scripts/roco_launcher.py')) && /^def main\(/m.test(read('scripts/roco_dds_bridge.py')), 'both commands point at a main() that exists')
  check(/py-modules\s*=\s*\[([^\]]*)\]/.exec(py)?.[1].match(/"([^"]+)"/g)?.every((m) => existsSync(join(root, 'scripts', m.slice(1, -1) + '.py'))), 'every module the wheel lists exists in scripts/')
  check(existsSync(join(root, 'scripts/roco_page/__init__.py')), 'scripts/roco_page/__init__.py exists (the folder the release copies the page into)')
  const readme = wheelLinks(read('README.md'))
  check(readme.links.length > 0 && readme.links.every(([tag, file]) => tag === version && file === version), `the wheel links in the README name ${version}`)
  check(pyprojectName(py) === 'roco-telemetry', `pyproject.toml names the package roco-telemetry, its name on PyPI (is "${pyprojectName(py)}")`)
  check(/^pipx install roco-telemetry$/m.test(read('README.md')), 'the README installs roco-telemetry from PyPI')
  for (const f of ['README.md', 'CONTRIBUTING.md', '.github/workflows/install.yml', '.github/workflows/release.yml'])
    check(wheelLinks(read(f)).old === 0, `${f} no longer names the wheel or the pipx environment roco (it is roco-telemetry)`)
  const dds = /^dds\s*=\s*\[([^\]]*)\]/m.exec(py)?.[1] ?? ''
  check(/cyclonedds/.test(dds) && !/unitree/.test(dds), 'the dds extra names cyclonedds and not unitree_sdk2py (a pip build of that one is broken)')
  const pin = /cyclonedds==([\d.]+)/.exec(dds)?.[1]
  check(pin && read('.github/workflows/ci.yml').includes(`cyclonedds==${pin}`), `the dds extra and CI pin the same cyclonedds (${pin}), the one unitree_sdk2py requires`)
  check(existsSync(join(root, '.github/workflows/release.yml')) && /check-release\.mjs --release/.test(read('.github/workflows/release.yml')), 'release.yml runs this check with --release before it publishes')
  const rel = read('.github/workflows/release.yml')
  const publish = rel.split(/^\s*- name: Publish the release$/m)[1] ?? ''
  check(/uses: actions\/attest@/.test(rel) && /subject-checksums: SHA256SUMS/.test(rel) && /id-token: write/.test(rel) && /attestations: write/.test(rel) && /^\s*if: github\.event_name == 'push'$/m.test(publish.split(/^\s*- /m)[0]) && /gh release create[^]*?\bSHA256SUMS\b[^]*?--verify-tag/.test(publish), 'release.yml attests the files in SHA256SUMS, publishes SHA256SUMS, and publishes only on a pushed tag (a run by hand is a dry run)')
  check(/^on:[^]*?workflow_dispatch:/m.test(rel), 'release.yml can be run by hand as a dry run')
  const pypi = pypiJobProblems(rel)
  check(pypi.length === 0, `release.yml's job pypi uploads only on a pushed tag, in the environment pypi, with trusted publishing (${pypi.join('; ')})`)
  const kept = wheelRetentionDays(rel)
  check(kept !== null && kept >= 7, `release.yml keeps the wheel for the job pypi at least 7 days, so a failed upload can be re-run (retention-days: ${kept})`)
  check(/uses: actions\/upload-artifact@[0-9a-f]{40}\b[^]*?path: dist-py\/\*\.whl/.test(rel) && /uses: actions\/download-artifact@[0-9a-f]{40}\b/.test(rel), 'release.yml hands the wheel it released to the job pypi, with pinned artifact actions')
  const forPypi = relativeLinks(pypiReadme(read('README.md'), sha))
  check(forPypi.length === 0, `the README for PyPI has no relative link left (${forPypi.join(', ')})`)
  check(/- name: .*\n {8}run: \|\n {10}node scripts\/check-release\.mjs --pypi-readme "\$GITHUB_SHA" > "\$RUNNER_TEMP\/README\.md"\n {10}mv "\$RUNNER_TEMP\/README\.md" README\.md\n[^]*?- name: Pack the page into a wheel/.test(rel),
    "release.yml points the README's links at GitHub before it packs the wheel (PyPI shows the README without the repository)")
  check(/sha256sum -c/.test(read('README.md')) && /gh attestation verify .*--repo orvane-sys\/ROCO/.test(read('README.md')), 'the README says how to check a downloaded wheel (SHA256SUMS and the attestation)')

  const i = args.indexOf('--release')
  if (i >= 0) {
    const tag = args[i + 1] ?? ''
    check(tag === `v${version}`, `the tag is v${version} (is "${tag}")`)
    check(entry !== null && hasDate(entry.heading), `the CHANGELOG entry for ${version} has a date, not "Unreleased" (heading says "${entry?.heading ?? ''}")`)
    // the placeholder may sit in any text file a visitor reads: a Markdown file or a GitHub template
    const walk = (dir) =>
      readdirSync(join(root, dir), { withFileTypes: true }).flatMap((d) =>
        d.isDirectory() ? (['node_modules', 'dist', '.git'].includes(d.name) ? [] : walk(join(dir, d.name))) : /\.(md|ya?ml)$/.test(d.name) ? [join(dir, d.name)] : [],
      )
    const files = [...walk('.github'), ...readdirSync(root).filter((f) => /\.md$/.test(f)), ...walk('docs')]
    // only those texts count: this script names the placeholder in order to look for it, so a Markdown or yml file must not
    for (const f of files) check(!hasPlaceholder(read(f)), `${f} no longer holds the CONTACT_EMAIL placeholder`)
  }

  console.log(`check-release: ${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
