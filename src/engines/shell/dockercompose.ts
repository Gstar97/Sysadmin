/**
 * docker compose (v2): lee compose.yaml (con .env y variables), arma redes, volúmenes y
 * contenedores con nombre de proyecto, respeta depends_on (con service_healthy esperando el
 * healthcheck), perfiles, recreación cuando cambia la configuración y la salida de Compose.
 */
import { parse as parseYamlText } from 'yaml'
import type { CommandContext } from './shell'
import { System } from './system'
import { ROOT_CRED, normalizePath } from './vfs'
import {
  checkHealth,
  createContainer,
  DOCKER_SUBCOMMANDS,
  durationMs,
  ensureIface,
  exitContainerQuiet,
  findLocal,
  memBytesMb,
  newNetwork,
  parseEnvFile,
  parsePorts,
  pullImage,
  removeContainer,
  startContainer,
  startErrorText,
  statusText,
  portsText,
  table,
  ago,
  short,
  vnow,
  type Container,
  type DockerState,
} from './docker'
import type { Mount } from './dockerboot'
import { cmdBuild } from './dockerbuild'
import { validateCompose } from '../config/compose'
import { hex64 } from '../containers/images'

const FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']

interface Svc {
  name: string
  image?: string
  build?: { context: string; dockerfile?: string; target?: string; args: Record<string, string> }
  containerName?: string
  command?: string[]
  entrypoint?: string[]
  env: Record<string, string>
  ports: string[]
  volumes: Mount[]
  networks: { name: string; aliases: string[] }[]
  dependsOn: { svc: string; cond: string; required: boolean }[]
  restart: string
  healthcheck?: { test: string[]; interval?: string; timeout?: string; retries?: number; startPeriod?: string }
  user?: string
  workdir?: string
  memMb?: number
  cpus?: number
  profiles: string[]
  labels: Record<string, string>
  hostname?: string
  /** Para saber si hay que recrear el contenedor. */
  hash: string
}

interface Project {
  name: string
  dir: string
  file: string
  services: Map<string, Svc>
  networks: Map<string, { real: string; external: boolean }>
  volumes: Map<string, { real: string; external: boolean }>
  warnings: string[]
}

/** Como shlex: "gunicorn -b 0.0.0.0:8000 'app:create()'" → lista. */
function shlex(s: string): string[] {
  const out: string[] = []
  for (const m of s.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

/** ${VAR}, ${VAR:-def}, ${VAR-def}, ${VAR:?error}, $VAR y $$. */
function interpolate(text: string, vars: Record<string, string | undefined>, warn: (v: string) => void, fail: (m: string) => void): string {
  return text
    .split('\n')
    .map((line) => {
      if (/^\s*#/.test(line)) return line
      return line.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?)([-?+])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, a, colon, op, word, b) => {
        if (all === '$$') return '$'
        const name = a ?? b
        const v = vars[name]
        const empty = v === undefined || (colon && v === '')
        if (op === '-') return empty ? word : v!
        if (op === '+') return empty ? '' : word
        if (op === '?') {
          if (empty) fail(`required variable ${name} is missing a value: ${word || `${name} is not set`}`)
          return v ?? ''
        }
        if (v === undefined) warn(name)
        return v ?? ''
      })
    })
    .join('\n')
}

function asList(v: unknown): string[] {
  if (v === undefined || v === null) return []
  return Array.isArray(v) ? v.map(String) : [String(v)]
}

function envOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (Array.isArray(v)) {
    for (const e of v.map(String)) {
      const i = e.indexOf('=')
      if (i >= 0) out[e.slice(0, i)] = e.slice(i + 1)
    }
  } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) out[k] = x === null ? '' : String(x)
  return out
}

