/**
 * apk, el gestor de paquetes de Alpine, y los detalles de apt-get adentro de un contenedor: las
 * imágenes vienen sin la lista de paquetes, así que hay que actualizarla antes de instalar (apk add
 * --no-cache la baja en el momento; en Debian hace falta apt-get update en el mismo RUN).
 */
import { register } from './shell'
import { System } from './system'
import { ROOT_CRED } from './vfs'
import { ALPINE_LIBS, ALPINE_PKGS } from '../containers/pkgs'

const BUSYBOX = '1.37.0-r20'

function alpineVersion(sys: System): string {
  try {
    return sys.vfs.readFile('/etc/alpine-release', ROOT_CRED).trim()
  } catch {
    return '3.24.1'
  }
}

function indexUrls(sys: System): string[] {
  const v = alpineVersion(sys).split('.').slice(0, 2).join('.')
  return [`https://dl-cdn.alpinelinux.org/alpine/v${v}/main/x86_64/APKINDEX.tar.gz`, `https://dl-cdn.alpinelinux.org/alpine/v${v}/community/x86_64/APKINDEX.tar.gz`]
}

register('apk', {
  usage: 'apk add [--no-cache] PAQUETE...  |  apk update  |  apk del PAQUETE  |  apk info',
  path: '/sbin',
  run(ctx) {
    const sys = ctx.sys
    if (sys.containerInfo?.os !== 'alpine') {
      ctx.err(`bash: apk: command not found\n`)
      return 127
    }
    const args = ctx.args
    const sub = args.find((a) => !a.startsWith('-'))
    const names = args.filter((a) => !a.startsWith('-') && a !== sub)
    const noCache = args.includes('--no-cache')
    const installed = apkInstalled(sys)
    if (args.includes('--version') || args.includes('-V')) {
      ctx.out('apk-tools 3.0.3, compiled for x86_64.\n')
      return 0
    }
    if (ctx.sh.cred.uid !== 0 && sub && ['add', 'del', 'update', 'upgrade'].includes(sub)) {
      ctx.err('ERROR: Unable to lock database: Permission denied\nERROR: Failed to open apk database: Permission denied\n')
      return 99
    }
    const fetchIndex = (): boolean => {
      if (!sys.internet) {
        for (const u of indexUrls(sys)) ctx.err(`WARNING: fetching ${u}: DNS: transient error (try again later)\n`)
        return false
      }
      for (const u of indexUrls(sys)) ctx.out(`fetch ${u}\n`)
      return true
    }
    switch (sub) {
      case 'update': {
        if (!fetchIndex()) {
          ctx.err('2 unavailable, 0 stale; 15 distinct packages available\n')
          return 2
        }
        writeIndex(sys)
        const v = alpineVersion(sys)
        const short = v.split('.').slice(0, 2).join('.')
        ctx.out(`v${v}-1-g4b2a9c1 [https://dl-cdn.alpinelinux.org/alpine/v${short}/main]\nv${v}-3-g0d8a2f7 [https://dl-cdn.alpinelinux.org/alpine/v${short}/community]\nOK: 26437 distinct packages available\n`)
        return 0
      }
      case 'add': {
        if (!names.length) {
          ctx.err('ERROR: No packages specified\n')
          return 1
        }
        if (noCache) {
          if (!fetchIndex()) return 1
        } else if (!hasIndex(sys)) {
          // Sin índice (la imagen no lo trae) no conoce ningún paquete.
          for (const u of indexUrls(sys)) ctx.err(`WARNING: opening from cache ${u.replace(/\/x86_64\/APKINDEX\.tar\.gz$/, '')}: No such file or directory\n`)
          ctx.err(`ERROR: unable to select packages:\n${names.map((n) => `  ${n} (no such package):\n    required by: world[${n}]`).join('\n')}\n`)
          return names.length
        }
        const missing = names.filter((n) => !ALPINE_PKGS[n.replace(/[=<>~].*$/, '')])
        if (missing.length) {
          ctx.err(`ERROR: unable to select packages:\n${missing.map((n) => `  ${n} (no such package):\n    required by: world[${n}]`).join('\n')}\n`)
          return missing.length
        }
        const list: string[] = []
        for (const raw of names) {
          const n = raw.replace(/[=<>~].*$/, '')
          for (const d of ALPINE_PKGS[n].deps ?? []) if (!installed.has(d) && !list.includes(d)) list.push(d)
          if (!installed.has(n) && !list.includes(n)) list.push(n)
        }
        list.forEach((n, i) => ctx.out(`(${i + 1}/${list.length}) Installing ${n} (${ALPINE_PKGS[n]?.version ?? ALPINE_LIBS[n] ?? '1.0-r0'})\n`))
        for (const n of list) {
          installed.add(n)
          for (const c of ALPINE_PKGS[n]?.commands ?? []) {
            sys.commandSet?.add(c)
            sys.vfs.writeFile(`/usr/bin/${c}`, '\x7fELF\x02\x01\x01', ROOT_CRED, { mode: 0o755 })
          }
          sized(sys, `/usr/lib/apk-pkgs/${n}`, APK_MB[n] ?? 0.6)
        }
        saveInstalled(sys, installed)
        if (list.length) ctx.out(`Executing busybox-${BUSYBOX}.trigger\n${list.includes('ca-certificates') ? 'Executing ca-certificates-20251003-r0.trigger\n' : ''}`)
        ctx.out(`OK: ${Math.round(8 + installed.size * 1.6)} MiB in ${15 + installed.size} packages\n`)
        return 0
      }
      case 'del': {
        for (const n of names) {
          if (!installed.has(n)) continue
          installed.delete(n)
          for (const c of ALPINE_PKGS[n]?.commands ?? []) sys.commandSet?.delete(c)
          saveInstalled(sys, installed)
          ctx.out(`(1/1) Purging ${n} (${ALPINE_PKGS[n]?.version ?? ''})\n`)
        }
        ctx.out(`OK: ${Math.round(8 + installed.size * 1.6)} MiB in ${15 + installed.size} packages\n`)
        return 0
      }
      case 'info':
        for (const n of ['alpine-baselayout', 'alpine-keys', 'apk-tools', 'busybox', 'musl', 'ca-certificates-bundle', ...installed]) ctx.out(`${n}\n`)
        return 0
      default:
        ctx.err('apk-tools 3.0.3, compiled for x86_64.\n\nusage: apk [<OPTIONS>...] COMMAND [<ARGUMENTS>...]\n')
        return 1
    }
  },
})

