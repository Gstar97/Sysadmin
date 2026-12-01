/**
 * Trivy: analiza imágenes (las del equipo o las del registro) y muestra las vulnerabilidades de
 * sus paquetes y los secretos que quedaron en sus archivos. Se instala desde el repositorio de
 * Aqua Security. Sirve para frenar un pipeline con --exit-code y --severity.
 */
import { register } from './shell'
import { ROOT_CRED } from './vfs'
import { REPO_GATES } from './commands/pkg'
import { ROCKY_PACKAGES, UBUNTU_PACKAGES } from './packages'
import { INTERNET_FILES } from './http'
import { dockerState, findLocal, fromCatalog, normRef } from './docker'
import type { LocalImage } from './dockerboot'
import { displayRepo, findImage, parseRef, type Vuln } from '../containers/images'

export const TRIVY_VERSION = '0.67.2'

for (const cat of [ROCKY_PACKAGES, UBUNTU_PACKAGES]) cat['trivy'] = { summary: 'A Fast Vulnerability Scanner for Containers', version: TRIVY_VERSION, commands: ['trivy'] }
REPO_GATES['trivy'] = {
  repo: 'trivy',
  ok: (sys) => {
    const dir = sys.distro === 'rocky' ? '/etc/yum.repos.d' : '/etc/apt/sources.list.d'
    try {
      return sys.vfs.readdir(dir, ROOT_CRED).some((f) => /aquasecurity\.github\.io\/trivy-repo|get\.trivy\.dev/.test(sys.vfs.readFile(`${dir}/${f}`, ROOT_CRED)))
    } catch {
      return false
    }
  },
}
INTERNET_FILES['https://aquasecurity.github.io/trivy-repo/deb/public.key'] = '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nmQGNBGPaoWwBDADMrWDZCeZvKAUYf3kL1EjvNCMhV9E9PfKbW7d5ZaQ3y5V1aR6c\n=Tr1v\n-----END PGP PUBLIC KEY BLOCK-----\n'
INTERNET_FILES['https://aquasecurity.github.io/trivy-repo/rpm/public.key'] = INTERNET_FILES['https://aquasecurity.github.io/trivy-repo/deb/public.key']

const SEVERITIES = ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const

/** Secretos que reconoce Trivy en los archivos de la imagen. */
const SECRET_RULES: { id: string; title: string; severity: Vuln['severity']; re: RegExp }[] = [
  { id: 'private-key', title: 'Asymmetric Private Key', severity: 'HIGH', re: /-----BEGIN (RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/ },
  { id: 'aws-access-key-id', title: 'AWS Access Key ID', severity: 'CRITICAL', re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'github-pat', title: 'GitHub Personal Access Token', severity: 'CRITICAL', re: /\bghp_[A-Za-z0-9]{36}\b/ },
  { id: 'slack-access-token', title: 'Slack token', severity: 'HIGH', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
]

function boxTable(rows: string[][]): string {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)) + 2)
  const line = (l: string, m: string, r: string) => l + w.map((x) => '─'.repeat(x)).join(m) + r
  const cell = (s: string, i: number, center: boolean) => (center ? s.padStart(Math.floor((w[i] - 2 + s.length) / 2)).padEnd(w[i] - 2) : s.padEnd(w[i] - 2))
  const out = [line('┌', '┬', '┐'), '│' + rows[0].map((c, i) => ` ${cell(c, i, true)} `).join('│') + '│', line('├', '┼', '┤')]
  rows.slice(1).forEach((r) => out.push('│' + r.map((c, i) => ` ${cell(c, i, false)} `).join('│') + '│'))
  out.push(line('└', '┴', '┘'))
  return out.join('\n') + '\n'
}

