/**
 * python3 y pip, lo justo para construir imágenes de aplicaciones de Python: entornos virtuales,
 * pip install (con su caché, sus dependencias y sus errores de siempre) y python -c para chequeos
 * de salud sin curl.
 */
import { register, type CommandContext } from './shell'
import { FsError, ROOT_CRED } from './vfs'
import { fetchHttp } from './http'
import type { System } from './system'

interface PyPkg {
  version: string
  /** Peso instalado (MB). */
  mb: number
  deps?: string[]
  /** Programas que deja en bin (gunicorn, uvicorn...). */
  scripts?: string[]
  /** Nombre del módulo que se importa, si no es el del paquete. */
  module?: string
}

/** Paquetes de PyPI que conoce el laboratorio. */
export const PYPI: Record<string, PyPkg> = {
  flask: { version: '3.1.2', mb: 0.6, deps: ['werkzeug', 'jinja2', 'itsdangerous', 'click', 'blinker', 'markupsafe'], scripts: ['flask'] },
  werkzeug: { version: '3.1.3', mb: 1.1, deps: ['markupsafe'] },
  jinja2: { version: '3.1.6', mb: 0.9, deps: ['markupsafe'] },
  itsdangerous: { version: '2.2.0', mb: 0.1 },
  click: { version: '8.3.1', mb: 0.4 },
  blinker: { version: '1.9.0', mb: 0.1 },
  markupsafe: { version: '3.0.3', mb: 0.1 },
  gunicorn: { version: '23.0.0', mb: 0.5, deps: ['packaging'], scripts: ['gunicorn'] },
  packaging: { version: '25.0', mb: 0.2 },
  psycopg: { version: '3.2.12', mb: 1.0, deps: ['typing-extensions'] },
  'psycopg-binary': { version: '3.2.12', mb: 11.8, module: 'psycopg_binary' },
  'psycopg2-binary': { version: '2.9.11', mb: 9.4, module: 'psycopg2' },
  'typing-extensions': { version: '4.15.0', mb: 0.2, module: 'typing_extensions' },
  requests: { version: '2.32.5', mb: 0.3, deps: ['urllib3', 'idna', 'certifi', 'charset-normalizer'] },
  urllib3: { version: '2.5.0', mb: 0.6 },
  idna: { version: '3.11', mb: 0.4 },
  certifi: { version: '2025.11.12', mb: 0.3 },
  'charset-normalizer': { version: '3.4.4', mb: 0.6, module: 'charset_normalizer' },
  django: { version: '5.2.8', mb: 28.4, deps: ['asgiref', 'sqlparse'], scripts: ['django-admin'] },
  asgiref: { version: '3.10.0', mb: 0.1 },
  sqlparse: { version: '0.5.3', mb: 0.3 },
  fastapi: { version: '0.121.3', mb: 0.6, deps: ['starlette', 'pydantic'] },
  starlette: { version: '0.50.0', mb: 0.4 },
  pydantic: { version: '2.12.4', mb: 6.9 },
  uvicorn: { version: '0.38.0', mb: 0.3, deps: ['click', 'h11'], scripts: ['uvicorn'] },
  h11: { version: '0.16.0', mb: 0.2 },
  redis: { version: '7.0.1', mb: 1.1 },
  sqlalchemy: { version: '2.0.44', mb: 13.6, deps: ['typing-extensions'] },
  'python-dotenv': { version: '1.2.1', mb: 0.1, module: 'dotenv' },
}

function pyVersion(sys: System): string {
  return sys.containerInfo?.versions.python ?? (sys.distro === 'rocky' ? '3.12.9' : '3.12.3')
}
const minor = (v: string) => v.split('.').slice(0, 2).join('.')

/** El nombre normalizado de un requisito ("Flask[async]==3.1.2" → flask y la versión pedida). */
export function parseRequirement(line: string): { name: string; extras: string[]; spec?: string } | undefined {
  const t = line.replace(/#.*$/, '').trim()
  if (!t || t.startsWith('-')) return undefined
  const m = /^([A-Za-z0-9_.-]+)(?:\[([^\]]*)\])?\s*(.*)$/.exec(t)
  if (!m) return undefined
  return { name: m[1].toLowerCase().replace(/_/g, '-'), extras: (m[2] ?? '').split(',').map((x) => x.trim()).filter(Boolean), spec: m[3].trim() || undefined }
}

