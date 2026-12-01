/**
 * docker build con BuildKit: cada RUN corre de verdad en un contenedor temporal y la diferencia de
 * archivos es la capa nueva. Hay caché por instrucción (se invalida desde el primer cambio), etapas
 * (FROM ... AS, COPY --from, --target), .dockerignore, ARG/ENV y la salida de BuildKit (la vista
 * de terminal y --progress=plain), con sus avisos y sus errores de siempre.
 */
import { Shell, Stdin, type CommandContext } from './shell'
import type { System } from './system'
import { ROOT_CRED, normalizePath } from './vfs'
import { applyImageFiles, makeContainerSys, prepareImageFs, type ImageFile, type LocalImage } from './dockerboot'
import { addImage, DOCKER_SUBCOMMANDS, findLocal, normRef, pullImage, short, size, table, ago, type DockerState } from './docker'
import { parseRequirement } from './pytools'
import { expandVars, keyValues, parseDockerfile, validateDockerfile, type Instruction, type Stage } from '../config/dockerfile'
import { hex64, parseRef } from '../containers/images'

interface BuildState {
  img: LocalImage
  /** ARG de la etapa (con su valor). */
  args: Record<string, string>
  key: string
  shell: string[]
}

interface CachedLayer {
  img: LocalImage
  shell: string[]
}

/** La caché de BuildKit de cada equipo: clave de la instrucción → cómo quedó la imagen. */
const CACHE = new WeakMap<DockerState, Map<string, CachedLayer>>()
function cacheOf(st: DockerState) {
  let c = CACHE.get(st)
  if (!c) CACHE.set(st, (c = new Map()))
  return c
}
export function buildCacheSize(st: DockerState): { entries: number; mb: number } {
  const c = cacheOf(st)
  let mb = 0
  for (const l of c.values()) mb += l.img.history.at(-1)?.sizeMb ?? 0
  return { entries: c.size, mb }
}

function cloneImg(img: LocalImage): LocalImage {
  return { ...img, refs: [], files: Object.fromEntries(Object.entries(img.files).map(([k, v]) => [k, { ...v }])), removed: [...(img.removed ?? [])], users: img.users.map((u) => ({ ...u })), commands: [...img.commands], config: structuredClone(img.config), history: img.history.map((h) => ({ ...h })), versions: { ...img.versions } }
}

const SCRATCH: LocalImage = { id: 'sha256:scratch', refs: [], created: '1970-01-01T00:00:00Z', sizeMb: 0, layers: 0, os: 'scratch', osVersion: '', kind: 'runtime', config: { env: {}, exposed: [], volumes: [], labels: {} }, versions: {}, commands: [], vulns: [], files: {}, users: [], history: [] }

// ---------------------------------------------------------------------------------------
// Archivos: .dockerignore, el contexto y la diferencia que deja un RUN
// ---------------------------------------------------------------------------------------