/** Lee el proyecto: el archivo, .env, las variables y el modelo normalizado. */
function loadProject(ctx: CommandContext, opts: { file?: string; project?: string; envFile?: string }): Project | string {
  const sys = ctx.sys
  let path: string | undefined
  if (opts.file) path = ctx.sh.resolve(opts.file)
  else {
    // Como Compose: busca en la carpeta actual y en las de arriba.
    let dir = ctx.sh.cwd
    for (;;) {
      const hit = FILES.map((f) => `${dir === '/' ? '' : dir}/${f}`).find((f) => sys.vfs.exists(f))
      if (hit) {
        path = hit
        break
      }
      if (dir === '/') break
      dir = dir.slice(0, dir.lastIndexOf('/')) || '/'
    }
  }
  if (!path) return 'no configuration file provided: not found'
  let raw: string
  try {
    raw = sys.vfs.readFile(path, ctx.sh.cred)
  } catch {
    return `open ${path}: no such file or directory`
  }
  const dir = path.slice(0, path.lastIndexOf('/')) || '/'
  const warnings: string[] = []
  // Variables: las del shell (exportadas) le ganan a las del archivo .env.
  const vars: Record<string, string | undefined> = {}
  const envPath = opts.envFile ? ctx.sh.resolve(opts.envFile) : `${dir}/.env`
  try {
    Object.assign(vars, parseEnvFile(sys.vfs.readFile(envPath, ctx.sh.cred)))
  } catch {
    if (opts.envFile) return `couldn't find env file: ${envPath}`
  }
  for (const k of ctx.sh.exported) vars[k] = ctx.sh.getVar(k)
  const unset = new Set<string>()
  let failure: string | undefined
  const text = interpolate(raw, vars, (v) => unset.add(v), (m) => (failure ??= m))
  if (failure) return failure
  for (const v of unset) warnings.push(`The "${v}" variable is not set. Defaulting to a blank string.`)
  const v = validateCompose(text)
  const errs = v.diagnostics.filter((d) => d.severity === 'error')
  if (errs.length) {
    const e = errs[0]
    const en = /\(compose: ([^)]+)\)/.exec(e.message)?.[1]
    if (/YAML|sangr|":"|comillas|clave repetida/i.test(e.message)) return `yaml: line ${e.line}: ${/\(([^)]+)\)$/.exec(e.message)?.[1] ?? e.message}`
    return `validating ${path}: ${en ?? e.message}`
  }
  const data = (parseYamlText(text) ?? {}) as Record<string, unknown>
  if ('version' in data) warnings.push(`${path}: the attribute \`version\` is obsolete, it will be ignored, please remove it to avoid potential confusion`)
  const name = (opts.project ?? (typeof data.name === 'string' ? data.name : undefined) ?? vars.COMPOSE_PROJECT_NAME ?? dir.split('/').pop() ?? 'proyecto').toLowerCase().replace(/[^a-z0-9_-]/g, '')
  const proj: Project = { name, dir, file: path, services: new Map(), networks: new Map(), volumes: new Map(), warnings }
  for (const [k, n] of Object.entries((data.networks ?? {}) as Record<string, Record<string, unknown> | null>)) {
    const ext = !!n?.external
    proj.networks.set(k, { real: typeof n?.name === 'string' ? n.name : ext ? k : `${name}_${k}`, external: ext })
  }
  for (const [k, n] of Object.entries((data.volumes ?? {}) as Record<string, Record<string, unknown> | null>)) {
    const ext = !!n?.external
    proj.volumes.set(k, { real: typeof n?.name === 'string' ? n.name : ext ? k : `${name}_${k}`, external: ext })
  }
  for (const [sname, raw0] of Object.entries((data.services ?? {}) as Record<string, Record<string, unknown>>)) {
    const s = raw0 ?? {}
    const env: Record<string, string> = {}
    for (const f of asList(s.env_file)) {
      try {
        Object.assign(env, parseEnvFile(sys.vfs.readFile(normalizePath(f, dir), ctx.sh.cred)))
      } catch {
        return `env file ${normalizePath(f, dir)} not found: stat ${normalizePath(f, dir)}: no such file or directory`
      }
    }
    Object.assign(env, envOf(s.environment))
    const volumes: Mount[] = []
    for (const vol of (Array.isArray(s.volumes) ? s.volumes : []) as unknown[]) {
      if (typeof vol === 'string') {
        const [src, dst, mode] = vol.split(':')
        if (!dst) volumes.push({ type: 'volume', source: hex64(`anon:${name}:${sname}:${src}`), target: src, ro: false })
        else if (/^[./~]/.test(src)) volumes.push({ type: 'bind', source: normalizePath(src.replace(/^~/, ctx.sh.home), dir), target: dst, ro: /ro/.test(mode ?? '') })
        else volumes.push({ type: 'volume', source: proj.volumes.get(src)?.real ?? `${name}_${src}`, target: dst, ro: /ro/.test(mode ?? '') })
      } else if (vol && typeof vol === 'object') {
        const o = vol as Record<string, unknown>
        const type = (o.type as Mount['type']) ?? 'volume'
        const src = String(o.source ?? '')
        volumes.push({ type, source: type === 'bind' ? normalizePath(src, dir) : src ? (proj.volumes.get(src)?.real ?? `${name}_${src}`) : hex64(`anon:${name}:${sname}:${String(o.target)}`), target: String(o.target), ro: !!o.read_only })
      }
    }
    const nets = Array.isArray(s.networks) ? s.networks.map((n) => ({ name: String(n), aliases: [] as string[] })) : s.networks && typeof s.networks === 'object' ? Object.entries(s.networks as Record<string, { aliases?: string[] } | null>).map(([n, c]) => ({ name: n, aliases: c?.aliases ?? [] })) : [{ name: 'default', aliases: [] }]
    if (nets.some((n) => n.name === 'default') && !proj.networks.has('default')) proj.networks.set('default', { real: `${name}_default`, external: false })
    const deps = Array.isArray(s.depends_on) ? s.depends_on.map((d) => ({ svc: String(d), cond: 'service_started', required: true })) : s.depends_on && typeof s.depends_on === 'object' ? Object.entries(s.depends_on as Record<string, { condition?: string; required?: boolean }>).map(([d, c]) => ({ svc: d, cond: c?.condition ?? 'service_started', required: c?.required !== false })) : []
    const hcRaw = s.healthcheck as Record<string, unknown> | undefined
    const test = hcRaw ? (Array.isArray(hcRaw.test) ? hcRaw.test.map(String) : typeof hcRaw.test === 'string' ? ['CMD-SHELL', hcRaw.test] : undefined) : undefined
    const build = s.build === undefined ? undefined : typeof s.build === 'string' ? { context: normalizePath(s.build, dir), args: {} } : { context: normalizePath(String((s.build as Record<string, unknown>).context ?? '.'), dir), dockerfile: (s.build as Record<string, unknown>).dockerfile as string | undefined, target: (s.build as Record<string, unknown>).target as string | undefined, args: envOf((s.build as Record<string, unknown>).args) }
    const deploy = (s.deploy as { resources?: { limits?: { memory?: string; cpus?: string | number } } } | undefined)?.resources?.limits
    const svc: Svc = {
      name: sname,
      image: typeof s.image === 'string' ? s.image : undefined,
      build,
      containerName: typeof s.container_name === 'string' ? s.container_name : undefined,
      command: s.command === undefined ? undefined : Array.isArray(s.command) ? s.command.map(String) : shlex(String(s.command)),
      entrypoint: s.entrypoint === undefined ? undefined : Array.isArray(s.entrypoint) ? s.entrypoint.map(String) : shlex(String(s.entrypoint)),
      env,
      ports: asList(s.ports).map((p) => (typeof p === 'object' ? `${(p as { published?: number }).published}:${(p as { target?: number }).target}` : p)),
      volumes,
      networks: nets.map((n) => ({ name: proj.networks.get(n.name)?.real ?? `${name}_${n.name}`, aliases: n.aliases })),
      dependsOn: deps,
      restart: s.restart === false ? 'no' : String(s.restart ?? 'no'),
      healthcheck: test ? { test, interval: hcRaw!.interval as string | undefined, timeout: hcRaw!.timeout as string | undefined, retries: hcRaw!.retries as number | undefined, startPeriod: hcRaw!.start_period as string | undefined } : hcRaw?.disable ? { test: ['NONE'] } : undefined,
      user: s.user !== undefined ? String(s.user) : undefined,
      workdir: typeof s.working_dir === 'string' ? s.working_dir : undefined,
      memMb: deploy?.memory ? memBytesMb(String(deploy.memory)) : s.mem_limit ? memBytesMb(String(s.mem_limit)) : undefined,
      cpus: deploy?.cpus ? Number(deploy.cpus) : s.cpus ? Number(s.cpus) : undefined,
      profiles: asList(s.profiles),
      labels: envOf(s.labels),
      hostname: typeof s.hostname === 'string' ? s.hostname : undefined,
      hash: '',
    }
    svc.hash = hex64(JSON.stringify({ ...svc, hash: undefined }))
    proj.services.set(sname, svc)
  }
  return proj
}