/** Dónde instala pip: el entorno virtual del que viene (si lo hay) o el del sistema. */
function pipTarget(ctx: CommandContext): { site: string; bin: string; venv?: string } {
  const sys = ctx.sys
  const py = minor(pyVersion(sys))
  const from = ctx.sh.execPath
  const venv = from && /\/bin\/(pip3?|python3?)$/.test(from) ? from.replace(/\/bin\/[^/]+$/, '') : undefined
  if (venv && sys.vfs.exists(`${venv}/pyvenv.cfg`)) return { site: `${venv}/lib/python${py}/site-packages`, bin: `${venv}/bin`, venv }
  const virtualEnv = ctx.sh.getVar('VIRTUAL_ENV')
  if (virtualEnv && sys.vfs.exists(`${virtualEnv}/pyvenv.cfg`) && !from) return { site: `${virtualEnv}/lib/python${py}/site-packages`, bin: `${virtualEnv}/bin`, venv: virtualEnv }
  return sys.containerInfo ? { site: `/usr/local/lib/python${py}/site-packages`, bin: '/usr/local/bin' } : { site: `/usr/lib/python3/dist-packages`, bin: '/usr/bin' }
}

/** Los paquetes de Python instalados en cualquier site-packages del equipo. */
export function installedPyModules(sys: System): Set<string> {
  const out = new Set<string>()
  const walk = (dir: string, depth: number) => {
    let entries: string[]
    try {
      entries = sys.vfs.readdir(dir, ROOT_CRED)
    } catch {
      return
    }
    for (const e of entries) {
      if (e === 'site-packages') {
        for (const m of sys.vfs.readdir(`${dir}/${e}`, ROOT_CRED)) out.add(m.replace(/-[\d.]+\.dist-info$/, '').toLowerCase())
        continue
      }
      if (depth > 0) walk(`${dir}/${e}`, depth - 1)
    }
  }
  for (const root of ['/usr/local/lib', '/opt', '/app', '/home', '/root']) walk(root, 4)
  return out
}

function writeSized(sys: System, path: string, content: string, mb: number, cred = ROOT_CRED, mode = 0o644) {
  sys.vfs.mkdirp(path.slice(0, path.lastIndexOf('/')) || '/', cred, 0o755)
  sys.vfs.writeFile(path, content, cred, { mode })
  sys.vfs.stat(path, cred).size = Math.round(mb * 1e6)
}