function globToRe(pattern: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*' && pattern[i + 1] === '*') {
      re += '.*'
      i++
      if (pattern[i + 1] === '/') i++
    } else if (ch === '*') re += '[^/]*'
    else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}(/.*)?$`)
}

/** Las reglas de .dockerignore: la última que coincide decide (con ! se vuelve a incluir). */
export function ignoreMatcher(text: string | undefined): (rel: string) => boolean {
  const rules = (text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => ({ neg: l.startsWith('!'), re: globToRe(normalizePath(l.replace(/^!/, ''), '/').slice(1) || '.') }))
  return (rel) => {
    let ignored = false
    for (const r of rules) if (r.re.test(rel)) ignored = !r.neg
    return ignored
  }
}

interface CtxFile {
  rel: string
  abs: string
  type: 'file' | 'dir' | 'link'
  content: string
  mode: number
  size: number
}

/** Todo lo que se manda al build (sin lo que excluye .dockerignore). */
function contextFiles(sys: System, dir: string, ignored: (rel: string) => boolean): CtxFile[] {
  const out: CtxFile[] = []
  const walk = (abs: string, rel: string) => {
    let names: string[]
    try {
      names = sys.vfs.readdir(abs, ROOT_CRED).sort()
    } catch {
      return
    }
    for (const n of names) {
      const a = `${abs}/${n}`
      const r = rel ? `${rel}/${n}` : n
      if (ignored(r)) continue
      const node = sys.vfs.stat(a, ROOT_CRED, false)
      if (node.type === 'dir') {
        out.push({ rel: r, abs: a, type: 'dir', content: '', mode: node.mode, size: 0 })
        walk(a, r)
      } else if (node.type === 'symlink') out.push({ rel: r, abs: a, type: 'link', content: node.data, mode: 0o777, size: 0 })
      else out.push({ rel: r, abs: a, type: 'file', content: node.data, mode: node.mode, size: node.size ?? node.data.length })
    }
  }
  walk(dir, '')
  return out
}

interface Snap {
  type: 'file' | 'dir' | 'link'
  mode: number
  uid: number
  gid: number
  data: string
  size: number
}

const SKIP = /^\/(proc|sys|dev)(\/|$)|^\/etc\/(hostname|hosts|resolv\.conf)$/

function snapshot(sys: System): Map<string, Snap> {
  const out = new Map<string, Snap>()
  const walk = (dir: string) => {
    let names: string[]
    try {
      names = sys.vfs.readdir(dir, ROOT_CRED)
    } catch {
      return
    }
    for (const n of names) {
      const p = dir === '/' ? `/${n}` : `${dir}/${n}`
      if (SKIP.test(p)) continue
      let node
      try {
        node = sys.vfs.stat(p, ROOT_CRED, false)
      } catch {
        continue
      }
      const type = node.type === 'dir' ? 'dir' : node.type === 'symlink' ? 'link' : 'file'
      out.set(p, { type, mode: node.mode, uid: node.uid, gid: node.gid, data: type === 'dir' ? '' : node.data, size: type === 'file' ? (node.size ?? node.data.length) : 0 })
      if (type === 'dir') walk(p)
    }
  }
  walk('/')
  return out
}

/** Lo que cambió entre dos fotos del disco: archivos nuevos o distintos y rutas borradas. */
function diff(before: Map<string, Snap>, after: Map<string, Snap>): { changed: [string, Snap][]; removed: string[] } {
  const changed: [string, Snap][] = []
  for (const [p, s] of after) {
    const b = before.get(p)
    if (!b || b.type !== s.type || b.mode !== s.mode || b.uid !== s.uid || b.gid !== s.gid || b.data !== s.data || b.size !== s.size) changed.push([p, s])
  }
  // Las carpetas borradas van antes que lo que tenían adentro.
  const removed = [...before.keys()].filter((p) => !after.has(p)).sort((a, b) => a.length - b.length)
  return { changed, removed }
}

const mbOf = (bytes: number) => bytes / 1e6

// ---------------------------------------------------------------------------------------
// Ejecutar una instrucción
// ---------------------------------------------------------------------------------------

class BuildError extends Error {
  constructor(
    message: string,
    public output = '',
    public solve = '',
  ) {
    super(message)
  }
}

function userIds(sys: System, spec: string | undefined): { uid: number; gid: number; name: string } {
  if (!spec) return { uid: 0, gid: 0, name: 'root' }
  const [u, g] = spec.split(':')
  const byName = sys.users.get(u)
  const byUid = /^\d+$/.test(u) ? [...sys.users.values()].find((x) => x.uid === Number(u)) : undefined
  const user = byName ?? byUid
  if (!user && !/^\d+$/.test(u)) throw new BuildError(`unable to find user ${u}: no matching entries in passwd file`)
  const gid = g ? (sys.groups.get(g)?.gid ?? (/^\d+$/.test(g) ? Number(g) : NaN)) : (user?.gid ?? Number(u))
  if (Number.isNaN(gid)) throw new BuildError(`unable to find group ${g}: no matching entries in group file`)
  return { uid: user?.uid ?? Number(u), gid, name: user?.name ?? u }
}

/** Un contenedor temporal con el estado de la imagen hasta acá. */
function buildSys(host: System, img: LocalImage): System {
  const sys = makeContainerSys({ host, id: hex64(`build:${Math.random()}`), name: 'buildkit', image: img, env: img.config.env, cmd: [], user: img.config.user, workdir: img.config.workdir, ip: '172.17.0.250', prefix: 16, gateway: '172.17.0.1', hostname: 'buildkitsandbox', mounts: [], peers: () => [], resolve: (n) => host.resolveHost(n) })
  prepareImageFs(sys, img)
  sys.lab = [host]
  return sys
}

/** Aplica la diferencia de un RUN a la imagen. Devuelve el tamaño de la capa (MB). */
function applyDiff(img: LocalImage, sys: System, before: Map<string, Snap>, after: Map<string, Snap>): number {
  const d = diff(before, after)
  let bytes = 0
  for (const [p, s] of d.changed) {
    img.files[p] = { content: s.data, mode: s.mode, owner: `${s.uid}:${s.gid}`, size: s.type === 'file' ? s.size : undefined, type: s.type }
    if (s.type === 'file') bytes += s.size
    img.removed = (img.removed ?? []).filter((r) => r !== p)
  }
  for (const p of d.removed) {
    if (p in img.files) delete img.files[p]
    else if (![...(img.removed ?? [])].some((r) => p.startsWith(r + '/'))) (img.removed ??= []).push(p)
  }
  // Usuarios nuevos (useradd, adduser) y programas nuevos (apt-get, apk, pip).
  for (const u of sys.users.values()) if (u.name !== 'root' && !img.users.some((x) => x.name === u.name) && u.uid >= 100 && u.uid !== 65534) img.users.push({ name: u.name, uid: u.uid })
  img.commands = [...(sys.commandSet ?? [])]
  return mbOf(bytes)
}

function shellLine(ins: Instruction, vars: Record<string, string>): string {
  if (ins.heredoc?.length) return ins.heredoc.map((h) => h.body).join('\n')
  if (ins.json) return ins.json.map((a) => (/[\s"'$;&|<>*?]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a)).join(' ')
  void vars
  return ins.rest
}

async function runStep(host: System, s: BuildState, ins: Instruction, plain: string[]): Promise<number> {
  const img = s.img
  const sys = buildSys(host, img)
  const env = { ...img.config.env, ...s.args }
  const cmd = shellLine(ins, env)
  const shellBin = s.shell[0].split('/').pop() ?? 'sh'
  if (!ins.json && !sys.commandSet?.has(shellBin) && shellBin !== 'sh') throw new BuildError(`runc run failed: unable to start container process: error during container init: exec: "${s.shell[0]}": stat ${s.shell[0]}: no such file or directory`)
  if (!ins.json && (img.os === 'scratch' || img.os === 'distroless')) throw new BuildError(`runc run failed: unable to start container process: error during container init: exec: "/bin/sh": stat /bin/sh: no such file or directory`, '', `process "/bin/sh -c ${cmd}" did not complete successfully: exit code: 127`)
  const who = userIds(sys, img.config.user)
  const before = snapshot(sys)
  const sh = new Shell(sys, sys.users.has(who.name) ? who.name : 'root', img.config.workdir ?? '/')
  for (const [k, v] of Object.entries(env)) {
    sh.vars.set(k, v)
    sh.exported.add(k)
  }
  let out = ''
  const code = await sh.runSource(cmd, s.shell[0], [], { stdin: new Stdin(), out: (x) => (out += x), err: (x) => (out += x), isTTY: false })
  plain.push(out)
  if (code !== 0) {
    const shown = ins.json ? JSON.stringify(ins.json).replace(/,/g, ' ') : `${s.shell.join(' ')} ${cmd}`
    throw new BuildError(`exit code: ${code}`, out, `process "${shown}" did not complete successfully: exit code: ${code}`)
  }
  return applyDiff(img, sys, before, snapshot(sys))
}

/** COPY y ADD: del contexto, de otra etapa o de otra imagen. */
function copyStep(host: System, s: BuildState, ins: Instruction, ctxFiles: CtxFile[], stages: Map<string, LocalImage>, st: DockerState, vars: Record<string, string>): number {
  const img = s.img
  const parts = (ins.json ?? ins.rest.match(/"[^"]*"|\S+/g) ?? []).map((x) => expandVars(x.replace(/^"|"$/g, ''), vars))
  const heredoc = ins.heredoc?.[0]
  const dest0 = heredoc ? parts[parts.length - 1] : parts.pop() ?? ''
  const srcs = heredoc ? [] : parts
  const wd = img.config.workdir ?? '/'
  const dest = normalizePath(dest0, wd)
  const destIsDir = dest0.endsWith('/') || dest0 === '.' || srcs.length > 1 || srcs.some((x) => /[*?]/.test(x))
  const chown = ins.flags.chown ? expandVars(ins.flags.chown, vars) : undefined
  const chmod = ins.flags.chmod ? parseInt(ins.flags.chmod, 8) : undefined
  let owner = '0:0'
  if (chown) {
    const sys = buildSys(host, img)
    const ids = userIds(sys, chown)
    owner = `${ids.uid}:${ids.gid}`
  }
  let bytes = 0
  const put = (path: string, f: ImageFile) => {
    // Las carpetas de arriba se crean con el mismo dueño solo si son nuevas.
    img.files[path] = { ...f, owner: f.owner ?? owner, mode: chmod !== undefined && f.type !== 'dir' ? chmod : f.mode }
    if (f.type !== 'dir') bytes += f.size ?? f.content.length
  }
  if (heredoc) {
    put(dest, { content: heredoc.body, mode: 0o644, type: 'file' })
    return mbOf(bytes)
  }
  // De otra etapa o de otra imagen.
  if (ins.flags.from) {
    const from = ins.flags.from.toLowerCase()
    const other = stages.get(from) ?? findLocal(st, ins.flags.from)
    if (!other) throw new BuildError('', '', `failed to resolve source metadata for docker.io/library/${ins.flags.from}: docker.io/library/${ins.flags.from}: not found`)
    const sys = buildSys(host, other)
    for (const src of srcs) {
      const abs = normalizePath(src, other.config.workdir ?? '/')
      if (!sys.vfs.exists(abs)) throw new BuildError('', '', `failed to compute cache key: failed to calculate checksum of ref ${hex64(from).slice(0, 25)}::${hex64(abs).slice(0, 25)}: "${abs}": not found`)
      const node = sys.vfs.stat(abs, ROOT_CRED)
      if (node.type !== 'dir') {
        const target = destIsDir ? `${dest}/${abs.split('/').pop()}` : dest
        put(target, { content: node.data, mode: node.mode, size: node.size ?? node.data.length, type: 'file', owner: chown ? owner : `${node.uid}:${node.gid}` })
        continue
      }
      put(dest, { content: '', mode: 0o755, type: 'dir', owner: chown ? owner : `${node.uid}:${node.gid}` })
      const all = snapshot(sys)
      for (const [p, sn] of all) {
        if (!p.startsWith(abs + '/')) continue
        put(`${dest}${p.slice(abs.length)}`, { content: sn.data, mode: sn.mode, size: sn.type === 'file' ? sn.size : undefined, type: sn.type, owner: chown ? owner : `${sn.uid}:${sn.gid}` })
      }
    }
    return mbOf(bytes)
  }
  // Del contexto del build.
  for (const src of srcs) {
    if (/^https?:\/\//.test(src) && ins.name === 'ADD') {
      put(destIsDir ? `${dest}/${src.split('/').pop()}` : dest, { content: `# bajado de ${src}\n`, mode: 0o600, type: 'file', size: 2_400_000 })
      continue
    }
    const rel = normalizePath(src, '/').slice(1)
    const re = /[*?]/.test(rel) ? globToRe(rel) : undefined
    const hits = re ? ctxFiles.filter((f) => re.test(f.rel) && !f.rel.slice(0, f.rel.lastIndexOf('/')).match(re)) : rel === '' ? ctxFiles : ctxFiles.filter((f) => f.rel === rel)
    if (!hits.length && rel !== '') {
      const what = `/${rel}`
      throw new BuildError('', '', `failed to compute cache key: failed to calculate checksum of ref ${hex64(rel).slice(0, 8)}-${hex64(rel + '1').slice(0, 4)}::${hex64(rel + '2').slice(0, 25)}: "${what}": not found`)
    }
    for (const f of rel === '' ? ctxFiles : hits) {
      const inside = rel === '' ? f.rel : f.rel === rel ? '' : f.rel.slice(rel.length + 1)
      // Una carpeta copia su contenido; un archivo va con su nombre si el destino es una carpeta.
      if (f.rel === rel && f.type === 'dir') {
        for (const g of ctxFiles.filter((x) => x.rel.startsWith(rel + '/'))) {
          const sub = g.rel.slice(rel.length + 1)
          put(`${dest}/${sub}`, { content: g.content, mode: g.mode, size: g.size, type: g.type })
        }
        continue
      }
      const target = rel === '' || re ? `${dest}/${re ? f.rel.split('/').pop() : inside}` : destIsDir ? `${dest}/${f.rel.split('/').pop()}` : dest
      put(target, { content: f.content, mode: f.mode, size: f.size, type: f.type })
    }
  }
  return mbOf(bytes)
}