// ---------------------------------------------------------------------------------------
// La salida
// ---------------------------------------------------------------------------------------

interface Line {
  kind: string
  name: string
  status: string
  time: number
  error?: boolean
}

function render(lines: Line[], head = 'Running'): string {
  const done = lines.filter((l) => !l.error).length
  const w = Math.max(...lines.map((l) => `${l.kind} ${l.name}`.length)) + 2
  return `[+] ${head} ${done}/${lines.length}\n${lines.map((l) => ` ${l.error ? '✘' : '✔'} ${`${l.kind} ${l.name}`.padEnd(w)}${l.status.padEnd(14)}${l.time.toFixed(1)}s`).join('\n')}\n`
}

function warnText(ctx: CommandContext, p: Project) {
  for (const w of p.warnings) ctx.err(`WARN[0000] ${w}\n`)
}

/** Los contenedores de un proyecto, por servicio. */
function projectContainers(st: DockerState, project: string): Container[] {
  return st.containers.filter((c) => c.compose?.project === project)
}

/** Qué servicios levantar: los pedidos (o todos los del perfil) y sus dependencias. */
function selection(p: Project, names: string[], profiles: string[]): Svc[] | string {
  const active = (s: Svc) => !s.profiles.length || s.profiles.some((x) => profiles.includes(x))
  for (const n of names) if (!p.services.has(n)) return `no such service: ${n}`
  const out = new Set<string>()
  const add = (n: string, explicit: boolean) => {
    const s = p.services.get(n)
    if (!s || out.has(n) || (!explicit && !active(s))) return
    for (const d of s.dependsOn) add(d.svc, true)
    out.add(n)
  }
  for (const s of p.services.values()) if (names.length ? names.includes(s.name) : active(s)) add(s.name, names.includes(s.name))
  return [...out].map((n) => p.services.get(n)!)
}

/** Espera a que el healthcheck de un contenedor diga healthy (o falle), haciendo pasar el tiempo. */
async function waitHealthy(host: System, c: Container): Promise<'healthy' | 'unhealthy' | 'exited'> {
  const iv = (durationMs(c.healthcheck?.interval) ?? 30_000) / 1000
  for (let i = 0; i < 40; i++) {
    if (c.state !== 'running') return 'exited'
    if (c.health?.status === 'healthy') return 'healthy'
    if (c.health?.status === 'unhealthy') return 'unhealthy'
    for (const h of System.sleepHooks) h(host, iv)
    if (c.health) {
      await checkHealth(c)
      c.health.next = vnow() + iv * 1000
    }
  }
  return c.health?.status === 'healthy' ? 'healthy' : 'unhealthy'
}