function pipInstall(ctx: CommandContext, args: string[]): number {
  const sys = ctx.sys
  const cred = ctx.sh.cred
  const noCache = args.includes('--no-cache-dir')
  const quiet = args.includes('-q') || args.includes('--quiet')
  const wanted: { req: NonNullable<ReturnType<typeof parseRequirement>>; from?: string }[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '-r' || a === '--requirement') {
      const f = args[++i] ?? ''
      let text: string
      try {
        text = sys.vfs.readFile(ctx.sh.resolve(f), cred)
      } catch {
        ctx.err(`ERROR: Could not open requirements file: [Errno 2] No such file or directory: '${f}'\n`)
        return 1
      }
      text.split('\n').forEach((l, n) => {
        const r = parseRequirement(l)
        if (r) wanted.push({ req: r, from: `-r ${f} (line ${n + 1})` })
      })
      continue
    }
    if (a.startsWith('-')) continue
    const r = parseRequirement(a)
    if (r) wanted.push({ req: r })
  }
  if (!wanted.length) {
    ctx.err('ERROR: You must give at least one requirement to install (see "pip help install")\n')
    return 1
  }
  if (!sys.internet) {
    ctx.out(`WARNING: Retrying (Retry(total=4, connect=None, read=None, redirect=None, status=None)) after connection broken by 'NewConnectionError('<pip._vendor.urllib3.connection.HTTPSConnection object>: Failed to establish a new connection: [Errno -3] Temporary failure in name resolution')': /simple/${wanted[0].req.name}/\n`)
    ctx.err(`ERROR: Could not find a version that satisfies the requirement ${wanted[0].req.name} (from versions: none)\nERROR: No matching distribution found for ${wanted[0].req.name}\n`)
    return 1
  }
  const target = pipTarget(ctx)
  const have = new Set(listInstalled(sys, target.site).map((x) => x.name))
  const order: string[] = []
  const lines: string[] = []
  const add = (name: string, via?: string, spec?: string): string | undefined => {
    const p = PYPI[name]
    if (!p) return `ERROR: Could not find a version that satisfies the requirement ${name}${spec ?? ''} (from versions: none)\nERROR: No matching distribution found for ${name}${spec ?? ''}\n`
    const pin = /^==\s*([\w.]+)$/.exec(spec ?? '')?.[1]
    if (pin && pin !== p.version) return `ERROR: Could not find a version that satisfies the requirement ${name}==${pin} (from versions: ${p.version.replace(/\d+$/, (d) => String(Math.max(0, Number(d) - 1)))}, ${p.version})\nERROR: No matching distribution found for ${name}==${pin}\n`
    if (order.includes(name) || have.has(name)) return undefined
    lines.push(`Collecting ${name}${spec ?? ''}${via ? ` (from ${via})` : ''}`)
    lines.push(`  Downloading ${name.replace(/-/g, '_')}-${p.version}-py3-none-any.whl.metadata (${(1 + p.mb).toFixed(1)} kB)`)
    for (const d of p.deps ?? []) {
      const e = add(d, `${name}${spec ?? ''}`)
      if (e) return e
    }
    order.push(name)
    return undefined
  }
  for (const w of wanted) {
    const e = add(w.req.name, w.from, w.req.spec)
    if (e) {
      if (!quiet) ctx.out(lines.join('\n') + (lines.length ? '\n' : ''))
      ctx.err(e)
      return 1
    }
    // psycopg[binary] trae además el paquete con el binario compilado.
    if (w.req.name === 'psycopg' && w.req.extras.includes('binary')) add('psycopg-binary', `psycopg[binary]${w.req.spec ?? ''}`)
  }
  if (!order.length) {
    if (!quiet) for (const w of wanted) ctx.out(`Requirement already satisfied: ${w.req.name} in ${target.site} (${PYPI[w.req.name]?.version})\n`)
    return 0
  }
  for (const n of order) lines.push(`Downloading ${n.replace(/-/g, '_')}-${PYPI[n].version}-py3-none-any.whl (${Math.max(12, Math.round(PYPI[n].mb * 280))} kB)`)
  lines.push(`Installing collected packages: ${order.join(', ')}`)
  try {
    for (const n of order) {
      const p = PYPI[n]
      const mod = p.module ?? n.replace(/-/g, '_')
      writeSized(sys, `${target.site}/${mod}/__init__.py`, `# ${n} ${p.version}\n`, p.mb, cred)
      writeSized(sys, `${target.site}/${n.replace(/-/g, '_')}-${p.version}.dist-info/METADATA`, `Metadata-Version: 2.4\nName: ${n}\nVersion: ${p.version}\n`, 0.01, cred)
      for (const s of p.scripts ?? []) writeSized(sys, `${target.bin}/${s}`, `\x7fELF python-script ${n}\n`, 0.01, cred, 0o755)
      // Sin --no-cache-dir, lo bajado queda también en la caché de pip (y en la capa de la imagen).
      if (!noCache) writeSized(sys, `${ctx.sh.home}/.cache/pip/http-v2/${n}-${p.version}.whl`, '', p.mb * 0.9, cred)
    }
  } catch (e) {
    if (!quiet) ctx.out(lines.join('\n') + '\n')
    const path = e instanceof FsError ? e.path : target.site
    ctx.err(`ERROR: Could not install packages due to an OSError: [Errno 13] Permission denied: '${path}'\nConsider using the \`--user\` option or check the permissions.\n\n`)
    return 1
  }
  for (const s of order.flatMap((n) => PYPI[n].scripts ?? [])) sys.commandSet?.add(s)
  lines.push(`Successfully installed ${order.map((n) => `${n}-${PYPI[n].version}`).sort().join(' ')}`)
  if (!quiet) ctx.out(lines.join('\n') + '\n')
  if (ctx.sh.cred.uid === 0 && !target.venv && !args.includes('--root-user-action=ignore')) ctx.out("WARNING: Running pip as the 'root' user can result in broken permissions and conflicting behaviour with the system package manager, possibly rendering your system unusable. It is recommended to use a virtual environment instead: https://pip.pypa.io/warnings/venv. Use the --root-user-action option if you know what you are doing and want to suppress this warning.\n")
  return 0
}