/** Los archivos del contexto que toca un COPY (para la clave de caché). */
function copiedBy(ins: Instruction, ctxFiles: CtxFile[], vars: Record<string, string>): CtxFile[] {
  const parts = (ins.json ?? ins.rest.match(/"[^"]*"|\S+/g) ?? []).map((x) => expandVars(x.replace(/^"|"$/g, ''), vars))
  const srcs = parts.slice(0, -1).map((src) => normalizePath(src, '/').slice(1))
  return ctxFiles.filter((f) => srcs.some((rel) => rel === '' || f.rel === rel || f.rel.startsWith(rel + '/') || (/[*?]/.test(rel) && globToRe(rel).test(f.rel))))
}

// ---------------------------------------------------------------------------------------
// La salida de BuildKit
// ---------------------------------------------------------------------------------------

interface Step {
  title: string
  time: number
  cached?: boolean
  error?: boolean
  sub?: string[]
  plain?: string
  errText?: string
}

const W = 72
const fit = (t: string) => (t.length > W ? t.slice(0, W - 1) + '…' : t.padEnd(W))

function fmtStep(s: Step): string {
  const head = ` => ${s.cached ? 'CACHED ' : s.error ? 'ERROR ' : ''}${s.title}`
  const time = s.cached ? '0.0s' : `${s.time.toFixed(1)}s`
  const lines = [fit(head) + time.padStart(6)]
  for (const x of s.sub ?? []) lines.push(fit(` => => ${x}`) + '0.0s'.padStart(6))
  return lines.join('\n')
}

/** Tamaños como los muestra BuildKit: 280B, 1.24kB, 3.40MB. */
function bytesText(n: number): string {
  if (n < 1000) return `${n}B`
  if (n < 1e6) return `${(n / 1000).toFixed(2)}kB`
  return `${(n / 1e6).toFixed(2)}MB`
}

const WARNING_EN: Record<string, (msg: string, line: number) => string> = {
  JSONArgsRecommended: (m) => `JSON arguments recommended for ${/en (CMD|ENTRYPOINT)/.exec(m)?.[1] ?? 'CMD'} to prevent unintended behavior related to OS signals`,
  FromAsCasing: () => "'as' and 'FROM' keywords' casing do not match",
  StageNameCasing: (m) => `Stage name '${/"([^"]+)"/.exec(m)?.[1] ?? ''}' should be lowercase`,
  MaintainerDeprecated: () => 'Maintainer instruction is deprecated in favor of using label',
  LegacyKeyValueFormat: (m) => `"${/usá (\w+) clave=valor/.exec(m)?.[1] ?? 'ENV'} key=value" should be used instead of legacy "${/usá (\w+)/.exec(m)?.[1] ?? 'ENV'} key value" format`,
  SecretsUsedInArgOrEnv: (m) => `Do not use ARG or ENV instructions for sensitive data (${/en (ARG|ENV)/.exec(m)?.[1] ?? 'ENV'} "${/^SecretsUsedInArgOrEnv: (\S+)/.exec(m)?.[1] ?? ''}")`,
  WorkdirRelativePath: (m) => `Relative workdir "${/WORKDIR "([^"]+)"/.exec(m)?.[1] ?? ''}" can have unexpected results if the base image changes`,
  MultipleInstructionsDisallowed: (m) => `Multiple ${/más de un (\w+)/.exec(m)?.[1] ?? 'CMD'} instructions should not be used in the same stage because only the last one will be used`,
  ConsistentInstructionCasing: (m) => `Command '${/"([^"]+)"/.exec(m)?.[1] ?? ''}' should match the case of the command majority (uppercase)`,
}

// ---------------------------------------------------------------------------------------
// docker build
// ---------------------------------------------------------------------------------------

export async function cmdBuild(ctx: CommandContext, st: DockerState, args: string[]): Promise<number> {
  const host = ctx.sys
  const tags: string[] = []
  const buildArgs: Record<string, string> = {}
  let file: string | undefined
  let target: string | undefined
  let noCache = false
  let quiet = false
  let progress = ctx.isTTY ? 'tty' : 'plain'
  let context: string | undefined
  let pull = false
  for (let i = 0; i < args.length; i++) {
    let a = args[i]
    let val: string | undefined
    if (a.startsWith('--') && a.includes('=')) {
      val = a.slice(a.indexOf('=') + 1)
      a = a.slice(0, a.indexOf('='))
    }
    const take = () => val ?? args[++i] ?? ''
    if (a === '-t' || a === '--tag') tags.push(take())
    else if (a === '-f' || a === '--file') file = take()
    else if (a === '--target') target = take()
    else if (a === '--build-arg') {
      const kv = take()
      const eq = kv.indexOf('=')
      if (eq < 0) {
        const v = ctx.sh.getVar(kv)
        if (v !== undefined) buildArgs[kv] = v
      } else buildArgs[kv.slice(0, eq)] = kv.slice(eq + 1)
    } else if (a === '--no-cache') noCache = true
    else if (a === '-q' || a === '--quiet') quiet = true
    else if (a === '--progress') progress = take()
    else if (a === '--pull') pull = true
    else if (['--platform', '--label', '--network', '--secret', '--ssh', '--cache-from', '--cache-to', '--output', '-o', '--iidfile', '--metadata-file', '--add-host', '--shm-size'].includes(a)) take()
    else if (a === '--load' || a === '--push' || a === '--rm' || a === '--force-rm') continue
    else if (a.startsWith('-')) {
      ctx.err(`unknown flag: ${a}\nSee 'docker buildx build --help'.\n`)
      return 1
    } else context = a
  }
  if (!context) {
    ctx.err(`ERROR: docker: 'docker buildx build' requires 1 argument\n\nUsage:  docker buildx build [OPTIONS] PATH | URL | -\n\nRun 'docker buildx build --help' for more information\n`)
    return 1
  }
  const ctxDir = ctx.sh.resolve(context)
  if (!host.vfs.exists(ctxDir)) {
    ctx.err(`ERROR: failed to build: unable to prepare context: path "${context}" not found\n`)
    return 1
  }
  const dfPath = file ? ctx.sh.resolve(file) : `${ctxDir}/Dockerfile`
  let text: string
  try {
    text = host.vfs.readFile(dfPath, ctx.sh.cred)
  } catch {
    ctx.err(`[+] Building 0.0s (1/1) FINISHED                                         docker:default\n => [internal] load build definition from ${file ?? 'Dockerfile'}                            0.0s\n => => transferring dockerfile: 2B                                                     0.0s\nERROR: failed to build: failed to solve: failed to read dockerfile: open ${file ?? 'Dockerfile'}: no such file or directory\n`)
    return 1
  }
  const parsed = parseDockerfile(text)
  const parseErr = parsed.diagnostics.find((d) => d.severity === 'error')
  if (parseErr) {
    const unk = /unknown instruction: (\S+)\)/.exec(parseErr.message)
    ctx.err(`ERROR: failed to build: failed to solve: dockerfile parse error on line ${parseErr.line}: ${unk ? `unknown instruction: ${unk[1]}` : parseErr.message}\n`)
    return 1
  }
  const lint = validateDockerfile(text).diagnostics.filter((d) => /^[A-Z][a-zA-Z]+: /.test(d.message))
  const ignoreText = (() => {
    try {
      return host.vfs.readFile(`${ctxDir}/.dockerignore`, ctx.sh.cred)
    } catch {
      return undefined
    }
  })()
  const ctxFiles = contextFiles(host, ctxDir, ignoreMatcher(ignoreText))
  const ctxBytes = ctxFiles.reduce((a, f) => a + (f.type === 'file' ? f.size : 0), 0)

  // Qué etapas hacen falta: la final (o --target) y las que usa (FROM etapa, COPY --from=etapa).
  const stages = parsed.stages
  const byName = new Map(stages.filter((s) => s.name).map((s) => [s.name!, s]))
  const finalStage = target ? byName.get(target.toLowerCase()) : stages[stages.length - 1]
  if (!finalStage) {
    ctx.err(`ERROR: failed to build: failed to solve: target stage "${target}" could not be found\n`)
    return 1
  }
  const globals: Record<string, string> = {}
  for (const g of parsed.globalArgs) for (const [k, v] of keyValues(g.rest)) globals[k] = buildArgs[k] ?? (g.rest.includes('=') ? v : '')
  const needed = new Set<number>()
  const need = (s: Stage) => {
    if (needed.has(s.index)) return
    needed.add(s.index)
    const base = byName.get(expandVars(s.from, globals).toLowerCase())
    if (base && base.index < s.index) need(base)
    for (const ins of s.instructions) if (ins.flags.from) {
      const o = byName.get(ins.flags.from.toLowerCase()) ?? (/^\d+$/.test(ins.flags.from) ? stages[Number(ins.flags.from)] : undefined)
      if (o && o.index < s.index) need(o)
    }
  }
  need(finalStage)
  const order = stages.filter((s) => needed.has(s.index))
  const multi = stages.length > 1

  const steps: Step[] = [
    { title: `[internal] load build definition from ${file ? file.split('/').pop() : 'Dockerfile'}`, time: 0, sub: [`transferring dockerfile: ${text.length}B`] },
  ]
  const plainOut: string[] = []
  const metaSteps: Step[] = []
  const results = new Map<string, LocalImage>()
  const resultsByIndex = new Map<number, LocalImage>()
  const cache = cacheOf(st)
  let ctxLoaded = false
  let failed: { step: Step; ins: Instruction; err: BuildError } | undefined
  let finalState: BuildState | undefined
  const warnings: string[] = []
  const usedArgs = new Set<string>()

  for (const stage of order) {
    const label = multi ? `${stage.name ?? `stage-${stage.index}`} ` : ''
    const fsSteps = stage.instructions.filter((i) => ['RUN', 'COPY', 'ADD', 'WORKDIR'].includes(i.name))
    const total = fsSteps.length + 1
    let n = 1
    const fromRef = expandVars(stage.from, globals)
    let base: LocalImage
    const prevStage = byName.get(fromRef.toLowerCase())
    if (prevStage && prevStage.index < stage.index) base = cloneImg(resultsByIndex.get(prevStage.index)!)
    else if (fromRef === 'scratch') base = cloneImg(SCRATCH)
    else {
      const r = parseRef(fromRef)
      const shownRef = r ? `${r.registry}/${r.path}:${r.tag}` : fromRef
      if (!metaSteps.some((m) => m.title.endsWith(shownRef))) metaSteps.push({ title: `[internal] load metadata for ${shownRef}`, time: 1.2 })
      let local = pull ? undefined : findLocal(st, fromRef)
      if (!local) {
        let errText = ''
        const got = pullImage({ ...ctx, out: () => undefined, err: (x: string) => (errText += x) } as unknown as CommandContext, st, fromRef, true)
        if (!got) {
          const why = /not found|does not exist/.test(errText) ? `${shownRef}: not found` : /lookup|dial tcp/.test(errText) ? `failed to do request: Head "https://registry-1.docker.io/v2/${r?.path}/manifests/${r?.tag}": dial tcp: lookup registry-1.docker.io: no such host` : errText.trim()
          ctx.err(renderTty([...steps, ...metaSteps.map((m) => ({ ...m, error: m.title.endsWith(shownRef) }))], 1.3, false) + `ERROR: failed to build: failed to solve: ${fromRef}: failed to resolve source metadata for ${shownRef}: ${why}\n`)
          return 1
        }
        local = got
        steps.push({ title: `[${label}1/${total}] FROM ${shownRef}@${local.digest ?? ''}`, time: 3.4, sub: [`resolve ${shownRef}@${local.digest ?? ''}`] })
      } else steps.push({ title: `[${label}1/${total}] FROM ${shownRef}@${local.digest ?? `sha256:${hex64(local.id)}`}`, time: 0, cached: false })
      base = cloneImg(local)
      base.base = normRef(fromRef) ?? fromRef
    }
    const s: BuildState = { img: base, args: {}, key: hex64(`from:${base.id}:${stage.from}`), shell: ['/bin/sh', '-c'] }
    for (const ins of stage.instructions) {
      const vars = { ...globals, ...s.img.config.env, ...s.args }
      const exp = (t: string) => expandVars(t, vars)
      const createdBy = (t: string) => s.img.history.push({ created: new Date().toISOString(), createdBy: t, sizeMb: 0, comment: 'buildkit.dockerfile.v0' })
      switch (ins.name) {
        case 'ARG':
          for (const [k, v] of keyValues(ins.rest)) {
            s.args[k] = buildArgs[k] ?? (ins.rest.includes('=') ? exp(v) : (globals[k] ?? ''))
            usedArgs.add(k)
          }
          createdBy(`ARG ${ins.rest}`)
          s.key = hex64(`${s.key}|ARG ${ins.rest}=${JSON.stringify(s.args)}`)
          continue
        case 'ENV':
          for (const [k, v] of keyValues(ins.rest)) s.img.config.env[k] = exp(v)
          createdBy(`ENV ${keyValues(ins.rest).map(([k]) => `${k}=${s.img.config.env[k]}`).join(' ')}`)
          s.key = hex64(`${s.key}|ENV ${JSON.stringify(s.img.config.env)}`)
          continue
        case 'LABEL':
          for (const [k, v] of keyValues(ins.rest)) s.img.config.labels[k] = exp(v)
          createdBy(`LABEL ${ins.rest}`)
          continue
        case 'MAINTAINER':
          s.img.config.labels.maintainer = ins.rest
          continue
        case 'EXPOSE':
          for (const p of exp(ins.rest).split(/\s+/)) {
            const e = p.includes('/') ? p.toLowerCase() : `${p}/tcp`
            if (!s.img.config.exposed.includes(e)) s.img.config.exposed.push(e)
          }
          createdBy(`EXPOSE map[${s.img.config.exposed.map((e) => `${e}:{}`).join(' ')}]`)
          continue
        case 'USER':
          s.img.config.user = exp(ins.rest)
          createdBy(`USER ${s.img.config.user}`)
          s.key = hex64(`${s.key}|USER ${s.img.config.user}`)
          continue
        case 'CMD':
        case 'ENTRYPOINT': {
          const v = ins.json ?? [...s.shell, exp(ins.rest)]
          if (ins.name === 'CMD') s.img.config.cmd = v
          else {
            s.img.config.entrypoint = v
            // Un ENTRYPOINT nuevo borra el CMD que venía de la base.
            if (!stage.instructions.some((x) => x.name === 'CMD')) s.img.config.cmd = undefined
          }
          createdBy(`${ins.name} ${JSON.stringify(v).replace(/,/g, ' ')}`)
          continue
        }
        case 'VOLUME': {
          const list = ins.json ?? exp(ins.rest).split(/\s+/)
          for (const v of list) if (!s.img.config.volumes.includes(v)) s.img.config.volumes.push(v)
          createdBy(`VOLUME [${list.join(' ')}]`)
          continue
        }
        case 'HEALTHCHECK':
          if (/^NONE$/i.test(ins.rest)) s.img.config.healthcheck = { test: ['NONE'] }
          else {
            const body = ins.rest.replace(/^CMD\s+/i, '')
            const test = ins.json ? ['CMD', ...ins.json] : ['CMD-SHELL', body]
            s.img.config.healthcheck = { test, interval: ins.flags.interval, timeout: ins.flags.timeout, startPeriod: ins.flags['start-period'], retries: ins.flags.retries ? Number(ins.flags.retries) : undefined }
          }
          createdBy(`HEALTHCHECK &{${JSON.stringify(s.img.config.healthcheck.test)}}`)
          continue
        case 'SHELL':
          if (ins.json) s.shell = ins.json
          continue
        case 'STOPSIGNAL':
          s.img.config.labels['stopsignal'] = ins.rest
          continue
        case 'ONBUILD':
          continue
        case 'FROM':
          continue
      }
      // Instrucciones que cambian archivos: con caché.
      n++
      const title = `[${label}${n}/${total}] ${ins.name} ${ins.raw.length > 50 ? ins.raw.slice(0, 50) : ins.raw}`
      let extra = ''
      if (ins.name === 'COPY' || ins.name === 'ADD') {
        if (!ins.flags.from && !ctxLoaded) {
          steps.push({ title: '[internal] load build context', time: 0.1, sub: [`transferring context: ${bytesText(ctxBytes)}`] })
          ctxLoaded = true
        }
        // La caché de un COPY depende solo de los archivos que copia (no de todo el contexto).
        extra = ins.flags.from ? String(resultsByIndex.get(byName.get(ins.flags.from.toLowerCase())?.index ?? -1)?.id ?? ins.flags.from) : hex64(copiedBy(ins, ctxFiles, vars).map((f) => `${f.rel}:${f.mode}:${f.content}`).join('|'))
      }
      if (ins.name === 'RUN') extra = JSON.stringify({ ...s.img.config.env, ...s.args, u: s.img.config.user, w: s.img.config.workdir })
      const key = hex64(`${s.key}|${ins.name} ${ins.raw}|${JSON.stringify(ins.flags)}|${extra}|${ins.heredoc?.map((h) => h.body).join('') ?? ''}`)
      const hit = noCache ? undefined : cache.get(key)
      if (hit) {
        s.img = cloneImg(hit.img)
        s.shell = [...hit.shell]
        s.key = key
        steps.push({ title, time: 0, cached: true })
        continue
      }
      const step: Step = { title, time: 0.1 }
      steps.push(step)
      const t0 = plainOut.length
      try {
        let mb = 0
        if (ins.name === 'WORKDIR') {
          const dir = normalizePath(exp(ins.rest), s.img.config.workdir ?? '/')
          s.img.config.workdir = dir
          if (!s.img.files[dir]) s.img.files[dir] = { content: '', mode: 0o755, type: 'dir', owner: '0:0' }
        } else if (ins.name === 'RUN') {
          mb = await runStep(host, s, ins, plainOut)
          const txt = plainOut.slice(t0).join('')
          step.time = /apt-get|apk add|pip install|npm (ci|install)/.test(ins.raw) ? 3 + Math.min(12, txt.split('\n').length * 0.2) : 0.4
          step.plain = txt
        } else mb = copyStep(host, s, ins, ctxFiles, results, st, vars)
        s.img.layers++
        s.img.sizeMb += mb
        createdBy(ins.name === 'RUN' ? `RUN ${ins.json ? JSON.stringify(ins.json) : `/bin/sh -c ${ins.raw}`} # buildkit` : `${ins.name} ${ins.raw} # buildkit`)
        s.img.history[s.img.history.length - 1].sizeMb = mb
      } catch (e) {
        if (!(e instanceof BuildError)) throw e
        step.error = true
        step.plain = e.output
        step.errText = e.solve || e.message
        failed = { step, ins, err: e }
        break
      }
      s.key = key
      cache.set(key, { img: cloneImg(s.img), shell: [...s.shell] })
    }
    if (failed) break
    resultsByIndex.set(stage.index, s.img)
    if (stage.name) results.set(stage.name, s.img)
    results.set(String(stage.index), s.img)
    finalState = s
  }

  for (const d of lint) {
    const rule = d.message.split(':')[0]
    const en = WARNING_EN[rule]
    warnings.push(` - ${rule}: ${en ? en(d.message, d.line) : d.message.slice(rule.length + 2)} (line ${d.line})`)
  }
  for (const k of Object.keys(buildArgs)) if (!usedArgs.has(k) && !(k in globals)) warnings.push(` - [warning]: One or more build-args [${k}] were not consumed`)

  const allSteps = [steps[0], ...metaSteps, { title: '[internal] load .dockerignore', time: 0, sub: [`transferring context: ${ignoreText?.length ?? 2}B`] }, ...steps.slice(1)]
  const totalTime = allSteps.reduce((a, s) => a + (s.cached ? 0 : s.time), 0) + 0.4

  if (failed) {
    const lines = text.split('\n')
    const ln = failed.ins.line
    const snippet = lines.slice(Math.max(0, ln - 3), ln + 1).map((l, i) => {
      const num = Math.max(0, ln - 3) + i + 1
      return ` ${String(num).padStart(3)} | ${num === ln ? '>>> ' : '    '}${l}`
    })
    const outLines = (failed.err.output || '').split('\n').filter(Boolean)
    const body = outLines.length ? `------\n > ${failed.step.title}:\n${outLines.map((l, i) => `${(0.3 + i * 0.012).toFixed(3)} ${l}`).join('\n')}\n------\n` : ''
    const solve = failed.err.solve || failed.err.message
    if (progress === 'plain') ctx.err(renderPlain(allSteps, plainOut))
    else ctx.err(renderTty(allSteps, totalTime, false))
    ctx.err(`${body}${outLines.length || failed.ins.name === 'RUN' ? `Dockerfile:${ln}\n--------------------\n${snippet.join('\n')}\n--------------------\n` : ''}ERROR: failed to build: failed to solve: ${solve}\n`)
    return 1
  }

  // La imagen final.
  const img = finalState!.img
  img.id = `sha256:${hex64(`${finalState!.key}|${JSON.stringify(img.config)}`)}`
  img.created = new Date().toISOString()
  img.digest = undefined
  img.refs = tags.map((t) => normRef(t) ?? t)
  const app = st.apps[ctxDir] ?? st.apps[ctxDir.replace(/\/$/, '')]
  if (app) {
    img.kind = 'app'
    let req = ''
    try {
      req = host.vfs.readFile(`${ctxDir}/requirements.txt`, ROOT_CRED)
    } catch {
      // sin requirements.txt
    }
    img.app = { ...app, paquetes: app.paquetes ?? req.split('\n').map((l) => parseRequirement(l)?.name).filter((x): x is string => !!x) }
  }
  addImage(st, img)
  const exportSteps: Step = { title: 'exporting to image', time: 0.3, sub: ['exporting layers', `writing image ${img.id}`, ...img.refs.map((r) => `naming to ${r.includes('/') && r.split('/')[0].includes('.') ? r : `docker.io/${r.includes('/') ? r : `library/${r}`}`}`)] }
  if (quiet) {
    ctx.out(`${img.id}\n`)
    return 0
  }
  if (progress === 'plain') ctx.err(renderPlain([...allSteps, exportSteps], plainOut))
  else ctx.err(renderTty([...allSteps, exportSteps], totalTime + 0.3, true))
  if (warnings.length) ctx.err(`\n ${warnings.length} warning${warnings.length > 1 ? 's' : ''} found (use docker --debug to expand):\n${warnings.join('\n')}\n`)
  return 0
}