async function up(ctx: CommandContext, st: DockerState, p: Project, args: string[], profiles: string[]): Promise<number> {
  const host = ctx.sys
  const detach = args.includes('-d') || args.includes('--detach')
  const forceBuild = args.includes('--build')
  const forceRecreate = args.includes('--force-recreate')
  const noDeps = args.includes('--no-deps')
  const names = args.filter((a) => !a.startsWith('-'))
  let svcs = selection(p, names, profiles)
  if (typeof svcs === 'string') {
    ctx.err(`${svcs}\n`)
    return 1
  }
  if (noDeps) svcs = svcs.filter((s) => !names.length || names.includes(s.name))
  // Orden: primero las dependencias.
  const ordered: Svc[] = []
  const visit = (s: Svc) => {
    if (ordered.includes(s)) return
    for (const d of s.dependsOn) {
      const dep = p.services.get(d.svc)
      if (dep && svcs.includes(dep)) visit(dep)
    }
    ordered.push(s)
  }
  for (const s of svcs) visit(s)

  // Imágenes: bajar las que faltan y construir las que tienen build.
  const pulls: Line[] = []
  for (const s of ordered) {
    if (s.build) continue
    if (!s.image) continue
    if (findLocal(st, s.image)) continue
    let errText = ''
    const got = pullImage({ ...ctx, out: () => undefined, err: (x: string) => (errText += x) } as unknown as CommandContext, st, s.image, true)
    if (!got) {
      pulls.push({ kind: '', name: s.name, status: 'Error', time: 1.1, error: true })
      ctx.err(render(pulls, 'Pulling') + `Error response from daemon: ${errText.replace(/^Error response from daemon: /, '').trim()}\n`)
      return 1
    }
    pulls.push({ kind: '', name: s.name, status: 'Pulled', time: 3.2 + pulls.length })
  }
  if (pulls.length) ctx.err(render(pulls.map((l) => ({ ...l, kind: l.name, name: '' })), 'Pulling').replace(/✔  +/g, (m) => m))
  for (const s of ordered) {
    if (!s.build) continue
    const tag = s.image ?? `${p.name}-${s.name}`
    if (findLocal(st, tag) && !forceBuild) continue
    const bargs = ['-t', tag, ...(s.build.dockerfile ? ['-f', `${s.build.context}/${s.build.dockerfile}`] : []), ...(s.build.target ? ['--target', s.build.target] : []), ...Object.entries(s.build.args).flatMap(([k, v]) => ['--build-arg', `${k}=${v}`]), s.build.context]
    const code = await cmdBuild(ctx, st, bargs)
    if (code !== 0) return code
    ctx.err(` ✔ ${s.name}  Built\n`)
  }

  const lines: Line[] = []
  // Redes y volúmenes del proyecto.
  for (const [, n] of p.networks) {
    if (!ordered.some((s) => s.networks.some((x) => x.name === n.real))) continue
    if (st.networks.has(n.real)) continue
    if (n.external) {
      ctx.err(`network ${n.real} declared as external, but could not be found\n`)
      return 1
    }
    const net = newNetwork(st, n.real, { 'com.docker.compose.project': p.name, 'com.docker.compose.network': n.real.replace(`${p.name}_`, '') })
    ensureIface(host, net, true)
    lines.push({ kind: 'Network', name: n.real, status: 'Created', time: 0.1 })
  }
  for (const [, v] of p.volumes) {
    if (!ordered.some((s) => s.volumes.some((m) => m.source === v.real))) continue
    if (st.volumes.has(v.real)) continue
    if (v.external) {
      ctx.err(`external volume "${v.real}" not found\n`)
      return 1
    }
    st.volumes.set(v.real, { name: v.real, created: new Date(vnow()).toISOString(), labels: { 'com.docker.compose.project': p.name, 'com.docker.compose.volume': v.real.replace(`${p.name}_`, '') }, anonymous: false })
    host.vfs.mkdirp(`/var/lib/docker/volumes/${v.real}/_data`, ROOT_CRED)
    lines.push({ kind: 'Volume', name: v.real, status: 'Created', time: 0.0 })
  }

  let t = 0.2
  for (const s of ordered) {
    const cname = s.containerName ?? `${p.name}-${s.name}-1`
    // Dependencias: esperar lo que pide cada condición.
    for (const d of s.dependsOn) {
      const dep = projectContainers(st, p.name).find((c) => c.compose!.service === d.svc)
      if (!dep) {
        if (d.required) {
          ctx.err(`service "${s.name}" depends on undefined service "${d.svc}": invalid compose project\n`)
          return 1
        }
        continue
      }
      if (d.cond === 'service_healthy') {
        if (!dep.healthcheck || dep.healthcheck.test[0] === 'NONE') {
          ctx.err(render(lines) + `dependency failed to start: container ${dep.name} has no healthcheck configured\n`)
          return 1
        }
        const was = dep.health?.status
        const r = await waitHealthy(host, dep)
        t += was === 'healthy' ? 0.1 : 5.4
        const l = lines.find((x) => x.name === dep.name)
        if (r !== 'healthy') {
          if (l) Object.assign(l, { status: 'Error', error: true, time: t })
          ctx.err(render(lines) + `dependency failed to start: container ${dep.name} ${r === 'exited' ? 'exited (1)' : 'is unhealthy'}\n`)
          return 1
        }
        if (l) Object.assign(l, { status: 'Healthy', time: t })
      }
      if (d.cond === 'service_completed_successfully') {
        if (dep.state === 'running') {
          ctx.err(render(lines) + `[simulador] ${dep.name} sigue corriendo: service_completed_successfully espera a que termine.\n`)
          return 1
        }
        if (dep.exitCode !== 0) {
          ctx.err(render(lines) + `service "${d.svc}" didn't complete successfully: exit ${dep.exitCode}\n`)
          return 1
        }
        const l = lines.find((x) => x.name === dep.name)
        if (l) l.status = 'Exited'
      }
    }
    const existing = st.containers.find((c) => c.name === cname)
    if (existing && !existing.compose) {
      ctx.err(`Error response from daemon: Conflict. The container name "/${cname}" is already in use by container "${existing.id}". You have to remove (or rename) that container to be able to reuse that name.\n`)
      return 1
    }
    const img = findLocal(st, s.build ? (s.image ?? `${p.name}-${s.name}`) : s.image!)!
    const sameImage = existing && existing.image.id === img.id
    if (existing && existing.compose && existing.compose.hash === s.hash && sameImage && !forceRecreate) {
      if (existing.state === 'running') {
        lines.push({ kind: 'Container', name: cname, status: 'Running', time: 0 })
        continue
      }
      await startContainer(host, st, existing)
      lines.push({ kind: 'Container', name: cname, status: 'Started', time: (t += 0.3) })
      continue
    }
    // Recrear: los volúmenes anónimos del contenedor viejo se reutilizan (Compose no los pierde).
    const keepAnon: Mount[] = []
    if (existing) {
      for (const m of existing.mounts) if (m.type === 'volume' && st.volumes.get(m.source)?.anonymous && !s.volumes.some((x) => x.target === m.target)) keepAnon.push(m)
      exitContainerQuiet(host, st, existing, 0)
      removeContainer(host, st, existing, false)
    }
    const ports = parsePorts(s.ports, img, false)
    if (typeof ports === 'string') {
      ctx.err(`${ports}\n`)
      return 1
    }
    const rm = /^(no|always|unless-stopped|on-failure)(?::(\d+))?$/.exec(s.restart)
    const created = createContainer(st, {
      name: cname,
      image: img,
      imageRef: s.image ?? `${p.name}-${s.name}`,
      cmd: s.command,
      entrypoint: s.entrypoint,
      env: s.env,
      ports,
      mounts: [...s.volumes, ...keepAnon],
      networks: s.networks.map((n) => ({ name: n.name, aliases: [s.name, ...n.aliases] })),
      restart: { name: (rm?.[1] ?? 'no') as Container['restart']['name'], max: Number(rm?.[2] ?? 0) },
      memoryMb: s.memMb,
      cpus: s.cpus,
      user: s.user,
      workdir: s.workdir,
      hostname: s.hostname,
      labels: { ...s.labels, 'com.docker.compose.project': p.name, 'com.docker.compose.service': s.name, 'com.docker.compose.container-number': '1', 'com.docker.compose.project.working_dir': p.dir, 'com.docker.compose.project.config_files': p.file },
      healthcheck: s.healthcheck,
      autoRemove: false,
      compose: { project: p.name, service: s.name, number: 1, workdir: p.dir, configFiles: p.file },
    })
    if (typeof created === 'string') {
      ctx.err(`Error response from daemon: ${created}\n`)
      return 1
    }
    created.compose!.hash = s.hash
    for (const port of ports) {
      const other = st.containers.find((c) => c !== created && c.state === 'running' && c.ports.some((x) => x.hostPort === port.hostPort))
      if (other) {
        lines.push({ kind: 'Container', name: cname, status: 'Error', time: t + 0.1, error: true })
        ctx.err(render(lines) + `Error response from daemon: failed to set up container networking: driver failed programming external connectivity on endpoint ${cname} (${created.id}): Bind for 0.0.0.0:${port.hostPort} failed: port is already allocated\n`)
        return 1
      }
    }
    await startContainer(host, st, created)
    if (created.startError) {
      lines.push({ kind: 'Container', name: cname, status: 'Error', time: t + 0.1, error: true })
      ctx.err(render(lines) + `Error response from daemon: ${startErrorText(created)}\n`)
      return 1
    }
    lines.push({ kind: 'Container', name: cname, status: existing ? 'Recreated' : detach ? 'Started' : 'Created', time: (t += 0.3) })
  }
  warnText(ctx, p)
  ctx.err(render(lines))
  if (!detach) {
    const cs = ordered.map((s) => st.containers.find((c) => c.name === (s.containerName ?? `${p.name}-${s.name}-1`))!).filter(Boolean)
    ctx.out(`Attaching to ${cs.map((c) => c.name.replace(`${p.name}-`, '')).join(', ')}\n`)
    ctx.out(prefixed(cs, p.name, false))
    ctx.err('[simulador] docker compose up sin -d se queda mostrando los registros; en una terminal real se corta con Ctrl+C (y eso para los contenedores). Usá -d para dejarlos en segundo plano.\n')
  }
  return 0
}