function listInstalled(sys: System, site: string): { name: string; version: string }[] {
  try {
    return sys.vfs
      .readdir(site, ROOT_CRED)
      .map((d) => /^(.+)-([\d.]+)\.dist-info$/.exec(d))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ name: m[1].replace(/_/g, '-'), version: m[2] }))
  } catch {
    return []
  }
}

function pip(ctx: CommandContext, args: string[]): number {
  const sys = ctx.sys
  if (!sys.containerInfo && !sys.installed.has('python3-pip') && !ctx.sh.execPath) {
    ctx.err(`bash: ${ctx.name}: command not found\n`)
    return 127
  }
  const [sub, ...rest] = args
  const target = pipTarget(ctx)
  const py = minor(pyVersion(sys))
  switch (sub) {
    case undefined:
    case '--version':
    case '-V':
      ctx.out(`pip 25.3 from ${target.venv ? `${target.venv}/lib/python${py}/site-packages/pip` : `/usr/local/lib/python${py}/site-packages/pip`} (python ${py})\n`)
      return 0
    case 'install':
      return pipInstall(ctx, rest)
    case 'list': {
      const list = [{ name: 'pip', version: '25.3' }, ...listInstalled(sys, target.site)]
      const w = Math.max(7, ...list.map((x) => x.name.length)) + 1
      ctx.out(`${'Package'.padEnd(w)}Version\n${'-'.repeat(w - 1)} -------\n${list.map((x) => `${x.name.padEnd(w)}${x.version}`).join('\n')}\n`)
      return 0
    }
    case 'freeze':
      ctx.out(listInstalled(sys, target.site).map((x) => `${x.name}==${x.version}\n`).join(''))
      return 0
    default:
      ctx.err(`ERROR: unknown command "${sub}"\n`)
      return 1
  }
}

register(['pip', 'pip3'], {
  usage: 'pip install [--no-cache-dir] [-r requirements.txt] PAQUETE...  |  pip list  |  pip freeze',
  path: '/usr/bin',
  run: (ctx) => pip(ctx, ctx.args),
})