register('trivy', {
  usage: 'trivy image [--severity HIGH,CRITICAL] [--ignore-unfixed] [--exit-code 1] [--format table|json] [--scanners vuln,secret] IMAGEN',
  path: '/usr/bin',
  run(ctx) {
    const a = ctx.args
    if (a[0] === '--version' || a[0] === 'version' || a[0] === '-v') {
      ctx.out(`Version: ${TRIVY_VERSION}\n`)
      return 0
    }
    if (a[0] !== 'image' && a[0] !== 'i') {
      ctx.err(`[simulador] En el laboratorio, trivy analiza imágenes: trivy image IMAGEN.\n`)
      return 1
    }
    const opt = (n: string, short?: string) => {
      const i = a.findIndex((x) => x === n || (short && x === short))
      if (i >= 0) return a[i + 1]
      return a.find((x) => x.startsWith(`${n}=`))?.slice(n.length + 1)
    }
    const withVal = new Set(['--severity', '-s', '--exit-code', '--format', '-f', '--scanners', '--output', '-o', '--timeout', '--cache-dir', '--ignorefile', '--pkg-types'])
    let ref: string | undefined
    for (let i = 1; i < a.length; i++) {
      if (withVal.has(a[i])) {
        i++
        continue
      }
      if (!a[i].startsWith('-')) ref = a[i]
    }
    if (!ref) {
      ctx.err('FATAL\tFatal error\trun error: init error: image scan error: requires at least 1 argument\n')
      return 1
    }
    const sevs = (opt('--severity', '-s') ?? SEVERITIES.join(',')).split(',').map((s) => s.trim().toUpperCase())
    const exitCode = Number(opt('--exit-code') ?? 0)
    const fmt = opt('--format', '-f') ?? 'table'
    const scanners = (opt('--scanners') ?? 'vuln,secret').split(',')
    const unfixed = a.includes('--ignore-unfixed')
    const quiet = a.includes('-q') || a.includes('--quiet')
    const sys = ctx.sys
    const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z')
    const log = (msg: string) => {
      if (!quiet) ctx.err(`${now}\tINFO\t${msg}\n`)
    }
    // La imagen: la del equipo (si hay Docker) o la del registro.
    const st = sys.installed.has('docker-ce') ? dockerState(sys) : undefined
    let img: LocalImage | undefined = st ? findLocal(st, ref) : undefined
    if (!img) {
      const r = parseRef(ref)
      const spec = r ? findImage(r) : undefined
      if (!spec || !sys.internet) {
        ctx.err(`${now}\tFATAL\tFatal error\trun error: image scan error: scan error: unable to initialize a scan service: unable to initialize an image scan service: unable to find the specified image "${ref}" in ["docker" "containerd" "podman" "remote"]: 4 errors occurred:\n\t* docker error: unable to inspect the image (${ref}): Error response from daemon: No such image: ${normRef(ref) ?? ref}\n\t* remote error: GET https://index.docker.io/v2/${r?.path ?? ref}/manifests/${r?.tag ?? 'latest'}: MANIFEST_UNKNOWN: manifest unknown\n`)
        return 1
      }
      img = fromCatalog(spec, r!.tag, displayRepo(r!))
    }
    if (!img) return 1
    if (!sys.vfs.exists(`${ctx.sh.home}/.cache/trivy/db/trivy.db`)) {
      log('[vulndb] Need to update DB')
      log('[vulndb] Downloading vulnerability DB...')
      log('[vulndb] Downloading artifact...\trepo="mirror.gcr.io/aquasec/trivy-db:2"')
      try {
        sys.vfs.mkdirp(`${ctx.sh.home}/.cache/trivy/db`, ctx.sh.cred)
        sys.vfs.writeFile(`${ctx.sh.home}/.cache/trivy/db/trivy.db`, '', ctx.sh.cred)
        sys.vfs.stat(`${ctx.sh.home}/.cache/trivy/db/trivy.db`, ctx.sh.cred).size = 812_000_000
      } catch {
        // sin permiso en el home: igual analiza
      }
      log('[vulndb] Artifact successfully downloaded\trepo="mirror.gcr.io/aquasec/trivy-db:2"')
    }
    if (scanners.includes('vuln')) log('[vuln] Vulnerability scanning is enabled')
    if (scanners.includes('secret')) log('[secret] Secret scanning is enabled')
    if (scanners.includes('secret')) log('[secret] If your scanning is slow, please try \'--scanners vuln\' to disable secret scanning')
    const osName = img.os === 'alpine' ? 'alpine' : img.os === 'ubuntu' ? 'ubuntu' : img.os === 'distroless' || img.os === 'scratch' ? '' : 'debian'
    if (osName) log(`Detected OS\tfamily="${osName}" version="${img.osVersion}"`)
    else log('Detected OS\tfamily="none"')
    const target = `${ref} (${osName ? `${osName} ${img.osVersion}` : 'none'})`
    let vulns = scanners.includes('vuln') ? img.vulns.filter((v) => sevs.includes(v.severity)) : []
    if (unfixed) vulns = vulns.filter((v) => v.status === 'fixed')
    const secrets: { path: string; rule: (typeof SECRET_RULES)[number]; line: number; text: string }[] = []
    if (scanners.includes('secret')) {
      for (const [path, f] of Object.entries(img.files)) {
        if (f.type === 'dir' || f.content.startsWith('\x7fELF')) continue
        f.content.split('\n').forEach((l, i) => {
          for (const rule of SECRET_RULES) if (rule.re.test(l) && sevs.includes(rule.severity)) secrets.push({ path, rule, line: i + 1, text: l })
        })
      }
    }
    if (osName) log(`[${osName}] Detecting vulnerabilities...\tos_version="${img.osVersion.split('.')[0]}" pkg_num=${img.os === 'alpine' ? 16 + img.commands.length / 4 : 88 + Math.round(img.sizeMb / 4)}`)
    log('Number of language-specific files\tnum=' + (Object.keys(img.files).some((p) => /site-packages\/.*dist-info/.test(p)) ? 1 : 0))
    const counts = Object.fromEntries(SEVERITIES.map((s) => [s, vulns.filter((v) => v.severity === s).length]))
    if (fmt === 'json') {
      ctx.out(JSON.stringify({ SchemaVersion: 2, ArtifactName: ref, ArtifactType: 'container_image', Metadata: { OS: { Family: osName, Name: img.osVersion }, ImageID: img.id, RepoTags: img.refs }, Results: [{ Target: target, Class: 'os-pkgs', Type: osName, Vulnerabilities: vulns.map((v) => ({ VulnerabilityID: v.id, PkgName: v.pkg, InstalledVersion: v.installed, FixedVersion: v.fixed ?? '', Status: v.status, Severity: v.severity, Title: v.title })) }, ...(secrets.length ? [{ Target: secrets[0].path.slice(1), Class: 'secret', Secrets: secrets.map((s) => ({ RuleID: s.rule.id, Category: 'secret', Severity: s.rule.severity, Title: s.rule.title, StartLine: s.line, EndLine: s.line })) }] : [])] }, null, 2) + '\n')
    } else {
      let out = '\nReport Summary\n\n'
      const rows = [['Target', 'Type', 'Vulnerabilities', 'Secrets'], [target, osName || '-', scanners.includes('vuln') ? String(vulns.length) : '-', '-']]
      for (const p of [...new Set(secrets.map((s) => s.path))]) rows.push([p.slice(1), 'text', '-', String(secrets.filter((s) => s.path === p).length)])
      out += boxTable(rows)
      out += "Legend:\n- '-': Not scanned\n- '0': Clean (no security findings detected)\n\n"
      if (scanners.includes('vuln')) {
        out += `\n${target}\n${'='.repeat(target.length)}\nTotal: ${vulns.length} (${SEVERITIES.filter((s) => sevs.includes(s)).map((s) => `${s}: ${counts[s]}`).join(', ')})\n\n`
        if (vulns.length) {
          const sorted = [...vulns].sort((x, y) => x.pkg.localeCompare(y.pkg) || SEVERITIES.indexOf(y.severity) - SEVERITIES.indexOf(x.severity))
          out += boxTable([['Library', 'Vulnerability', 'Severity', 'Status', 'Installed Version', 'Fixed Version', 'Title'], ...sorted.map((v) => [v.pkg, v.id, v.severity, v.status, v.installed, v.fixed ?? '', v.title.length > 50 ? v.title.slice(0, 49) + '…\n' : v.title].map((x) => x.replace('\n', '')))])
        }
      }
      for (const p of [...new Set(secrets.map((s) => s.path))]) {
        const list = secrets.filter((s) => s.path === p)
        out += `\n${p} (secrets)\n${'='.repeat(p.length + 10)}\nTotal: ${list.length} (${SEVERITIES.filter((s) => sevs.includes(s)).map((s) => `${s}: ${list.filter((x) => x.rule.severity === s).length}`).join(', ')})\n\n`
        for (const s of list) out += `${s.rule.severity}: ${s.rule.title} (${s.rule.id})\n${'═'.repeat(60)}\n${s.rule.title}\n${'─'.repeat(60)}\n ${p.slice(1)}:${s.line}\n${'─'.repeat(60)}\n ${String(s.line).padStart(3)} [ ${s.text.replace(/[A-Za-z0-9/+=]{8,}/g, (m) => '*'.repeat(m.length))}\n${'─'.repeat(60)}\n\n`
      }
      ctx.out(out)
    }
    return exitCode && (vulns.length || secrets.length) ? exitCode : 0
  },
})