/** Registros con el prefijo de cada servicio: "db-1  | ...". */
function prefixed(cs: Container[], project: string, ts: boolean, tail?: number): string {
  const names = cs.map((c) => (c.compose ? `${c.compose.service}-${c.compose.number}` : c.name.replace(`${project}-`, '')))
  const w = Math.max(...names.map((n) => n.length))
  let out = ''
  cs.forEach((c, i) => {
    const logs = tail !== undefined ? c.logs.slice(-tail) : c.logs
    for (const l of logs) out += `${names[i].padEnd(w)}  | ${ts ? new Date(l.t).toISOString() + ' ' : ''}${l.line}\n`
  })
  return out
}

async function compose(ctx: CommandContext, st: DockerState, args: string[]): Promise<number> {
  const host = ctx.sys
  // Opciones globales de compose (antes del subcomando).
  const g: { file?: string; project?: string; envFile?: string; profiles: string[] } = { profiles: (ctx.sh.getVar('COMPOSE_PROFILES') ?? '').split(',').filter(Boolean) }
  let i = 0
  for (; i < args.length; i++) {
    const a = args[i]
    if (a === '-f' || a === '--file') g.file = args[++i]
    else if (a === '-p' || a === '--project-name') g.project = args[++i]
    else if (a === '--env-file') g.envFile = args[++i]
    else if (a === '--profile') g.profiles.push(args[++i])
    else if (a.startsWith('--profile=')) g.profiles.push(a.slice(10))
    else if (a.startsWith('-f=') || a.startsWith('--file=')) g.file = a.split('=')[1]
    else if (a === '--project-directory') i++
    else break
  }
  const sub = args[i]
  const rest = args.slice(i + 1)
  if (!sub || sub === '--help') {
    ctx.out('\nUsage:  docker compose [OPTIONS] COMMAND\n\nDefine and run multi-container applications with Docker\n\nCommands:\n  build       Build or rebuild services\n  config      Parse, resolve and render compose file in canonical format\n  down        Stop and remove containers, networks\n  exec        Execute a command in a running container\n  images      List images used by the created containers\n  logs        View output from containers\n  ls          List running compose projects\n  ps          List containers\n  pull        Pull service images\n  restart     Restart service containers\n  run         Run a one-off command on a service\n  start       Start services\n  stop        Stop services\n  top         Display the running processes\n  up          Create and start containers\n  version     Show the Docker Compose version information\n')
    return 0
  }
  if (sub === 'version') {
    ctx.out('Docker Compose version v2.40.3\n')
    return 0
  }
  if (sub === 'ls') {
    const projects = new Map<string, Container[]>()
    for (const c of st.containers) if (c.compose) projects.set(c.compose.project, [...(projects.get(c.compose.project) ?? []), c])
    ctx.out(table([['NAME', 'STATUS', 'CONFIG FILES'], ...[...projects].map(([n, cs]) => [n, `running(${cs.filter((c) => c.state === 'running').length})`, cs[0].compose!.configFiles])]))
    return 0
  }
  const p = loadProject(ctx, g)
  if (typeof p === 'string') {
    ctx.err(`${p}\n`)
    return 1
  }
  const mine = () => projectContainers(st, p.name)
  const pick = (names: string[]) => {
    const cs = mine().filter((c) => !names.length || names.includes(c.compose!.service))
    return cs.sort((a, b) => a.compose!.service.localeCompare(b.compose!.service))
  }
  const names = rest.filter((a) => !a.startsWith('-'))
  switch (sub) {
    case 'up':
      return up(ctx, st, p, rest, g.profiles)
    case 'config': {
      warnText(ctx, p)
      if (rest.includes('--services')) {
        ctx.out([...p.services.keys()].join('\n') + '\n')
        return 0
      }
      ctx.out(configYaml(p))
      return 0
    }
    case 'build': {
      for (const s of p.services.values()) {
        if (!s.build || (names.length && !names.includes(s.name))) continue
        const code = await cmdBuild(ctx, st, ['-t', s.image ?? `${p.name}-${s.name}`, ...(rest.includes('--no-cache') ? ['--no-cache'] : []), ...(s.build.dockerfile ? ['-f', `${s.build.context}/${s.build.dockerfile}`] : []), ...(s.build.target ? ['--target', s.build.target] : []), s.build.context])
        if (code) return code
        ctx.err(` ✔ ${s.name}  Built\n`)
      }
      return 0
    }
    case 'pull': {
      const lines: Line[] = []
      for (const s of p.services.values()) {
        if (!s.image || s.build || (names.length && !names.includes(s.name))) continue
        const ok = pullImage({ ...ctx, out: () => undefined } as unknown as CommandContext, st, s.image, true)
        lines.push({ kind: s.name, name: '', status: ok ? 'Pulled' : 'Error', time: 2.1, error: !ok })
      }
      ctx.err(render(lines, 'Pulling'))
      return lines.some((l) => l.error) ? 1 : 0
    }
    case 'ps': {
      const all = rest.includes('-a') || rest.includes('--all')
      const cs = pick(names).filter((c) => all || c.state === 'running' || c.state === 'restarting')
      if (rest.includes('-q')) {
        ctx.out(cs.map((c) => c.id + '\n').join(''))
        return 0
      }
      const fmt = rest[rest.indexOf('--format') + 1]
      if (rest.includes('--format') && fmt === 'json') {
        ctx.out(cs.map((c) => JSON.stringify({ Name: c.name, Service: c.compose!.service, State: c.state, Health: c.health?.status ?? '', ExitCode: c.exitCode, Publishers: c.ports.map((x) => ({ URL: x.hostIp, TargetPort: x.containerPort, PublishedPort: x.hostPort, Protocol: x.proto })) })).join('\n') + '\n')
        return 0
      }
      ctx.out(table([['NAME', 'IMAGE', 'COMMAND', 'SERVICE', 'CREATED', 'STATUS', 'PORTS'], ...cs.map((c) => [c.name, c.imageRef, `"${[...c.entrypoint, ...c.cmd].join(' ').slice(0, 20)}${[...c.entrypoint, ...c.cmd].join(' ').length > 20 ? '…' : ''}"`, c.compose!.service, `${ago(c.created)} ago`, statusText(c), portsText(c)])]))
      return 0
    }
    case 'logs': {
      const ti = rest.findIndex((a) => a === '--tail' || a === '-n')
      const tailV = ti >= 0 ? rest[ti + 1] : rest.find((a) => a.startsWith('--tail='))?.slice(7)
      const tail = tailV !== undefined && tailV !== 'all' ? Number(tailV) : undefined
      const cs = pick(names.filter((n, k) => !(ti >= 0 && rest.indexOf(n) === ti + 1 && k >= 0)))
      ctx.out(prefixed(cs, p.name, rest.includes('-t') || rest.includes('--timestamps'), tail))
      if (rest.includes('-f') || rest.includes('--follow')) ctx.err('[simulador] docker compose logs -f se queda mostrando líneas nuevas; acá termina enseguida.\n')
      return 0
    }
    case 'exec': {
      const flags: string[] = []
      let j = 0
      for (; j < rest.length; j++) {
        const a = rest[j]
        if (!a.startsWith('-')) break
        if (a === '-T') continue
        if (['-u', '--user', '-w', '--workdir', '-e', '--env'].includes(a)) flags.push(a, rest[++j])
        else flags.push(a)
      }
      const svc = rest[j]
      const c = mine().find((x) => x.compose!.service === svc)
      if (!svc || !p.services.has(svc)) {
        ctx.err(`service "${svc ?? ''}" is not running\n`)
        return 1
      }
      if (!c || c.state !== 'running') {
        ctx.err(`service "${svc}" is not running\n`)
        return 1
      }
      const tty = ctx.isTTY && !rest.includes('-T') ? ['-it'] : []
      return (await ctx.sh.invoke(['docker', 'exec', ...tty, ...flags, c.name, ...rest.slice(j + 1)], { stdin: ctx.stdin, out: ctx.out, err: ctx.err, isTTY: ctx.isTTY })) as number
    }
    case 'run': {
      const svcName = names[0]
      const s = svcName ? p.services.get(svcName) : undefined
      if (!s) {
        ctx.err(`no such service: ${svcName ?? ''}\n`)
        return 1
      }
      const after = rest.slice(rest.indexOf(svcName) + 1)
      for (const d of s.dependsOn) if (!mine().some((c) => c.compose!.service === d.svc && c.state === 'running')) {
        const code = await up(ctx, st, p, ['-d', d.svc], g.profiles)
        if (code) return code
      }
      const img = findLocal(st, s.image ?? `${p.name}-${s.name}`) ?? (s.image && !s.build ? pullImage({ ...ctx, out: () => undefined } as unknown as CommandContext, st, s.image, true) : undefined)
      if (!img) {
        ctx.err(`[simulador] Primero construí o bajá la imagen del servicio (docker compose build / pull).\n`)
        return 1
      }
      const c = createContainer(st, { name: `${p.name}-${s.name}-run-${hex64(String(vnow())).slice(0, 12)}`, image: img, imageRef: s.image ?? `${p.name}-${s.name}`, cmd: after.length ? after : s.command, entrypoint: s.entrypoint, env: s.env, ports: [], mounts: s.volumes, networks: s.networks.map((n) => ({ name: n.name, aliases: [] })), restart: { name: 'no', max: 0 }, labels: {}, autoRemove: rest.includes('--rm'), user: s.user, workdir: s.workdir, compose: { project: p.name, service: s.name, number: 1, workdir: p.dir, configFiles: p.file } })
      if (typeof c === 'string') {
        ctx.err(`${c}\n`)
        return 1
      }
      await startContainer(host, st, c)
      for (const l of c.logs) (l.err ? ctx.err : ctx.out)(l.line + '\n')
      const code = c.exitCode
      if (c.state === 'running') exitContainerQuiet(host, st, c, 0)
      if (rest.includes('--rm')) removeContainer(host, st, c, true)
      return c.startError ? c.startError.code : code
    }
    case 'stop':
    case 'start':
    case 'restart':
    case 'kill': {
      const lines: Line[] = []
      for (const c of pick(names).reverse()) {
        if (sub !== 'start' && (c.state === 'running' || c.state === 'restarting')) {
          c.stoppedByUser = sub !== 'restart'
          exitContainerQuiet(host, st, c, sub === 'kill' ? 137 : 0)
        }
        if (sub === 'start' || sub === 'restart') await startContainer(host, st, c)
        lines.push({ kind: 'Container', name: c.name, status: { stop: 'Stopped', start: 'Started', restart: 'Started', kill: 'Killed' }[sub], time: 0.4 })
      }
      if (lines.length) ctx.err(render(lines))
      return 0
    }
    case 'down': {
      const lines: Line[] = []
      const cs = mine()
      for (const c of [...cs].reverse()) {
        if (c.state === 'running' || c.state === 'restarting') {
          exitContainerQuiet(host, st, c, 0)
          lines.push({ kind: 'Container', name: c.name, status: 'Stopped', time: 0.3 })
        }
        removeContainer(host, st, c, rest.includes('-v') || rest.includes('--volumes'))
        const l = lines.find((x) => x.name === c.name)
        if (l) l.status = 'Removed'
        else lines.push({ kind: 'Container', name: c.name, status: 'Removed', time: 0.1 })
      }
      for (const [, n] of p.networks) {
        if (n.external || !st.networks.has(n.real)) continue
        st.networks.delete(n.real)
        lines.push({ kind: 'Network', name: n.real, status: 'Removed', time: 0.2 })
      }
      if (rest.includes('-v') || rest.includes('--volumes')) {
        for (const [, v] of p.volumes) {
          if (v.external || !st.volumes.has(v.real)) continue
          st.volumes.delete(v.real)
          try {
            host.vfs.removeTree(`/var/lib/docker/volumes/${v.real}`, ROOT_CRED)
          } catch {
            // ya no estaba
          }
          lines.push({ kind: 'Volume', name: v.real, status: 'Removed', time: 0.0 })
        }
      }
      if (rest.includes('--rmi')) {
        for (const s of p.services.values()) {
          const img = s.build ? findLocal(st, s.image ?? `${p.name}-${s.name}`) : rest[rest.indexOf('--rmi') + 1] === 'all' && s.image ? findLocal(st, s.image) : undefined
          if (!img) continue
          st.images = st.images.filter((x) => x !== img)
          lines.push({ kind: 'Image', name: img.refs[0] ?? short(img.id), status: 'Removed', time: 0.1 })
        }
      }
      if (lines.length) ctx.err(render(lines))
      return 0
    }
    case 'images': {
      const cs = mine()
      ctx.out(table([['CONTAINER', 'REPOSITORY', 'TAG', 'PLATFORM', 'IMAGE ID', 'SIZE', 'CREATED'], ...cs.map((c) => {
        const ref = c.image.refs[0] ?? '<none>:<none>'
        return [c.name, ref.slice(0, ref.lastIndexOf(':')), ref.slice(ref.lastIndexOf(':') + 1), 'linux/amd64', short(c.image.id), `${Math.round(c.image.sizeMb)}MB`, `${ago(Date.parse(c.image.created))} ago`]
      })]))
      return 0
    }
    case 'top': {
      for (const c of pick(names).filter((x) => x.state === 'running')) {
        ctx.out(`${c.name}\n`)
        await ctx.sh.invoke(['docker', 'top', c.name], { stdin: ctx.stdin, out: ctx.out, err: ctx.err, isTTY: ctx.isTTY })
        ctx.out('\n')
      }
      return 0
    }
    default:
      ctx.err(`unknown docker command: "compose ${sub}"\n`)
      return 1
  }
}