register(['python3', 'python'], {
  usage: 'python3 --version  |  python3 -m venv CARPETA  |  python3 -m pip ...  |  python3 -c "..."',
  path: '/usr/bin',
  async run(ctx) {
    const sys = ctx.sys
    const v = pyVersion(sys)
    const a = ctx.args
    if (ctx.name === 'python' && !sys.containerInfo && !ctx.sh.execPath) {
      ctx.err(`bash: python: command not found\n`)
      return 127
    }
    if (a[0] === '--version' || a[0] === '-V') {
      ctx.out(`Python ${v}\n`)
      return 0
    }
    if (a[0] === '-m' && a[1] === 'pip') return pip(ctx, a.slice(2))
    if (a[0] === '-m' && a[1] === 'venv') {
      const dir = a.slice(2).find((x) => !x.startsWith('-'))
      if (!dir) {
        ctx.err('usage: venv [-h] [--system-site-packages] [--symlinks | --copies] [--clear] [--upgrade] [--without-pip] [--prompt PROMPT] [--upgrade-deps] ENV_DIR [ENV_DIR ...]\nvenv: error: the following arguments are required: ENV_DIR\n')
        return 2
      }
      const abs = ctx.sh.resolve(dir)
      const cred = ctx.sh.cred
      try {
        sys.vfs.mkdirp(`${abs}/bin`, cred, 0o755)
        sys.vfs.writeFile(`${abs}/pyvenv.cfg`, `home = /usr/local/bin\ninclude-system-site-packages = false\nversion = ${v}\nexecutable = /usr/local/bin/python${minor(v)}\ncommand = /usr/local/bin/python3 -m venv ${abs}\n`, cred)
        for (const b of ['python', 'python3', `python${minor(v)}`]) writeSized(sys, `${abs}/bin/${b}`, `\x7fELF venv ${abs}\n`, 0.01, cred, 0o755)
        if (!a.includes('--without-pip')) {
          for (const b of ['pip', 'pip3']) writeSized(sys, `${abs}/bin/${b}`, `\x7fELF venv ${abs}\n`, 0.01, cred, 0o755)
          writeSized(sys, `${abs}/lib/python${minor(v)}/site-packages/pip/__init__.py`, '# pip 25.3\n', 11.6, cred)
        } else sys.vfs.mkdirp(`${abs}/lib/python${minor(v)}/site-packages`, cred, 0o755)
        sys.vfs.writeFile(`${abs}/bin/activate`, `# This file must be used with "source bin/activate"\nexport VIRTUAL_ENV=${abs}\nexport PATH="${abs}/bin:$PATH"\n`, cred)
      } catch {
        ctx.err(`Error: [Errno 13] Permission denied: '${abs}'\n`)
        return 1
      }
      return 0
    }
    if (a[0] === '-c') {
      const code = a[1] ?? ''
      const mods = installedPyModules(sys)
      for (const m of code.matchAll(/(?:^|;|\n)\s*(?:import\s+([\w.]+(?:\s*,\s*[\w.]+)*)|from\s+([\w.]+)\s+import)/g)) {
        for (const name of (m[1] ?? m[2]).split(',').map((x) => x.trim().split('.')[0])) {
          if (STDLIB.has(name) || mods.has(name.toLowerCase())) continue
          ctx.err(`Traceback (most recent call last):\n  File "<string>", line 1, in <module>\n    ${code.split(';')[0].trim()}\nModuleNotFoundError: No module named '${name}'\n`)
          return 1
        }
      }
      // urllib.request.urlopen('http://...'): el chequeo de salud típico en imágenes sin curl.
      const url = /urlopen\(\s*['"]([^'"]+)['"]/.exec(code)?.[1]
      if (url) {
        const r = fetchHttp(sys, url)
        if (!r.ok) {
          ctx.err(`Traceback (most recent call last):\n  File "<string>", line 1, in <module>\nurllib.error.URLError: <urlopen error [Errno 111] Connection refused>\n`)
          return 1
        }
        if (r.res.status >= 400) {
          ctx.err(`Traceback (most recent call last):\n  File "<string>", line 1, in <module>\nurllib.error.HTTPError: HTTP Error ${r.res.status}: ${r.res.status === 404 ? 'Not Found' : 'Error'}\n`)
          return 1
        }
      }
      const pr = /print\(\s*(['"])(.*?)\1\s*\)/.exec(code)
      if (pr) ctx.out(pr[2] + '\n')
      const ex = /(?:sys\.)?exit\((\d+)\)/.exec(code)
      return ex ? Number(ex[1]) : 0
    }
    if (a.length) {
      ctx.err('[simulador] Los programas de Python corren como proceso principal del contenedor (CMD); acá solo se simulan python3 -m venv, -m pip y -c.\n')
      return 0
    }
    ctx.err('[simulador] El intérprete interactivo de Python no está en el laboratorio.\n')
    return 0
  },
})

const STDLIB = new Set(['sys', 'os', 'json', 'urllib', 'http', 'socket', 'time', 'datetime', 'pathlib', 'subprocess', 're', 'math', 'logging', 'typing', 'collections', 'shutil', 'sqlite3', 'ssl', 'hashlib', 'base64', 'random', 'argparse', 'threading', 'signal', 'io', 'csv', 'uuid'])