// ---------------------------------------------------------------------------------------
// Lo que queda en el disco (y en la capa de la imagen)
// ---------------------------------------------------------------------------------------

const APK_MB: Record<string, number> = { python3: 44.8, nodejs: 58.2, npm: 9.4, 'build-base': 187, git: 14.6, bash: 1.4, 'postgresql18-client': 3.9, 'postgresql-client': 3.9, curl: 0.3, libcurl: 0.8, vim: 3.6, openssl: 1.8, 'icu-libs': 37.9 }

function sized(sys: System, path: string, mb: number) {
  sys.vfs.mkdirp(path.slice(0, path.lastIndexOf('/')), ROOT_CRED)
  sys.vfs.writeFile(path, '', ROOT_CRED)
  sys.vfs.stat(path, ROOT_CRED).size = Math.round(mb * 1e6)
}

const APK_DB = '/lib/apk/db/installed'
function apkInstalled(sys: System): Set<string> {
  try {
    return new Set([...sys.vfs.readFile(APK_DB, ROOT_CRED).matchAll(/^P:(.+)$/gm)].map((m) => m[1]))
  } catch {
    return new Set()
  }
}
function saveInstalled(sys: System, set: Set<string>) {
  sys.vfs.mkdirp('/lib/apk/db', ROOT_CRED)
  sys.vfs.writeFile(APK_DB, [...set].map((n) => `P:${n}\nV:${ALPINE_PKGS[n]?.version ?? ALPINE_LIBS[n] ?? '1.0-r0'}\n`).join('\n'), ROOT_CRED)
}
function hasIndex(sys: System): boolean {
  try {
    return sys.vfs.readdir('/var/cache/apk', ROOT_CRED).some((f) => f.startsWith('APKINDEX'))
  } catch {
    return false
  }
}
function writeIndex(sys: System) {
  sized(sys, '/var/cache/apk/APKINDEX.4c3a1f5e.tar.gz', 1.4)
  sized(sys, '/var/cache/apk/APKINDEX.9d2b07c1.tar.gz', 1.2)
}