function renderTty(steps: Step[], total: number, done: boolean): string {
  const count = steps.length
  const head = `[+] Building ${total.toFixed(1)}s (${done ? count : count - 1}/${count})${done ? ' FINISHED' : ''}`
  return `${head.padEnd(62)}docker:default\n${steps.map(fmtStep).join('\n')}\n`
}

function renderPlain(steps: Step[], _plain: string[]): string {
  let out = '#0 building with "default" instance using docker driver\n\n'
  steps.forEach((s, i) => {
    const n = i + 1
    out += `#${n} ${s.title}\n`
    for (const x of s.sub ?? []) out += `#${n} ${x} done\n`
    if (s.plain) for (const [k, l] of s.plain.split('\n').filter(Boolean).entries()) out += `#${n} ${(0.2 + k * 0.011).toFixed(3)} ${l}\n`
    out += s.cached ? `#${n} CACHED\n\n` : s.error ? `#${n} ERROR: ${s.errText ?? 'process did not complete successfully'}\n\n` : `#${n} DONE ${s.time.toFixed(1)}s\n\n`
  })
  return out
}

DOCKER_SUBCOMMANDS['build'] = (ctx, st, args) => cmdBuild(ctx, st, args)
DOCKER_SUBCOMMANDS['buildx'] = (ctx, st, args) => {
  if (args[0] === 'build' || args[0] === 'b') return cmdBuild(ctx, st, args.slice(1))
  if (args[0] === 'version') {
    ctx.out('github.com/docker/buildx v0.30.1 9e5a3b2\n')
    return 0
  }
  if (args[0] === 'ls') {
    ctx.out('NAME/NODE     DRIVER/ENDPOINT   STATUS    BUILDKIT   PLATFORMS\ndefault*      docker\n \\_ default    \\_ default      running   v0.26.2    linux/amd64 (+3), linux/386\n')
    return 0
  }
  if (args[0] === 'du') {
    const c = buildCacheSize(st)
    ctx.out(`Reclaimable:\t${size(c.mb)}\nTotal:\t\t${size(c.mb)}\n`)
    return 0
  }
  ctx.err(`docker: unknown command: docker buildx ${args[0] ?? ''}\n`)
  return 1
}
DOCKER_SUBCOMMANDS['history'] = (ctx, st, args) => {
  const ref = args.find((a) => !a.startsWith('-'))
  const img = ref ? findLocal(st, ref) : undefined
  if (!img) {
    ctx.err(`Error response from daemon: No such image: ${ref ?? ''}\n`)
    return 1
  }
  ctx.out(historyTable(img, args.includes('--no-trunc')))
  return 0
}

DOCKER_SUBCOMMANDS['builder'] = (ctx, st, args) => {
  if (args[0] === 'prune') {
    const c = buildCacheSize(st)
    cacheOf(st).clear()
    ctx.out(`WARNING! This will remove all dangling build cache. Are you sure you want to continue? [y/N] y\nTotal:\t${size(c.mb)}\n`)
    return 0
  }
  ctx.err(`docker: unknown command: docker builder ${args[0] ?? ''}\n`)
  return 1
}

/** docker history: una línea por instrucción, con lo que agregó cada capa. */
export function historyTable(img: LocalImage, full = false): string {
  const rows = [['IMAGE', 'CREATED', 'CREATED BY', 'SIZE', 'COMMENT']]
  ;[...img.history].reverse().forEach((h, k) => rows.push([k === 0 ? short(img.id) : '<missing>', `${ago(Date.parse(h.created))} ago`, !full && h.createdBy.length > 45 ? h.createdBy.slice(0, 44) + '…' : h.createdBy, h.sizeMb ? size(h.sizeMb) : '0B', h.comment ?? '']))
  return table(rows)
}

export { applyImageFiles }