/** docker compose config: el modelo ya resuelto (variables reemplazadas, rutas absolutas). */
function configYaml(p: Project): string {
  let out = `name: ${p.name}\nservices:\n`
  for (const s of p.services.values()) {
    out += `  ${s.name}:\n`
    if (s.build) out += `    build:\n      context: ${s.build.context}\n      dockerfile: ${s.build.dockerfile ?? 'Dockerfile'}\n`
    if (s.command) out += `    command:\n${s.command.map((c) => `      - ${c}\n`).join('')}`
    if (s.dependsOn.length) out += `    depends_on:\n${s.dependsOn.map((d) => `      ${d.svc}:\n        condition: ${d.cond}\n        required: ${d.required}\n`).join('')}`
    if (Object.keys(s.env).length) out += `    environment:\n${Object.entries(s.env).map(([k, v]) => `      ${k}: ${/^[\w./:-]*$/.test(v) && v ? v : JSON.stringify(v)}\n`).join('')}`
    if (s.healthcheck) out += `    healthcheck:\n      test:\n${s.healthcheck.test.map((t) => `        - ${t}\n`).join('')}${s.healthcheck.interval ? `      interval: ${s.healthcheck.interval}\n` : ''}`
    if (s.image) out += `    image: ${s.image}\n`
    out += `    networks:\n${s.networks.map((n) => `      ${n.name.replace(`${p.name}_`, '')}: null\n`).join('')}`
    if (s.ports.length) out += `    ports:\n${s.ports.map((x) => {
      const m = /^(?:([\d.]+):)?(\d+):(\d+)(?:\/(\w+))?$/.exec(x)
      return m ? `      - mode: ingress\n${m[1] ? `        host_ip: ${m[1]}\n` : ''}        target: ${m[3]}\n        published: "${m[2]}"\n        protocol: ${m[4] ?? 'tcp'}\n` : `      - ${x}\n`
    }).join('')}`
    if (s.profiles.length) out += `    profiles:\n${s.profiles.map((x) => `      - ${x}\n`).join('')}`
    if (s.restart !== 'no') out += `    restart: ${s.restart}\n`
    if (s.volumes.length) out += `    volumes:\n${s.volumes.map((v) => `      - type: ${v.type}\n        source: ${v.type === 'volume' ? v.source.replace(`${p.name}_`, '') : v.source}\n        target: ${v.target}\n${v.ro ? '        read_only: true\n' : ''}`).join('')}`
  }
  out += `networks:\n${[...p.networks].map(([k, n]) => `  ${k}:\n    name: ${n.real}\n`).join('')}`
  if (p.volumes.size) out += `volumes:\n${[...p.volumes].map(([k, v]) => `  ${k}:\n    name: ${v.real}\n`).join('')}`
  return out
}

DOCKER_SUBCOMMANDS['compose'] = (ctx, st, args) => compose(ctx, st, args)