/** Lo que pesa un paquete de apt instalado en un contenedor (y los recomendados, si no se pidió --no-install-recommends). */
export function aptWeights(sys: System, names: string[], recommends: boolean) {
  for (const n of names) {
    sized(sys, `/usr/share/doc/${n}/changelog.Debian.gz`, APT_MB[n] ?? 4.2)
    if (recommends && RECOMMENDS[n]) sized(sys, `/usr/share/doc/${n}-recommends/README`, RECOMMENDS[n])
  }
}
const APT_MB: Record<string, number> = { curl: 1.3, 'ca-certificates': 0.6, git: 38.5, 'build-essential': 214, 'libpq-dev': 3.1, procps: 2.4, vim: 39.8, nodejs: 71.2, python3: 22.4 }
const RECOMMENDS: Record<string, number> = { curl: 4.6, git: 52.3, vim: 8.1, 'build-essential': 96.4, python3: 14.2, nodejs: 31.0 }

/** ¿La lista de paquetes de apt está bajada? (la imagen viene sin ella). */
export function aptListsPresent(sys: System): boolean {
  try {
    return sys.vfs.readdir('/var/lib/apt/lists', ROOT_CRED).some((f) => f !== 'partial' && f !== 'lock' && f !== 'auxfiles')
  } catch {
    return false
  }
}

// apt-get update adentro de un contenedor: los mirrors de Debian (o de Ubuntu) y la lista que faltaba.
System.aptUpdateHooks.unshift((sys) => {
  if (!sys.containerInfo) return undefined
  sys.aptListsEmpty = false
  const deb = sys.containerInfo.os === 'ubuntu' ? 'archive.ubuntu.com_ubuntu_dists_noble' : 'deb.debian.org_debian_dists_trixie'
  sized(sys, `/var/lib/apt/lists/${deb}_main_binary-amd64_Packages.lz4`, 41.7)
  sized(sys, `/var/lib/apt/lists/${deb}_InRelease`, 0.15)
  if (!sys.internet) return { out: '', err: 'Ign:1 http://deb.debian.org/debian trixie InRelease\nErr:1 http://deb.debian.org/debian trixie InRelease\n  Temporary failure resolving \'deb.debian.org\'\nW: Some index files failed to download. They have been ignored, or old ones used instead.\n', code: 100 }
  if (sys.containerInfo.os === 'ubuntu')
    return { out: 'Get:1 http://archive.ubuntu.com/ubuntu noble InRelease [256 kB]\nGet:2 http://security.ubuntu.com/ubuntu noble-security InRelease [126 kB]\nGet:3 http://archive.ubuntu.com/ubuntu noble/main amd64 Packages [1808 kB]\nGet:4 http://archive.ubuntu.com/ubuntu noble/universe amd64 Packages [19.3 MB]\nFetched 21.5 MB in 3s (7140 kB/s)\nReading package lists... Done\n', err: '', code: 0 }
  return { out: 'Get:1 http://deb.debian.org/debian trixie InRelease [140 kB]\nGet:2 http://deb.debian.org/debian trixie-updates InRelease [47.3 kB]\nGet:3 http://deb.debian.org/debian-security trixie-security InRelease [43.4 kB]\nGet:4 http://deb.debian.org/debian trixie/main amd64 Packages [9670 kB]\nFetched 9901 kB in 2s (4950 kB/s)\nReading package lists... Done\n', err: '', code: 0 }
})

// Lo que se instala con apt-get adentro de un contenedor se suma a los programas de la imagen.
System.packageHooks.push((sys, name, what) => {
  if (!sys.commandSet) return
  for (const c of sys.catalog[name]?.commands ?? []) {
    if (what === 'install') sys.commandSet.add(c)
    else sys.commandSet.delete(c)
  }
})
