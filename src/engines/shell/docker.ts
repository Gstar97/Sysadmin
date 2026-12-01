/**
 * Docker en el laboratorio simulado: el servicio (dockerd con containerd), el repositorio oficial,
 * las imágenes, los contenedores (cada uno es un equipo liviano con su IP, ver dockerboot.ts), los
 * volúmenes (guardados en el host en /var/lib/docker/volumes), las redes con su DNS interno y los
 * puertos publicados, que se abren aunque el firewall no los tenga (como el real). La salida y los
 * errores imitan a Docker Engine 29.
 */
import { register, Shell, Stdin, type CommandContext } from './shell'
import './apk'
import './pytools'
import { KERNEL_VERSION, System, SERVICE_PROCS, type NetIface } from './system'
import { ROOT_CRED, normalizePath } from './vfs'
import { endpointAt, INTERNET_FILES, PORT_FORWARDS, SERVERS } from './http'
import { INBOUND_BYPASS } from './hosts'
import { SERVICE_LISTEN } from './commands/net'
import { REPO_GATES, REPO_URLS } from './commands/pkg'
import { SERVICE_CHECKS, SERVICE_STOPS } from './commands/sysinfo'
import { ROCKY_PACKAGES, UBUNTU_PACKAGES, type PackageInfo } from './packages'
import type { DbServer } from './db/engine'
import { applyMounts, bootContainer, makeContainerSys, prepareImageFs, type AppSpec, type LocalImage, type Mount } from './dockerboot'
import { digestOf, displayRepo, findImage, hex64, parseRef, repoExists, type ImageConfig, type ImageSpec } from '../containers/images'

export const DOCKER_VERSION = '29.1.2'
export const CONTAINERD_VERSION = '2.2.0'
export const COMPOSE_VERSION = '2.40.3'
export const BUILDX_VERSION = '0.30.1'

// ---------------------------------------------------------------------------------------
// Paquetes y repositorio
// ---------------------------------------------------------------------------------------

function dockerPackages(distro: 'rocky' | 'ubuntu'): Record<string, PackageInfo> {
  const rel = DOCKER_VERSION
  return {
    'docker-ce': {
      summary: 'The open-source application container engine',
      version: rel,
      requires: ['docker-ce-cli', 'containerd.io'],
      services: [{ name: 'docker', description: 'Docker Application Container Engine', ports: [], enabledByDefault: distro === 'ubuntu', activeAfterInstall: distro === 'ubuntu' }],
      files: { '/etc/docker/': '', '/var/lib/docker/volumes/': '', '/usr/lib/systemd/system/docker.socket': '[Unit]\nDescription=Docker Socket for the API\n\n[Socket]\nListenStream=/run/docker.sock\nSocketMode=0660\nSocketUser=root\nSocketGroup=docker\n\n[Install]\nWantedBy=sockets.target\n' },
      commands: ['dockerd', 'docker-proxy'],
    },
    'docker-ce-cli': { summary: 'The open-source application container engine (client)', version: rel, commands: ['docker'] },
    'containerd.io': {
      summary: 'An industry-standard container runtime',
      version: CONTAINERD_VERSION,
      services: [{ name: 'containerd', description: 'containerd container runtime', ports: [], enabledByDefault: distro === 'ubuntu', activeAfterInstall: distro === 'ubuntu' }],
      files: { '/etc/containerd/config.toml': '#   Copyright 2018-2022 Docker Inc.\n\ndisabled_plugins = ["cri"]\n' },
      commands: ['containerd', 'ctr', 'runc', 'containerd-shim-runc-v2'],
    },
    'docker-buildx-plugin': { summary: 'Docker Buildx plugin extends build capabilities with BuildKit.', version: BUILDX_VERSION },
    'docker-compose-plugin': { summary: 'Docker Compose (V2) plugin for the Docker CLI.', version: COMPOSE_VERSION },
  }
}

const DOCKER_PKGS = ['docker-ce', 'docker-ce-cli', 'containerd.io', 'docker-buildx-plugin', 'docker-compose-plugin']
Object.assign(ROCKY_PACKAGES, dockerPackages('rocky'))
Object.assign(UBUNTU_PACKAGES, dockerPackages('ubuntu'))

function anyRepo(sys: System, dir: string, re: RegExp): boolean {
  try {
    return sys.vfs.readdir(dir, ROOT_CRED).some((f) => re.test(sys.vfs.readFile(`${dir}/${f}`, ROOT_CRED)))
  } catch {
    return false
  }
}
/** En Ubuntu, además del archivo del repositorio tiene que estar la clave que nombra (Signed-By / signed-by=). */
function aptDockerRepo(sys: System): boolean {
  const dir = '/etc/apt/sources.list.d'
  let files: string[]
  try {
    files = sys.vfs.readdir(dir, ROOT_CRED)
  } catch {
    return false
  }
  return files.some((f) => {
    const text = sys.vfs.readFile(`${dir}/${f}`, ROOT_CRED)
    if (!/download\.docker\.com/.test(text)) return false
    const key = /Signed-By:\s*(\S+)/i.exec(text)?.[1] ?? /signed-by=([^\s\]]+)/.exec(text)?.[1]
    return !key || sys.vfs.exists(key)
  })
}
const dockerRepo = (sys: System) => (sys.distro === 'rocky' ? anyRepo(sys, '/etc/yum.repos.d', /download\.docker\.com/) : aptDockerRepo(sys))
for (const p of DOCKER_PKGS) REPO_GATES[p] = { repo: 'docker-ce-stable', ok: dockerRepo }

/** El archivo que baja "dnf config-manager --add-repo" (o el de la documentación de Docker para Ubuntu). */
export const DOCKER_REPO_FILE = `[docker-ce-stable]
name=Docker CE Stable - $basearch
baseurl=https://download.docker.com/linux/rhel/$releasever/$basearch/stable
enabled=1
gpgcheck=1
gpgkey=https://download.docker.com/linux/rhel/gpg

[docker-ce-stable-debuginfo]
name=Docker CE Stable - Debuginfo $basearch
baseurl=https://download.docker.com/linux/rhel/$releasever/debug-$basearch/stable
enabled=0
gpgcheck=1
gpgkey=https://download.docker.com/linux/rhel/gpg
`

REPO_URLS['https://download.docker.com/linux/rhel/docker-ce.repo'] = ['docker-ce.repo', DOCKER_REPO_FILE]
INTERNET_FILES['https://download.docker.com/linux/ubuntu/gpg'] = '-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nmQINBFit2ioBEADhWpZ8/wvZ6hUTiXOwQHXMAlaFHcPH9hAtr4F1y2+OYdbtMuth\nlqqwp028AqyY+PRfVMtSYMbjuQuu5byyKR01BbqYhuS3jtqQmljZ/bJvXqnmiVXh\n38UuLa+z077PxyxQhu5BbqntTPQMfiyqEiU+BKbq2WmANUKQf+1AmZY/IruOXbnq\n=0YYh\n-----END PGP PUBLIC KEY BLOCK-----\n'
INTERNET_FILES['https://download.docker.com/linux/rhel/docker-ce.repo'] = DOCKER_REPO_FILE

System.installHooks['docker-ce'] = (sys) => {
  if (!sys.groups.has('docker')) sys.addGroup('docker')
}
SERVICE_PROCS['docker'] = { cmd: '/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock', comm: 'dockerd' }
SERVICE_PROCS['containerd'] = { cmd: '/usr/bin/containerd', comm: 'containerd' }

// ---------------------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------------------

interface Network {
  name: string
  id: string
  driver: 'bridge' | 'host' | 'none'
  subnet: string
  gateway: string
  prefix: number
  created: string
  labels: Record<string, string>
  internal: boolean
  builtin: boolean
  iface: string
  next: number
}

interface Volume {
  name: string
  created: string
  labels: Record<string, string>
  anonymous: boolean
  db?: DbServer
  /** Imágenes subidas a un registro que guarda en este volumen. */
  registry?: Map<string, LocalImage>
}

interface PortMap {
  hostIp: string
  hostPort: number
  containerPort: number
  proto: 'tcp' | 'udp'
}

interface NetAttach {
  network: string
  ip: string
  aliases: string[]
  mac: string
}

export interface Container {
  id: string
  name: string
  imageRef: string
  image: LocalImage
  created: number
  entrypoint: string[]
  cmd: string[]
  env: Record<string, string>
  user?: string
  workdir?: string
  ports: PortMap[]
  mounts: Mount[]
  networks: NetAttach[]
  restart: { name: 'no' | 'always' | 'unless-stopped' | 'on-failure'; max: number }
  memoryMb?: number
  cpus?: number
  labels: Record<string, string>
  hostname: string
  autoRemove: boolean
  healthcheck?: ImageConfig['healthcheck']
  state: 'created' | 'running' | 'exited' | 'restarting' | 'paused' | 'dead'
  exitCode: number
  startedAt?: number
  finishedAt?: number
  restartCount: number
  oomKilled: boolean
  /** Lo paró alguien (docker stop): unless-stopped no lo vuelve a levantar. */
  stoppedByUser: boolean
  logs: { t: number; err: boolean; line: string }[]
  sys?: System
  prepared: boolean
  health?: { status: 'starting' | 'healthy' | 'unhealthy'; failing: number; log: { start: number; code: number; out: string }[]; next?: number }
  hostPids: number[]
  lastTry?: number
  /** El almacén al que pertenece (Docker o el Podman de un usuario). */
  owner: DockerState
  /** Por qué no pudo arrancar (queda en estado created). */
  startError?: { code: number; msg: string; oci: boolean }
  /** Si lo creó docker compose: proyecto y servicio. */
  compose?: { project: string; service: string; number: number; workdir: string; configFiles: string; hash?: string }
}

export interface DockerState {
  images: LocalImage[]
  containers: Container[]
  volumes: Map<string, Volume>
  networks: Map<string, Network>
  seq: number
  /** Aplicaciones que hacen las imágenes construidas desde cada carpeta (del ejercicio). */
  apps: Record<string, AppSpec>
  /** Los contenedores que el ejercicio deja corriendo terminan de arrancar acá. */
  ready?: Promise<void>
  /** Registros que se aceptan por HTTP (insecure-registries de daemon.json). */
  insecure?: string[]
  /** Dónde guarda los volúmenes: /var/lib/docker o, con Podman sin root, ~/.local/share/containers/storage. */
  root: string
  /** Podman sin root: de qué usuario es. */
  podman?: { user: string; uid: number; gid: number; home: string }
}

/** La carpeta de un volumen en el equipo. */
export function volDir(st: DockerState, name: string): string {
  return `${st.root}/volumes/${name}/_data`
}

const STATE = new WeakMap<System, DockerState>()

/** El equipo con el que se está trabajando: su reloj avanza con sleep (healthchecks, reinicios). */
let CURRENT: System | undefined
export function vnow(): number {
  return CURRENT ? System.nowOf(CURRENT) : Date.now()
}
export function setDockerHost(sys: System) {
  CURRENT = sys
}

export function dockerState(sys: System): DockerState {
  let st = STATE.get(sys)
  if (!st) {
    st = { images: [], containers: [], volumes: new Map(), networks: new Map(), seq: 0, apps: {}, root: '/var/lib/docker' }
    const now = new Date(vnow() - 3600_000).toISOString()
    st.networks.set('bridge', { name: 'bridge', id: hex64(`${sys.hostname}:bridge`), driver: 'bridge', subnet: '172.17.0.0/16', gateway: '172.17.0.1', prefix: 16, created: now, labels: {}, internal: false, builtin: true, iface: 'docker0', next: 2 })
    st.networks.set('host', { name: 'host', id: hex64(`${sys.hostname}:host`), driver: 'host', subnet: '', gateway: '', prefix: 0, created: now, labels: {}, internal: false, builtin: true, iface: '', next: 0 })
    st.networks.set('none', { name: 'none', id: hex64(`${sys.hostname}:none`), driver: 'none', subnet: '', gateway: '', prefix: 0, created: now, labels: {}, internal: false, builtin: true, iface: '', next: 0 })
    STATE.set(sys, st)
  }
  return st
}

const short = (id: string) => id.replace(/^sha256:/, '').slice(0, 12)

const ADJ = ['admiring', 'agitated', 'amazing', 'bold', 'brave', 'clever', 'cool', 'eager', 'elegant', 'festive', 'focused', 'happy', 'hungry', 'jolly', 'keen', 'loving', 'modest', 'nifty', 'quirky', 'serene', 'sharp', 'stoic', 'vigilant', 'zealous']
const NAMES = ['albattani', 'bohr', 'curie', 'darwin', 'euclid', 'fermi', 'galileo', 'hopper', 'hypatia', 'kepler', 'lamarr', 'lovelace', 'meitner', 'newton', 'noether', 'pasteur', 'ride', 'sagan', 'tesla', 'turing', 'wozniak', 'yonath']

function randomName(st: DockerState): string {
  for (let i = 0; ; i++) {
    const n = `${ADJ[(st.seq * 7 + i * 3) % ADJ.length]}_${NAMES[(st.seq * 11 + i * 5) % NAMES.length]}`
    if (!st.containers.some((c) => c.name === n)) return n
  }
}

function fromCatalog(spec: ImageSpec, tag: string, repoDisplay: string): LocalImage {
  return {
    id: `sha256:${hex64(`${spec.repo}:${spec.tags[0]}:img`)}`,
    refs: [`${repoDisplay}:${tag}`],
    created: spec.created,
    sizeMb: spec.sizeMb,
    layers: spec.layers,
    os: spec.os,
    osVersion: spec.osVersion,
    kind: spec.kind,
    config: structuredClone(spec.config),
    versions: spec.versions,
    commands: spec.commands,
    vulns: spec.vulns,
    files: {},
    users: [],
    digest: digestOf(spec),
    history: Array.from({ length: spec.layers }, (_, i) => ({ created: spec.created, createdBy: i === 0 ? `# debian.sh --arch 'amd64' out/ '${spec.osVersion}'` : i === spec.layers - 1 ? `CMD [${(spec.config.cmd ?? []).map((x) => `"${x}"`).join(' ')}]` : 'RUN /bin/sh -c set -eux; ...', sizeMb: i === 0 ? spec.sizeMb * 0.4 : spec.sizeMb * (0.6 / Math.max(1, spec.layers - 1)), comment: 'buildkit.dockerfile.v0' })),
    base: `${repoDisplay}:${tag}`,
  }
}

/** La forma con la que se buscan las referencias: "nginx:latest", "localhost:5000/tienda:1.0". */
export function normRef(ref: string): string | undefined {
  const r = parseRef(ref)
  if (!r) return undefined
  return `${displayRepo(r)}:${r.tag}`
}

export function findLocal(st: DockerState, ref: string): LocalImage | undefined {
  const n = normRef(ref)
  const byRef = n ? st.images.find((i) => i.refs.includes(n)) : undefined
  if (byRef) return byRef
  const id = ref.replace(/^sha256:/, '')
  if (/^[a-f0-9]{4,64}$/.test(id)) return st.images.find((i) => i.id.replace(/^sha256:/, '').startsWith(id))
  return undefined
}

function addImage(st: DockerState, img: LocalImage) {
  // La referencia nueva le gana a la vieja: la imagen anterior queda "colgada" (<none>).
  for (const other of st.images) if (other !== img) other.refs = other.refs.filter((r) => !img.refs.includes(r))
  const same = st.images.find((i) => i.id === img.id)
  if (same) {
    for (const r of img.refs) if (!same.refs.includes(r)) same.refs.push(r)
    return same
  }
  st.images.push(img)
  return img
}

// ---------------------------------------------------------------------------------------
// Conexión con el servicio
// ---------------------------------------------------------------------------------------

/** El estado del servicio, si el cliente puede hablarle (si no, escribe el error como docker). */
export function daemon(ctx: CommandContext): DockerState | undefined {
  const sys = ctx.sys
  CURRENT = sys
  // Podman no tiene servicio: cada usuario trabaja con lo suyo.
  if (ctx.name === 'podman') return podmanState(sys, ctx.sh.user)
  if (!sys.services.get('docker')?.active) {
    ctx.err('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n')
    return undefined
  }
  const cred = ctx.sh.cred
  const dockerGid = sys.groups.get('docker')?.gid
  if (cred.uid !== 0 && (dockerGid === undefined || !cred.groups.includes(dockerGid))) {
    ctx.err('permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.52/containers/json": dial unix /var/run/docker.sock: connect: permission denied\n')
    return undefined
  }
  const st = dockerState(sys)
  refresh(sys, st)
  return st
}

// ---------------------------------------------------------------------------------------
// Redes
// ---------------------------------------------------------------------------------------

function ensureIface(sys: System, n: Network, up: boolean) {
  if (!n.iface) return
  let i = sys.interfaces.find((x) => x.name === n.iface)
  if (!i) {
    i = { name: n.iface, ip: `${n.gateway}/${n.prefix}`, mac: `02:42:${hex64(n.id).slice(0, 8).replace(/(..)(?=.)/g, '$1:')}`, up, ipv6: [], dhcp: false, speed: 10000, duplex: 'full', autoneg: false, mtu: 1500 } as NetIface
    sys.interfaces.push(i)
  }
  i.up = up || i.up
}

function allocIp(n: Network): string {
  const base = n.subnet.split('/')[0].split('.').map(Number)
  const k = n.next++
  return `${base[0]}.${base[1]}.${Math.floor(k / 256)}.${k % 256}`
}

function newNetwork(st: DockerState, name: string, labels: Record<string, string> = {}, internal = false): Network {
  let k = 18
  const used = new Set([...st.networks.values()].map((n) => n.subnet))
  while (used.has(`172.${k}.0.0/16`)) k++
  const id = hex64(`net:${name}:${st.seq++}`)
  const n: Network = { name, id, driver: 'bridge', subnet: `172.${k}.0.0/16`, gateway: `172.${k}.0.1`, prefix: 16, created: new Date().toISOString(), labels, internal, builtin: false, iface: `br-${id.slice(0, 12)}`, next: 2 }
  st.networks.set(name, n)
  return n
}

/** Los contenedores que comparten alguna red definida por el usuario (o la de host). */
function peersOf(st: DockerState, c: Container): Container[] {
  return st.containers.filter((o) => o !== c && o.state === 'running' && o.sys && o.networks.some((a) => c.networks.some((b) => b.network === a.network)))
}

/** El DNS interno: en las redes propias, los nombres de los contenedores y sus alias. */
function containerResolver(host: System, st: DockerState, c: Container) {
  return (name: string): string | undefined => {
    if (name === 'localhost') return '127.0.0.1'
    if (name === c.name || name === c.hostname) return c.networks[0]?.ip
    for (const a of c.networks) {
      const net = st.networks.get(a.network)
      if (!net || net.builtin) continue
      const hit = st.containers.find((o) => o.state === 'running' && o.networks.some((b) => b.network === a.network && (o.name === name || o.id.startsWith(name) || b.aliases.includes(name))))
      if (hit) return hit.networks.find((b) => b.network === a.network)?.ip
    }
    if (name === 'host.docker.internal') return undefined
    return host.resolveHost(name)
  }
}

// ---------------------------------------------------------------------------------------
// Ciclo de vida de un contenedor
// ---------------------------------------------------------------------------------------

function log(c: Container, lines: { err: boolean; line: string }[]) {
  const t = vnow()
  for (const l of lines) c.logs.push({ t, err: l.err, line: l.line })
}

async function runIn(c: Container, cmd: string, user = 'root'): Promise<{ code: number; out: string }> {
  const sh = new Shell(c.sys!, user === 'root' || c.sys!.users.has(user) ? user : 'root', c.workdir ?? c.image.config.workdir ?? '/')
  // El proceso del contenedor ve las variables de la imagen y las de -e / --env-file.
  for (const [k, v] of Object.entries(c.env)) {
    sh.vars.set(k, v)
    sh.exported.add(k)
  }
  // Sin terminal (como el proceso de un contenedor con -d): lo que pide teclado falla en vez de esperar.
  let out = ''
  const code = await sh.runSource(cmd, '/bin/sh', [], { stdin: new Stdin(), out: (x) => (out += x), err: (x) => (out += x), isTTY: false })
  return { code, out }
}

function setHostProcs(host: System, c: Container, proc?: { cmd: string; user: string; comm: string; children?: { cmd: string; user: string; comm: string }[] }) {
  host.procs = host.procs.filter((p) => !c.hostPids.includes(p.pid))
  c.hostPids = []
  if (!proc) return
  const shim = host.spawn('root', `/usr/bin/containerd-shim-runc-v2 -namespace moby -id ${c.id} -address /run/containerd/containerd.sock`, 0, 0.1, 1, vnow(), 'containerd-shim')
  const main = host.spawn(/^\d+$/.test(proc.user) ? proc.user : proc.user === 'root' ? 'root' : proc.user, proc.cmd, 0.2, 0.4, shim.pid, vnow(), proc.comm)
  c.hostPids.push(shim.pid, main.pid)
  for (const ch of proc.children ?? []) c.hostPids.push(host.spawn(ch.user, ch.cmd, 0, 0.2, main.pid, vnow(), ch.comm).pid)
  for (const p of c.ports) c.hostPids.push(host.spawn('root', `/usr/bin/docker-proxy -proto ${p.proto} -host-ip ${p.hostIp} -host-port ${p.hostPort} -container-ip ${c.networks[0]?.ip ?? ''} -container-port ${p.containerPort} -use-listen-fd`, 0, 0.1, 1, vnow(), 'docker-proxy').pid)
  // Adentro del contenedor, el proceso principal es el 1.
  const cs = c.sys!
  cs.procs = [{ pid: 1, ppid: 0, user: proc.user, cmd: proc.cmd, comm: proc.comm, cpu: 0.2, mem: 0.4, stat: 'Ss', start: vnow() }]
  let pid = 29
  for (const ch of proc.children ?? []) cs.procs.push({ pid: pid++, ppid: 1, user: ch.user, cmd: ch.cmd, comm: ch.comm, cpu: 0, mem: 0.2, stat: 'S', start: vnow() })
}

/** Arranca (o vuelve a arrancar) un contenedor. */
async function start(host: System, st: DockerState, c: Container): Promise<void> {
  const first = !c.sys
  if (!c.sys) {
    for (const a of c.networks) {
      const n = st.networks.get(a.network)
      if (n) ensureIface(host, n, true)
    }
    const net = st.networks.get(c.networks[0]?.network ?? 'bridge')
    const ip = c.networks[0]?.ip ?? '172.17.0.2'
    c.sys = makeContainerSys({
      host,
      id: c.id,
      name: c.name,
      image: c.image,
      env: c.env,
      cmd: [...c.entrypoint, ...c.cmd],
      user: c.user,
      workdir: c.workdir,
      ip,
      prefix: net?.prefix ?? 16,
      gateway: net?.gateway ?? '172.17.0.1',
      hostname: c.hostname,
      mounts: c.mounts,
      memoryMb: c.memoryMb,
      peers: () => [],
      resolve: containerResolver(host, st, c),
    })
    // Variables de entorno del contenedor: las ven los procesos y docker exec.
    for (const n of c.networks.slice(1)) {
      c.sys.interfaces.push({ ...c.sys.interfaces[0], name: `eth${c.sys.interfaces.length}`, ip: `${n.ip}/${st.networks.get(n.network)?.prefix ?? 16}`, mac: n.mac })
    }
  }
  const cs = c.sys
  if (!c.prepared) {
    prepareImageFs(cs, c.image)
    c.prepared = true
  }
  applyMounts(cs, host, c.mounts, st.root, st.podman)
  // Los vecinos: el host y los contenedores de las mismas redes.
  cs.lab = [host, ...peersOf(st, c).map((o) => o.sys!)]
  for (const o of peersOf(st, c)) if (!o.sys!.lab.includes(cs)) o.sys!.lab.push(cs)
  if (!host.lab.includes(cs)) host.lab.push(cs)
  // Lo que runc revisa antes de arrancar: el usuario y el programa.
  c.startError = startProblem(c)
  if (c.startError) {
    c.state = 'created'
    c.exitCode = c.startError.code
    return
  }
  const dataVol = c.mounts.find((m) => m.type === 'volume' && /\/var\/lib\/(postgresql|mysql)/.test(m.target))
  const vol = dataVol ? st.volumes.get(dataVol.source) : undefined
  c.state = 'running'
  c.startedAt = vnow()
  c.oomKilled = false
  c.stoppedByUser = false
  const r = await bootContainer(
    cs,
    {
      host,
      id: c.id,
      name: c.name,
      image: c.image,
      env: c.env,
      cmd: [...c.entrypoint.filter((e) => !/docker-entrypoint|entrypoint\.sh/.test(e)), ...c.cmd],
      user: c.user,
      workdir: c.workdir,
      ip: c.networks[0]?.ip ?? '',
      prefix: 16,
      gateway: '',
      hostname: c.hostname,
      mounts: c.mounts,
      memoryMb: c.memoryMb,
      volumeDb: vol?.db,
      saveDb: (s) => {
        if (vol) vol.db = s
      },
      peers: () => [],
      resolve: containerResolver(host, st, c),
    },
    (cmd) => runIn(c, cmd, c.user),
  )
  log(c, r.logs)
  if (first && r.exitCode === undefined) {
    // nada
  }
  if (r.exitCode !== undefined) {
    exitContainer(host, st, c, r.exitCode, !!r.oom)
    return
  }
  setHostProcs(host, c, r.proc)
  c.health = c.healthcheck && c.healthcheck.test[0] !== 'NONE' ? { status: 'starting', failing: 0, log: [] } : undefined
}

function canExec(sys: System, path: string): boolean {
  try {
    const node = sys.vfs.stat(path, ROOT_CRED)
    return node.type === 'file' && (node.mode & 0o111) !== 0
  } catch {
    return false
  }
}

/** Si runc no puede arrancar el proceso: el usuario no existe o el programa no está. */
function startProblem(c: Container): Container['startError'] {
  const cs = c.sys!
  const u = c.user?.split(':')[0]
  if (u && !/^\d+$/.test(u) && !cs.users.has(u)) return { code: 126, msg: `unable to find user ${u}: no matching entries in passwd file`, oci: false }
  if (!['app', 'runtime', 'shell'].includes(c.image.kind)) return undefined
  const argv = [...c.entrypoint, ...c.cmd]
  if (!argv.length) return c.image.os === 'scratch' || c.image.os === 'distroless' ? { code: 127, msg: 'no command specified', oci: false } : undefined
  const exe = argv[0]
  const base = exe.split('/').pop()!
  if (exe.includes('/')) {
    if (canExec(cs, exe) || (cs.commandSet?.has(base) && /^\/(usr\/)?(local\/)?s?bin\//.test(exe))) return undefined
    return { code: 127, msg: cs.vfs.exists(exe) ? `exec: "${exe}": permission denied` : `exec: "${exe}": stat ${exe}: no such file or directory`, oci: true }
  }
  const dirs = (c.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin').split(':')
  if (cs.commandSet?.has(exe) || dirs.some((d) => canExec(cs, `${d}/${exe}`))) return undefined
  return { code: 127, msg: `exec: "${exe}": executable file not found in $PATH`, oci: true }
}

/** El mensaje de docker run / docker start cuando el contenedor no pudo arrancar. */
function startErrorText(c: Container): string {
  const e = c.startError!
  return e.oci ? `failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: ${e.msg}: unknown` : e.msg
}

function exitContainer(host: System, st: DockerState, c: Container, code: number, oom = false) {
  if (oom) {
    // Lo que deja el kernel en dmesg cuando un cgroup se queda sin memoria.
    const comm = c.cmd.find((x) => !x.startsWith('-'))?.split('/').pop() ?? 'app'
    const pid = c.hostPids[1] ?? 1200 + c.restartCount * 7
    const kb = Math.round((c.memoryMb ?? 128) * 1024)
    const t = vnow()
    host.journal.push({ time: t, unit: 'kernel', priority: 4, message: `${comm} invoked oom-killer: gfp_mask=0xcc0(GFP_KERNEL), order=0, oom_score_adj=0`, ident: 'kernel' })
    host.journal.push({ time: t, unit: 'kernel', priority: 3, message: `Memory cgroup out of memory: Killed process ${pid} (${comm}) total-vm:${kb * 2 + 41280}kB, anon-rss:${kb - 2048}kB, file-rss:2048kB, shmem-rss:0kB, UID:0 pgtables:412kB oom_score_adj:0`, ident: 'kernel' })
  }
  c.state = 'exited'
  c.exitCode = code
  c.oomKilled = oom
  c.finishedAt = vnow()
  setHostProcs(host, c, undefined)
  if (c.sys) {
    c.sys.services.clear()
    c.sys.procs = []
    host.lab = host.lab.filter((x) => x !== c.sys)
  }
  c.health = undefined
  // Política de reinicio: vuelve a intentar (y se ve "Restarting" mientras tanto).
  const p = c.restart
  if (!c.stoppedByUser && (p.name === 'always' || p.name === 'unless-stopped' || (p.name === 'on-failure' && code !== 0 && (!p.max || c.restartCount < p.max)))) {
    c.state = 'restarting'
    c.lastTry = vnow()
  }
  if (c.autoRemove && c.state === 'exited') removeContainer(host, st, c, true)
}

function removeContainer(host: System, st: DockerState, c: Container, volumes: boolean) {
  setHostProcs(host, c, undefined)
  if (c.sys) host.lab = host.lab.filter((x) => x !== c.sys)
  st.containers = st.containers.filter((x) => x !== c)
  if (volumes) for (const m of c.mounts) if (m.type === 'volume' && st.volumes.get(m.source)?.anonymous) removeVolume(host, st, m.source)
}

function removeVolume(host: System, st: DockerState, name: string) {
  st.volumes.delete(name)
  try {
    host.vfs.removeTree(`${st.root}/volumes/${name}`, ROOT_CRED)
  } catch {
    // ya no estaba
  }
}

/** Lo que pasa solo: reintentos de los contenedores con política de reinicio y su salud. */
async function tick(host: System, st: DockerState) {
  for (const c of [...st.containers]) {
    // Docker espera cada vez más entre un reinicio y el siguiente (100 ms, 200 ms, 400 ms... hasta 1 minuto).
    for (let k = 0; k < 12 && c.state === 'restarting'; k++) {
      const wait = Math.min(60_000, 100 * 2 ** c.restartCount)
      if (vnow() - (c.lastTry ?? 0) < wait) break
      const at = (c.lastTry ?? 0) + wait
      c.restartCount++
      await start(host, st, c)
      if (c.state === 'restarting') c.lastTry = at
    }
    if (c.state === 'running' && c.healthcheck && c.health) {
      const iv = durationMs(c.healthcheck.interval) ?? 30_000
      let n = 0
      c.health.next ??= (c.startedAt ?? vnow()) + iv
      while (c.state === 'running' && c.health && vnow() >= c.health.next && n++ < 6) {
        await checkHealth(c)
        c.health.next += iv
      }
    }
  }
}

/** "30s", "1m30s", "500ms" → milisegundos. */
export function durationMs(v: string | undefined): number | undefined {
  if (!v) return undefined
  let total = 0
  let ok = false
  for (const m of v.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
    ok = true
    total += Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 'ms' | 's' | 'm' | 'h']
  }
  return ok ? total : undefined
}

function refresh(host: System, st: DockerState) {
  if (!host.services.get('docker')?.active) {
    for (const c of st.containers) if (c.state === 'running') exitContainer(host, st, c, 0)
  }
}

async function checkHealth(c: Container) {
  const hc = c.healthcheck!
  const test = hc.test
  const cmd = test[0] === 'CMD-SHELL' ? test.slice(1).join(' ') : test[0] === 'CMD' ? test.slice(1).map((a) => (/\s/.test(a) ? `'${a}'` : a)).join(' ') : test.join(' ')
  const r = await runIn(c, cmd)
  const h = c.health!
  h.log.push({ start: vnow(), code: r.code, out: r.out })
  if (h.log.length > 5) h.log.shift()
  if (r.code === 0) {
    h.status = 'healthy'
    h.failing = 0
  } else if (vnow() - (c.startedAt ?? 0) >= (durationMs(hc.startPeriod) ?? 0)) {
    // Las fallas durante start-period no cuentan; después, a las "retries" seguidas queda unhealthy.
    h.failing++
    if (h.failing >= (hc.retries ?? 3)) h.status = 'unhealthy'
  }
}

// ---------------------------------------------------------------------------------------
// Puertos publicados, procesos y listados del host
// ---------------------------------------------------------------------------------------

/** Podman sin root: un almacén por usuario. */
const PODMAN = new WeakMap<System, Map<string, DockerState>>()

export function podmanState(sys: System, user: string): DockerState {
  let m = PODMAN.get(sys)
  if (!m) PODMAN.set(sys, (m = new Map()))
  let st = m.get(user)
  if (!st) {
    const u = sys.users.get(user)
    const home = u?.home ?? '/root'
    const root = user === 'root' ? '/var/lib/containers/storage' : `${home}/.local/share/containers/storage`
    st = { images: [], containers: [], volumes: new Map(), networks: new Map(), seq: 0, apps: dockerState(sys).apps, root, podman: user === 'root' ? undefined : { user, uid: u?.uid ?? 1000, gid: u?.gid ?? 1000, home } }
    const now = new Date(Date.now() - 3600_000).toISOString()
    st.networks.set('podman', { name: 'podman', id: hex64(`${sys.hostname}:podman:${user}`), driver: 'bridge', subnet: '10.88.0.0/16', gateway: '10.88.0.1', prefix: 16, created: now, labels: {}, internal: false, builtin: true, iface: user === 'root' ? 'podman0' : '', next: 2 })
    st.networks.set('bridge', st.networks.get('podman')!)
    st.networks.set('host', { name: 'host', id: hex64(`${sys.hostname}:phost:${user}`), driver: 'host', subnet: '', gateway: '', prefix: 0, created: now, labels: {}, internal: false, builtin: true, iface: '', next: 0 })
    st.networks.set('none', { name: 'none', id: hex64(`${sys.hostname}:pnone:${user}`), driver: 'none', subnet: '', gateway: '', prefix: 0, created: now, labels: {}, internal: false, builtin: true, iface: '', next: 0 })
    m.set(user, st)
  }
  return st
}

/** Todos los almacenes del equipo: el de Docker (si el servicio corre) y los de Podman. */
function allStates(host: System): DockerState[] {
  const out: DockerState[] = []
  const d = STATE.get(host)
  if (d && host.services.get('docker')?.active) out.push(d)
  for (const p of PODMAN.get(host)?.values() ?? []) out.push(p)
  return out
}

function runningOn(host: System): Container[] {
  return allStates(host).flatMap((st) => st.containers.filter((c) => c.state === 'running' && c.sys))
}

PORT_FORWARDS.push((host, port) => {
  for (const c of runningOn(host)) {
    const p = c.ports.find((x) => x.hostPort === port && x.proto === 'tcp')
    if (p) {
      const net = c.owner.networks.get(c.networks[0]?.network ?? 'bridge')
      return { sys: c.sys!, ip: c.networks[0]?.ip ?? '', port: p.containerPort, via: net?.gateway ?? '172.17.0.1' }
    }
  }
  return undefined
})

// Docker abre los puertos publicados con sus propias reglas (sin pasar por firewalld ni ufw).
// Podman sin root no: sus puertos son sockets comunes del usuario y el firewall los filtra.
INBOUND_BYPASS.push((target, port, proto) => runningOn(target).some((c) => !c.owner.podman && c.ports.some((p) => p.hostPort === port && p.proto === proto)))

SERVERS.push((host, port) => {
  for (const c of runningOn(host)) {
    const p = c.ports.find((x) => x.hostPort === port && x.proto === 'tcp')
    if (!p) continue
    const ep = endpointAt(c.sys!, p.containerPort, c.networks[0]?.ip ?? '0.0.0.0')
    if (!ep) return { name: 'docker-proxy', handle: () => ({ status: 502, headers: [], body: '', reset: true }) }
    const net = c.owner.networks.get(c.networks[0]?.network ?? 'bridge')
    return { name: ep.name, handle: (req) => ep.handle({ ...req, clientIp: net?.gateway ?? '172.17.0.1', localIp: c.networks[0]?.ip ?? '', port: p.containerPort }) }
  }
  return undefined
})

// La API del registro (registry:3): /v2/, /v2/_catalog y /v2/REPO/tags/list.
SERVERS.push((sys, port) => {
  if (sys.containerInfo === undefined || port !== 5000) return undefined
  const host = sys.lab[0]
  const c = host ? runningOn(host).find((x) => x.sys === sys && x.image.kind === 'registry') : undefined
  const st = c?.owner
  if (!c || !st) return undefined
  const store = () => {
    const m = c.mounts.find((x) => x.target === '/var/lib/registry')
    const vol = m && m.type === 'volume' ? st.volumes.get(m.source) : undefined
    return vol?.registry ?? (c as Container & { reg?: Map<string, LocalImage> }).reg ?? new Map<string, LocalImage>()
  }
  const json = (status: number, body: unknown) => ({ status, headers: [['Content-Type', 'application/json; charset=utf-8'], ['Docker-Distribution-Api-Version', 'registry/2.0']] as [string, string][], body: JSON.stringify(body) + '\n' })
  return {
    name: 'registry',
    handle: (req) => {
      const refs = [...store().keys()]
      if (req.path === '/v2/' || req.path === '/v2') return json(200, {})
      if (req.path.startsWith('/v2/_catalog')) return json(200, { repositories: [...new Set(refs.map((r) => r.slice(0, r.lastIndexOf(':'))))].sort() })
      const m = /^\/v2\/(.+)\/tags\/list$/.exec(req.path)
      if (m) {
        const tags = refs.filter((r) => r.slice(0, r.lastIndexOf(':')) === m[1]).map((r) => r.slice(r.lastIndexOf(':') + 1))
        return tags.length ? json(200, { name: m[1], tags }) : json(404, { errors: [{ code: 'NAME_UNKNOWN', message: 'repository name not known to registry', detail: { name: m[1] } }] })
      }
      return json(404, { errors: [{ code: 'NOT_FOUND', message: 'page not found' }] })
    },
  }
})

SERVICE_LISTEN['docker'] = (sys) =>
  runningOn(sys).flatMap((c) => c.ports.flatMap((p) => [
    { proto: p.proto, local: p.hostIp, port: p.hostPort, proc: 'docker-proxy' },
    ...(p.hostIp === '0.0.0.0' ? [{ proto: p.proto, local: '[::]', port: p.hostPort, proc: 'docker-proxy' }] : []),
  ]))

SERVICE_CHECKS['docker'] = (ctx) => {
  const sys = ctx.sys
  // /etc/docker/daemon.json se lee al arrancar: si el JSON está roto, el servicio no arranca.
  let conf: Record<string, unknown> = {}
  try {
    const text = sys.vfs.readFile('/etc/docker/daemon.json', ROOT_CRED)
    try {
      conf = JSON.parse(text) as Record<string, unknown>
    } catch (e) {
      return `unable to configure the Docker daemon with file /etc/docker/daemon.json: ${String((e as Error).message).replace(/^JSON\.parse: |^Unexpected token/, 'invalid character')}`
    }
  } catch {
    // sin daemon.json: la configuración por defecto
  }
  const known = ['insecure-registries', 'registry-mirrors', 'log-driver', 'log-opts', 'data-root', 'live-restore', 'dns', 'default-address-pools', 'bip', 'userland-proxy', 'iptables', 'debug', 'storage-driver', 'features', 'exec-opts', 'max-concurrent-downloads']
  const bad = Object.keys(conf).find((k) => !known.includes(k))
  if (bad) return `unable to configure the Docker daemon with file /etc/docker/daemon.json: the following directives don't match any configuration option: ${bad}`
  if (!sys.services.get('containerd')?.active) {
    const cd = sys.services.get('containerd')
    if (cd) {
      cd.active = true
      cd.since = vnow()
      cd.pid = sys.spawnService('containerd').pid
    }
  }
  const st = dockerState(sys)
  st.insecure = Array.isArray(conf['insecure-registries']) ? (conf['insecure-registries'] as string[]) : []
  ensureIface(sys, st.networks.get('bridge')!, true)
  // Al arrancar el servicio vuelven los contenedores con restart always (y unless-stopped que no se pararon a mano).
  const prev = st.ready
  st.ready = (async () => {
    await prev
    for (const c of st.containers) if ((c.restart.name === 'always' || (c.restart.name === 'unless-stopped' && !c.stoppedByUser)) && c.state !== 'running') await start(sys, st, c)
  })()
  return undefined
}

// Al parar el servicio se paran todos los contenedores (sin contar como "parados a mano").
SERVICE_STOPS['docker'] = (sys) => {
  const st = STATE.get(sys)
  if (!st) return
  for (const c of st.containers) {
    if (c.state !== 'running' && c.state !== 'restarting') continue
    const manual = c.stoppedByUser
    exitContainerQuiet(sys, st, c, ignoresTerm(c) ? 137 : 0)
    c.stoppedByUser = manual
  }
}

System.refreshHooks.push((sys) => {
  const st = STATE.get(sys)
  if (st) refresh(sys, st)
})

// ---------------------------------------------------------------------------------------
// Formatos
// ---------------------------------------------------------------------------------------

function ago(ms: number): string {
  const s = Math.max(0, Math.floor((vnow() - ms) / 1000))
  if (s < 1) return 'Less than a second'
  if (s < 60) return `${s} second${s === 1 ? '' : 's'}`
  const m = Math.floor(s / 60)
  if (m < 60) return m === 1 ? 'About a minute' : `${m} minutes`
  const h = Math.floor(m / 60)
  if (h < 48) return h === 1 ? 'About an hour' : `${h} hours`
  const d = Math.floor(h / 24)
  if (d < 14) return `${d} days`
  if (d < 60) return `${Math.floor(d / 7)} weeks`
  if (d < 730) return `${Math.floor(d / 30)} months`
  return `${Math.floor(d / 365)} years`
}

function size(mb: number): string {
  if (mb >= 1000) return `${(mb / 1000).toFixed(mb >= 10000 ? 1 : 2).replace(/\.?0+$/, '')}GB`
  if (mb >= 1) return `${Math.round(mb * 10) / 10}MB`.replace('.0MB', 'MB')
  const bytes = Math.round(mb * 1e6)
  if (bytes < 1000) return `${bytes}B`
  return `${Math.round(bytes / 10) / 100}kB`
}

/** Como el tabwriter de Docker: columnas separadas por al menos tres espacios. */
function table(rows: string[][]): string {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)))
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i] + 3))).join('').replace(/\s+$/, '')).join('\n') + '\n'
}

function portsText(c: Container): string {
  if (c.state !== 'running') return ''
  const out: string[] = []
  for (const p of c.ports) {
    out.push(`${p.hostIp}:${p.hostPort}->${p.containerPort}/${p.proto}`)
    if (p.hostIp === '0.0.0.0') out.push(`[::]:${p.hostPort}->${p.containerPort}/${p.proto}`)
  }
  for (const e of c.image.config.exposed) {
    const [port, proto] = e.split('/')
    if (!c.ports.some((p) => String(p.containerPort) === port)) out.push(`${port}/${proto ?? 'tcp'}`)
  }
  return out.join(', ')
}

function statusText(c: Container): string {
  if (c.state === 'running') return `Up ${ago(c.startedAt ?? vnow())}${c.health ? ` (${c.health.status === 'starting' ? 'health: starting' : c.health.status})` : ''}`
  if (c.state === 'restarting') return `Restarting (${c.exitCode}) ${ago(c.finishedAt ?? vnow())} ago`
  if (c.state === 'created') return 'Created'
  return `Exited (${c.exitCode}) ${ago(c.finishedAt ?? vnow())} ago`
}

function commandText(c: Container): string {
  const full = [...c.entrypoint, ...c.cmd].join(' ')
  return `"${full.length > 20 ? full.slice(0, 20) + '…' : full}"`
}

function imageShown(c: Container): string {
  // Podman muestra siempre el nombre completo (docker.io/library/nginx:1.31).
  if (c.owner.root.includes('containers/storage')) {
    const r = parseRef(c.imageRef)
    return r ? `${r.registry}/${r.path}:${r.tag}` : c.imageRef
  }
  return c.image.refs.includes(normRef(c.imageRef) ?? '') ? c.imageRef.replace(/:latest$/, (x) => (c.imageRef.endsWith(':latest') ? x : '')) : short(c.image.id)
}

/** Un subconjunto de las plantillas de Go que usa --format: campos, json, index y range. */
export function goTemplate(tpl: string, data: unknown): string {
  const tokens = tpl.replace(/\\t/g, '\t').replace(/\\n/g, '\n').split(/(\{\{-?\s*[\s\S]*?\s*-?\}\})/)
  let i = 0
  const get = (path: string, ctx: unknown): unknown => {
    if (path === '.') return ctx
    let v: unknown = ctx
    for (const k of path.replace(/^\./, '').split('.')) {
      if (v === null || v === undefined) return undefined
      v = (v as Record<string, unknown>)[k]
    }
    return v
  }
  const fmt = (v: unknown): string => {
    if (v === undefined || v === null) return '<no value>'
    if (Array.isArray(v)) return `[${v.map(fmt).join(' ')}]`
    if (typeof v === 'object') return `map[${Object.entries(v as object).map(([k, x]) => `${k}:${fmt(x)}`).join(' ')}]`
    return String(v)
  }
  const evalExpr = (e: string, ctx: unknown): unknown => {
    const parts = e.trim().match(/"[^"]*"|\S+/g) ?? []
    if (parts[0] === 'json') return JSON.stringify(get(parts[1], ctx) ?? null)
    if (parts[0] === 'index') {
      const base = get(parts[1], ctx) as Record<string, unknown> | undefined
      return base?.[parts[2].replace(/^"|"$/g, '')]
    }
    if (parts[0] === 'upper') return String(get(parts[1], ctx) ?? '').toUpperCase()
    if (parts[0] === 'lower') return String(get(parts[1], ctx) ?? '').toLowerCase()
    if (parts[0] === 'join') return ((get(parts[1], ctx) as unknown[]) ?? []).join(parts[2]?.replace(/^"|"$/g, '') ?? ' ')
    if (parts[0]?.startsWith('"')) return parts[0].slice(1, -1)
    return get(parts[0] ?? '.', ctx)
  }
  const block = (ctx: unknown, stopAt: string[]): string => {
    let out = ''
    while (i < tokens.length) {
      const t = tokens[i++]
      const m = /^\{\{-?\s*([\s\S]*?)\s*-?\}\}$/.exec(t)
      if (!m) {
        out += t
        continue
      }
      const e = m[1]
      if (stopAt.includes(e.split(/\s/)[0])) return out
      if (e.startsWith('range ')) {
        const coll = evalExpr(e.slice(6), ctx)
        const startI = i
        const items = Array.isArray(coll) ? coll : coll && typeof coll === 'object' ? Object.values(coll) : []
        let body = ''
        if (!items.length) block(ctx, ['end'])
        for (const it of items) {
          i = startI
          body += block(it, ['end'])
        }
        out += body
        continue
      }
      if (e.startsWith('if ')) {
        const cond = evalExpr(e.slice(3), ctx)
        const yes = block(ctx, ['else', 'end'])
        const stoppedAtElse = /^\{\{-?\s*else/.test(tokens[i - 1] ?? '')
        const no = stoppedAtElse ? block(ctx, ['end']) : ''
        out += cond && !(Array.isArray(cond) && !cond.length) ? yes : no
        continue
      }
      const v = evalExpr(e, ctx)
      out += typeof v === 'string' ? v : fmt(v)
    }
    return out
  }
  return block(data, [])
}

// ---------------------------------------------------------------------------------------
// Opciones de docker run
// ---------------------------------------------------------------------------------------

interface RunOpts {
  detach: boolean
  interactive: boolean
  tty: boolean
  rm: boolean
  name?: string
  ports: string[]
  publishAll: boolean
  env: string[]
  envFiles: string[]
  volumes: string[]
  mounts: string[]
  network?: string
  aliases: string[]
  restart?: string
  memory?: string
  cpus?: string
  user?: string
  workdir?: string
  entrypoint?: string
  hostname?: string
  labels: string[]
  health: { cmd?: string; interval?: string; retries?: string; timeout?: string; startPeriod?: string; none?: boolean }
  image?: string
  args: string[]
  pull?: string
}

const WITH_VALUE = new Set(['--name', '-p', '--publish', '-e', '--env', '--env-file', '-v', '--volume', '--mount', '--network', '--net', '--network-alias', '--restart', '-m', '--memory', '--cpus', '-u', '--user', '-w', '--workdir', '--entrypoint', '-h', '--hostname', '-l', '--label', '--health-cmd', '--health-interval', '--health-retries', '--health-timeout', '--health-start-period', '--pull', '--platform', '--cap-add', '--cap-drop', '--tmpfs', '--log-driver', '--log-opt', '--memory-swap', '--pids-limit', '--security-opt', '--add-host', '--dns', '--ulimit', '--stop-timeout', '--stop-signal', '--device', '--shm-size', '--cpu-shares', '--expose'])

export function parseRunArgs(args: string[]): RunOpts | { error: string } {
  const o: RunOpts = { detach: false, interactive: false, tty: false, rm: false, ports: [], publishAll: false, env: [], envFiles: [], volumes: [], mounts: [], aliases: [], labels: [], health: {}, args: [] }
  for (let i = 0; i < args.length; i++) {
    let a = args[i]
    if (o.image) {
      o.args.push(a)
      continue
    }
    let val: string | undefined
    if (a.startsWith('--') && a.includes('=')) {
      val = a.slice(a.indexOf('=') + 1)
      a = a.slice(0, a.indexOf('='))
    }
    if (/^-[a-zA-Z]{2,}$/.test(a)) {
      // -it, -dit, -dp 8080:80
      const letters = a.slice(1).split('')
      for (const l of letters.slice(0, -1)) {
        if (l === 'd') o.detach = true
        else if (l === 'i') o.interactive = true
        else if (l === 't') o.tty = true
        else if (l === 'P') o.publishAll = true
        else return { error: `unknown shorthand flag: '${l}' in ${a}` }
      }
      a = `-${letters.at(-1)}`
    }
    const takes = WITH_VALUE.has(a)
    if (takes && val === undefined) {
      val = args[++i]
      if (val === undefined) return { error: `flag needs an argument: '${a.replace(/^-+/, '')}' in ${a}` }
    }
    switch (a) {
      case '-d':
      case '--detach':
        o.detach = true
        break
      case '-i':
      case '--interactive':
        o.interactive = true
        break
      case '-t':
      case '--tty':
        o.tty = true
        break
      case '--rm':
        o.rm = true
        break
      case '-P':
      case '--publish-all':
        o.publishAll = true
        break
      case '--name':
        o.name = val
        break
      case '-p':
      case '--publish':
        o.ports.push(val!)
        break
      case '-e':
      case '--env':
        o.env.push(val!)
        break
      case '--env-file':
        o.envFiles.push(val!)
        break
      case '-v':
      case '--volume':
        o.volumes.push(val!)
        break
      case '--mount':
        o.mounts.push(val!)
        break
      case '--network':
      case '--net':
        o.network = val
        break
      case '--network-alias':
        o.aliases.push(val!)
        break
      case '--restart':
        o.restart = val
        break
      case '-m':
      case '--memory':
        o.memory = val
        break
      case '--cpus':
        o.cpus = val
        break
      case '-u':
      case '--user':
        o.user = val
        break
      case '-w':
      case '--workdir':
        o.workdir = val
        break
      case '--entrypoint':
        o.entrypoint = val
        break
      case '-h':
      case '--hostname':
        o.hostname = val
        break
      case '-l':
      case '--label':
        o.labels.push(val!)
        break
      case '--health-cmd':
        o.health.cmd = val
        break
      case '--health-interval':
        o.health.interval = val
        break
      case '--health-retries':
        o.health.retries = val
        break
      case '--health-timeout':
        o.health.timeout = val
        break
      case '--health-start-period':
        o.health.startPeriod = val
        break
      case '--no-healthcheck':
        o.health.none = true
        break
      case '--pull':
        o.pull = val
        break
      default:
        if (takes) break
        if (a === '--read-only' || a === '--init' || a === '--privileged') break
        if (a.startsWith('-')) return { error: `unknown flag: ${a}` }
        o.image = args[i]
    }
  }
  return o
}

function memBytesMb(v: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)([bkmg]?)b?$/i.exec(v.trim())
  if (!m) return undefined
  const n = Number(m[1])
  const u = m[2].toLowerCase()
  return u === 'g' ? n * 1024 : u === 'm' ? n : u === 'k' ? n / 1024 : n / 1024 / 1024
}

function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).replace(/^(['"])(.*)\1$/, '$2')
  }
  return out
}

// ---------------------------------------------------------------------------------------
// Imágenes: pull
// ---------------------------------------------------------------------------------------

/** Baja una imagen del registro. Devuelve la imagen o escribe el error. */
export function pullImage(ctx: CommandContext, st: DockerState, ref: string, quiet = false, fromRun = false): LocalImage | undefined {
  const tail = (s: string) => (fromRun ? '' : s)
  const r = parseRef(ref)
  if (!r) {
    ctx.err(`invalid reference format: repository name (${ref}) must be lowercase\n`)
    return undefined
  }
  const shown = `${displayRepo(r)}:${r.tag}`
  // Un registro privado del laboratorio (registry:3 corriendo en algún equipo).
  if (r.registry !== 'docker.io' && r.registry !== 'ghcr.io' && r.registry !== 'gcr.io' && r.registry !== 'quay.io') {
    const reg = privateRegistry(ctx.sys, r.registry)
    if (!reg) {
      ctx.err(`Error response from daemon: Get "https://${r.registry}/v2/": dial tcp ${r.registry.replace(/:\d+$/, '')}: connect: connection refused\n`)
      return undefined
    }
    if (needsTls(st, r.registry)) {
      ctx.err(`Error response from daemon: Get "https://${r.registry}/v2/": http: server gave HTTP response to HTTPS client\n`)
      return undefined
    }
    const img = reg.get(`${r.path}:${r.tag}`)
    if (!img) {
      ctx.err(`Error response from daemon: manifest for ${shown} not found: manifest unknown: manifest unknown\n`)
      return undefined
    }
    const copy = { ...img, refs: [shown] }
    if (!quiet) ctx.out(`${r.tag}: Pulling from ${r.path}\n${short(hex64(copy.id + 'l'))}: Pull complete\nDigest: ${copy.digest ?? `sha256:${hex64(copy.id)}`}\nStatus: Downloaded newer image for ${shown}\n${tail(`${shown}\n`)}`)
    return addImage(st, copy)
  }
  if (!ctx.sys.internet) {
    ctx.err('Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io on 127.0.0.53:53: server misbehaving\n')
    return undefined
  }
  const spec = findImage(r)
  if (!spec) {
    if (!repoExists(r)) ctx.err(`Error response from daemon: pull access denied for ${displayRepo(r)}, repository does not exist or may require 'docker login': denied: requested access to the resource is denied\n`)
    else ctx.err(`Error response from daemon: manifest for ${shown} not found: manifest unknown: manifest unknown\n`)
    return undefined
  }
  const existing = st.images.find((i) => i.refs.includes(shown))
  if (existing && existing.digest === digestOf(spec)) {
    if (!quiet) ctx.out(`${r.tag}: Pulling from ${r.path}\nDigest: ${existing.digest}\nStatus: Image is up to date for ${shown}\n${tail(`${r.registry}/${r.path}:${r.tag}\n`)}`)
    return existing
  }
  const img = fromCatalog(spec, r.tag, displayRepo(r))
  if (!quiet) {
    let out = `${r.tag}: Pulling from ${r.path}\n`
    for (let k = 0; k < spec.layers; k++) out += `${hex64(`${spec.repo}${k}`).slice(0, 12)}: Pull complete\n`
    out += `Digest: ${img.digest}\nStatus: Downloaded newer image for ${shown}\n${tail(`${r.registry}/${r.path}:${r.tag}\n`)}`
    ctx.out(out)
  }
  return addImage(st, img)
}

/** Las imágenes de un registro privado (registry:3) que corre en algún equipo del laboratorio. */
/** Docker habla HTTPS con los registros, salvo localhost o los de insecure-registries. */
function needsTls(st: DockerState, where: string): boolean {
  const h = where.split(':')[0]
  if (h === 'localhost' || h.startsWith('127.')) return false
  return !(st.insecure ?? []).includes(where)
}

function privateRegistry(sys: System, where: string): Map<string, LocalImage> | undefined {
  const [h, p] = where.split(':')
  const port = Number(p ?? 443)
  for (const cand of [sys, ...sys.lab]) {
    const ip = h === 'localhost' ? '127.0.0.1' : sys.resolveHost(h)
    if (!ip) continue
    if (cand !== sys && !cand.ownIps().includes(ip)) continue
    if (cand === sys && h !== 'localhost' && !sys.ownIps().includes(ip)) continue
    const st = STATE.get(cand)
    if (!st) continue
    for (const c of runningOn(cand)) {
      if (c.image.kind !== 'registry' || !c.ports.some((x) => x.hostPort === port)) continue
      const m = c.mounts.find((x) => x.target === '/var/lib/registry')
      const vol = m && m.type === 'volume' ? st.volumes.get(m.source) : undefined
      if (vol) {
        vol.registry ??= new Map()
        return vol.registry
      }
      return (c as Container & { reg?: Map<string, LocalImage> }).reg ?? ((c as Container & { reg?: Map<string, LocalImage> }).reg = new Map())
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------------------
// Crear un contenedor
// ---------------------------------------------------------------------------------------

export interface CreateSpec {
  name?: string
  image: LocalImage
  imageRef: string
  cmd?: string[]
  entrypoint?: string[]
  env: Record<string, string>
  ports: PortMap[]
  mounts: Mount[]
  networks: { name: string; aliases: string[] }[]
  restart: Container['restart']
  memoryMb?: number
  cpus?: number
  user?: string
  workdir?: string
  hostname?: string
  labels: Record<string, string>
  healthcheck?: ImageConfig['healthcheck']
  autoRemove: boolean
  compose?: Container['compose']
}

/** Arma el contenedor (sin arrancarlo). Devuelve un mensaje de error si algo no se puede. */
export function createContainer(st: DockerState, s: CreateSpec): Container | string {
  const name = s.name ?? randomName(st)
  const dup = st.containers.find((c) => c.name === name)
  const id = hex64(`ctr:${name}:${st.seq++}:${vnow()}`)
  if (dup) return `Conflict. The container name "/${name}" is already in use by container "${dup.id}". You have to remove (or rename) that container to be able to reuse that name.`
  for (const n of s.networks) if (!st.networks.has(n.name)) return `network ${n.name} not found`
  const nets = s.networks.length ? s.networks : [{ name: 'bridge', aliases: [] }]
  // Volúmenes anónimos para lo que la imagen declara con VOLUME y nadie montó.
  const mounts = [...s.mounts]
  for (const vpath of s.image.config.volumes) {
    if (mounts.some((m) => m.target === vpath)) continue
    const anon = hex64(`anon:${id}:${vpath}`)
    st.volumes.set(anon, { name: anon, created: new Date().toISOString(), labels: {}, anonymous: true })
    mounts.push({ type: 'volume', source: anon, target: vpath, ro: false })
  }
  for (const m of mounts) {
    if (m.type === 'volume' && !st.volumes.has(m.source)) st.volumes.set(m.source, { name: m.source, created: new Date().toISOString(), labels: s.compose ? { 'com.docker.compose.project': s.compose.project, 'com.docker.compose.volume': m.source.replace(`${s.compose.project}_`, '') } : {}, anonymous: false })
  }
  const attach: NetAttach[] = []
  for (const n of nets) {
    const net = st.networks.get(n.name)!
    if (net.driver !== 'bridge') continue
    attach.push({ network: n.name, ip: allocIp(net), aliases: n.aliases, mac: `02:42:${hex64(id + n.name).slice(0, 8).replace(/(..)(?=.)/g, '$1:')}` })
  }
  const c: Container = {
    id,
    name,
    imageRef: s.imageRef,
    image: s.image,
    created: vnow(),
    entrypoint: s.entrypoint ?? s.image.config.entrypoint ?? [],
    cmd: s.cmd && s.cmd.length ? s.cmd : s.entrypoint ? [] : (s.image.config.cmd ?? []),
    env: { ...s.image.config.env, ...s.env },
    user: s.user ?? s.image.config.user,
    workdir: s.workdir ?? s.image.config.workdir,
    ports: s.ports,
    mounts,
    networks: attach,
    restart: s.restart,
    memoryMb: s.memoryMb,
    cpus: s.cpus,
    labels: { ...s.image.config.labels, ...s.labels },
    hostname: s.hostname ?? id.slice(0, 12),
    autoRemove: s.autoRemove,
    healthcheck: s.healthcheck ?? s.image.config.healthcheck,
    state: 'created',
    exitCode: 0,
    restartCount: 0,
    oomKilled: false,
    stoppedByUser: false,
    logs: [],
    prepared: false,
    hostPids: [],
    compose: s.compose,
    owner: st,
  }
  st.containers.push(c)
  return c
}

/** Puertos: "8080:80", "127.0.0.1:8080:80", "8080:80/udp", "80". */
function parsePorts(list: string[], img: LocalImage, all: boolean): PortMap[] | string {
  const out: PortMap[] = []
  let auto = 32768
  for (const p of list) {
    const m = /^(?:(\d+\.\d+\.\d+\.\d+):)?(?:(\d+)?:)?(\d+)(?:\/(tcp|udp))?$/.exec(p)
    if (!m) return `invalid port format: ${p}`
    out.push({ hostIp: m[1] ?? '0.0.0.0', hostPort: Number(m[2] ?? auto++), containerPort: Number(m[3]), proto: (m[4] as 'tcp' | 'udp') ?? 'tcp' })
  }
  if (all) for (const e of img.config.exposed) out.push({ hostIp: '0.0.0.0', hostPort: auto++, containerPort: Number(e.split('/')[0]), proto: (e.split('/')[1] as 'tcp') ?? 'tcp' })
  return out
}

/** -v nombre:/ruta[:ro], -v /host:/ruta, -v ./carpeta:/ruta; --mount type=...,src=...,dst=... */
function parseMounts(ctx: CommandContext, vols: string[], mounts: string[]): Mount[] | string {
  const out: Mount[] = []
  for (const v of vols) {
    const parts = v.split(':')
    if (parts.length === 1) {
      out.push({ type: 'volume', source: hex64(`anonv:${v}:${vnow()}`), target: normalizePath(parts[0]), ro: false })
      continue
    }
    const [src, dst, opt] = parts
    if (!dst?.startsWith('/')) return `invalid volume specification: '${v}'`
    const isPath = src.startsWith('/') || src.startsWith('.') || src.startsWith('~')
    if (isPath) out.push({ type: 'bind', source: ctx.sh.resolve(src), target: normalizePath(dst), ro: /(^|,)ro(,|$)/.test(opt ?? '') })
    else {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(src)) return `create ${src}: "${src}" includes invalid characters for a local volume name, only "[a-zA-Z0-9][a-zA-Z0-9_.-]" are allowed. If you intended to pass a host directory, use absolute path`
      out.push({ type: 'volume', source: src, target: normalizePath(dst), ro: /(^|,)ro(,|$)/.test(opt ?? '') })
    }
  }
  for (const m of mounts) {
    const kv = Object.fromEntries(m.split(',').map((x) => (x.includes('=') ? [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)] : [x, 'true'])))
    const type = (kv.type ?? 'volume') as Mount['type']
    const src = kv.source ?? kv.src ?? ''
    const dst = kv.destination ?? kv.dst ?? kv.target
    if (!dst) return 'target is required'
    if (type === 'bind') {
      const abs = ctx.sh.resolve(src)
      if (!ctx.sys.vfs.exists(abs)) return `invalid mount config for type "bind": bind source path does not exist: ${abs}`
      out.push({ type, source: abs, target: dst, ro: kv.readonly === 'true' || kv.ro === 'true' })
    } else out.push({ type, source: src || hex64(`anonm:${dst}:${vnow()}`), target: dst, ro: kv.readonly === 'true' || kv.ro === 'true' })
  }
  return out
}

/** Si el puerto del host ya está tomado (por otro contenedor o por un servicio del host). */
function portTaken(sys: System, st: DockerState, p: PortMap): string | undefined {
  const other = st.containers.find((c) => c.state === 'running' && c.ports.some((x) => x.hostPort === p.hostPort && x.proto === p.proto))
  if (other) return `Bind for ${p.hostIp}:${p.hostPort} failed: port is already allocated`
  const svc = [...sys.services.values()].find((s) => s.active && s.name !== 'docker' && s.ports.includes(p.hostPort))
  if (svc || (p.proto === 'tcp' && endpointAt(sys, p.hostPort, '127.0.0.1') && !runningOn(sys).some((c) => c.ports.some((x) => x.hostPort === p.hostPort)))) return `failed to bind host port for ${p.hostIp}:${p.hostPort}:${'172.17.0.2'}:${p.containerPort}/${p.proto}: address already in use`
  return undefined
}

// ---------------------------------------------------------------------------------------
// El comando docker
// ---------------------------------------------------------------------------------------

function findContainer(st: DockerState, ref: string): Container | undefined {
  return st.containers.find((c) => c.name === ref) ?? st.containers.find((c) => c.id.startsWith(ref) && ref.length >= 1)
}

async function cmdRun(ctx: CommandContext, st: DockerState, args: string[], createOnly = false): Promise<number> {
  const o = parseRunArgs(args)
  if ('error' in o) {
    ctx.err(`${o.error}\nSee 'docker run --help'.\n`)
    return 125
  }
  if (!o.image) {
    ctx.err(`docker: 'docker ${createOnly ? 'create' : 'run'}' requires at least 1 argument\n\nUsage:  docker ${createOnly ? 'create' : 'run'} [OPTIONS] IMAGE [COMMAND] [ARG...]\n\nSee 'docker ${createOnly ? 'create' : 'run'} --help' for more information\n`)
    return 125
  }
  let img = o.pull === 'always' ? undefined : findLocal(st, o.image)
  if (!img) {
    const pod = ctx.name === 'podman'
    if (o.pull !== 'always' && !pod) ctx.err(`Unable to find image '${normRef(o.image) ?? o.image}' locally\n`)
    const pulled = pullImage({ ...ctx, out: (s: string) => ctx.err(s) } as CommandContext, st, o.image, pod, true)
    if (!pulled) return 125
    img = pulled
  }
  const env: Record<string, string> = {}
  for (const f of o.envFiles) {
    try {
      Object.assign(env, parseEnvFile(ctx.sys.vfs.readFile(ctx.sh.resolve(f), ctx.sh.cred)))
    } catch {
      ctx.err(`docker: open ${f}: no such file or directory\n\nRun 'docker run --help' for more information\n`)
      return 125
    }
  }
  for (const e of o.env) {
    const eq = e.indexOf('=')
    if (eq < 0) {
      const v = ctx.sh.getVar(e)
      if (v !== undefined) env[e] = v
    } else env[e.slice(0, eq)] = e.slice(eq + 1)
  }
  const ports = parsePorts(o.ports, img, o.publishAll)
  if (typeof ports === 'string') {
    ctx.err(`docker: ${ports}\n\nRun 'docker run --help' for more information\n`)
    return 125
  }
  const mounts = parseMounts(ctx, o.volumes, o.mounts)
  if (typeof mounts === 'string') {
    ctx.err(`docker: Error response from daemon: ${mounts}\n\nRun 'docker run --help' for more information\n`)
    return 125
  }
  const restartM = /^(no|always|unless-stopped|on-failure)(?::(\d+))?$/.exec(o.restart ?? 'no')
  if (!restartM) {
    ctx.err(`docker: invalid restart policy format: ${o.restart}\n\nRun 'docker run --help' for more information\n`)
    return 125
  }
  if (o.rm && restartM[1] !== 'no') {
    ctx.err('docker: conflicting options: cannot specify both --restart and --rm\n\nRun \'docker run --help\' for more information\n')
    return 125
  }
  const memoryMb = o.memory ? memBytesMb(o.memory) : undefined
  if (o.memory && memoryMb === undefined) {
    ctx.err(`docker: invalid argument "${o.memory}" for "-m, --memory" flag: invalid size: '${o.memory}'\n`)
    return 125
  }
  if (memoryMb !== undefined && memoryMb < 6) {
    ctx.err('docker: Error response from daemon: Minimum memory limit allowed is 6MB.\n')
    return 125
  }
  const health = o.health.none ? { test: ['NONE'] } : o.health.cmd ? { test: ['CMD-SHELL', o.health.cmd], interval: o.health.interval, retries: o.health.retries ? Number(o.health.retries) : undefined, timeout: o.health.timeout, startPeriod: o.health.startPeriod } : undefined
  const res = createContainer(st, {
    name: o.name,
    image: img,
    imageRef: o.image,
    cmd: o.args,
    entrypoint: o.entrypoint !== undefined ? (o.entrypoint ? [o.entrypoint] : []) : undefined,
    env,
    ports,
    mounts,
    networks: o.network ? [{ name: o.network, aliases: o.aliases }] : [],
    restart: { name: restartM[1] as Container['restart']['name'], max: Number(restartM[2] ?? 0) },
    memoryMb,
    cpus: o.cpus ? Number(o.cpus) : undefined,
    user: o.user,
    workdir: o.workdir,
    hostname: o.hostname,
    labels: Object.fromEntries(o.labels.map((l) => [l.split('=')[0], l.split('=').slice(1).join('=')])),
    healthcheck: health,
    autoRemove: o.rm,
  })
  if (typeof res === 'string') {
    ctx.err(`docker: Error response from daemon: ${res}\n\nRun 'docker run --help' for more information\n`)
    return 125
  }
  if (o.network === 'host' || o.network === 'none') res.networks = []
  if (createOnly) {
    ctx.out(`${res.id}\n`)
    return 0
  }
  for (const p of ports) {
    const taken = portTaken(ctx.sys, st, p)
    if (taken) {
      ctx.err(`docker: Error response from daemon: failed to set up container networking: driver failed programming external connectivity on endpoint ${res.name} (${res.id}): ${taken}\n\nRun 'docker run --help' for more information\n`)
      return 125
    }
  }
  return startAndAttach(ctx, st, res, o.detach, o.interactive && o.tty)
}

async function startAndAttach(ctx: CommandContext, st: DockerState, c: Container, detach: boolean, interactive: boolean): Promise<number> {
  const host = ctx.sys
  // Interactivo con un shell: se entra al contenedor; al salir, el contenedor termina.
  const cmdline = [...c.entrypoint, ...c.cmd].join(' ')
  if (interactive && !detach && /^(\/bin\/|\/usr\/bin\/)?(ba)?sh$|^(\/bin\/)?ash$/.test(cmdline)) {
    const shell = cmdline.split('/').pop()!
    if (!c.image.commands.includes(shell) && !(shell === 'sh' && c.image.os !== 'scratch' && c.image.os !== 'distroless')) {
      ctx.err(`docker: Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: exec: "${cmdline}": executable file not found in $PATH: unknown\n\nRun 'docker run --help' for more information\n`)
      c.state = 'created'
      return 127
    }
    c.cmd = ['sleep', 'infinity']
    await start(host, st, c)
    c.cmd = cmdline.split(' ')
    setHostProcs(host, c, { cmd: cmdline, user: c.user ?? 'root', comm: shell })
    const user = c.user && c.sys!.users.has(c.user) ? c.user : 'root'
    ctx.sh.pushHost(c.sys!, user, '', () => exitContainer(host, st, c, ctx.sh.lastExit ?? 0), c.workdir ?? c.image.config.workdir ?? '/')
    return 0
  }
  await start(host, st, c)
  if (c.startError) {
    if (detach) ctx.out(`${c.id}\n`)
    ctx.err(`docker: Error response from daemon: ${startErrorText(c)}\n\nRun 'docker run --help' for more information\n`)
    if (c.autoRemove) removeContainer(host, st, c, true)
    return c.startError.code
  }
  if (detach) {
    ctx.out(`${c.id}\n`)
    return 0
  }
  // Sin -d: se ve la salida del proceso; si queda corriendo, el simulador no se queda pegado.
  for (const l of c.logs) (l.err ? ctx.err : ctx.out)(l.line + '\n')
  if (c.state === 'running') {
    ctx.err('[simulador] El contenedor quedó corriendo en primer plano; en una terminal real, la salida sigue hasta que lo pares con Ctrl+C. Usá -d para dejarlo en segundo plano.\n')
    return 0
  }
  return c.exitCode
}

function psRows(st: DockerState, all: boolean, filters: string[]): Container[] {
  let list = st.containers.filter((c) => all || c.state === 'running' || c.state === 'restarting')
  for (const f of filters) {
    const [k, v] = [f.slice(0, f.indexOf('=')), f.slice(f.indexOf('=') + 1)]
    if (k === 'status') list = list.filter((c) => c.state === v)
    if (k === 'name') list = list.filter((c) => c.name.includes(v))
    if (k === 'label') list = list.filter((c) => (v.includes('=') ? c.labels[v.split('=')[0]] === v.split('=')[1] : v in c.labels))
    if (k === 'ancestor') list = list.filter((c) => c.image.refs.includes(normRef(v) ?? v))
    if (k === 'volume') list = list.filter((c) => c.mounts.some((m) => m.source === v || m.target === v))
    if (k === 'network') list = list.filter((c) => c.networks.some((n) => n.network === v))
  }
  return [...list].reverse()
}

const PS_HEADERS = { ID: 'CONTAINER ID', Image: 'IMAGE', Command: 'COMMAND', CreatedAt: 'CREATED AT', RunningFor: 'CREATED', Ports: 'PORTS', Status: 'STATUS', State: 'STATE', Names: 'NAMES', Labels: 'LABELS', Mounts: 'MOUNTS', Networks: 'NETWORKS', Size: 'SIZE' }

function psFields(c: Container) {
  return { ID: short(c.id), Image: imageShown(c), Command: commandText(c), CreatedAt: new Date(c.created).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' +0000 UTC'), RunningFor: `${ago(c.created)} ago`, Ports: portsText(c), Status: statusText(c), State: c.state, Names: c.name, Labels: Object.entries(c.labels).map(([k, v]) => `${k}=${v}`).join(','), Mounts: c.mounts.map((m) => (m.type === 'volume' ? m.source.slice(0, 15) : m.source)).join(','), Networks: c.networks.map((n) => n.network).join(','), Size: '0B' }
}

function opt(args: string[], ...names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    for (const n of names) {
      if (args[i] === n) return args[i + 1]
      if (args[i].startsWith(`${n}=`)) return args[i].slice(n.length + 1)
    }
  }
  return undefined
}

function optAll(args: string[], ...names: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    for (const n of names) {
      if (args[i] === n && args[i + 1] !== undefined) out.push(args[i + 1])
      else if (args[i].startsWith(`${n}=`)) out.push(args[i].slice(n.length + 1))
    }
  }
  return out
}

/** Los argumentos que no son opciones (saltea los valores de las opciones que llevan valor). */
function positional(args: string[], withValue: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (withValue.includes(a)) {
      i++
      continue
    }
    if (a.startsWith('-')) continue
    out.push(a)
  }
  return out
}

/** Opciones cortas juntas (-aq → -a -q). */
function splitShort(args: string[]): string[] {
  return args.flatMap((a) => (/^-[a-zA-Z]{2,}$/.test(a) ? a.slice(1).split('').map((l) => `-${l}`) : [a]))
}

function cmdPs(ctx: CommandContext, st: DockerState, args: string[]): number {
  args = splitShort(args)
  const all = args.includes('-a') || args.includes('--all')
  const quiet = args.includes('-q') || args.includes('--quiet')
  const list = psRows(st, all, optAll(args, '-f', '--filter'))
  const format = opt(args, '--format')
  if (quiet) {
    for (const c of list) ctx.out(`${short(c.id)}\n`)
    return 0
  }
  if (format && format !== 'table') {
    const isTable = format.startsWith('table ')
    const tpl = isTable ? format.slice(6) : format
    const lines = list.map((c) => goTemplate(tpl, psFields(c)))
    if (isTable) {
      const head = goTemplate(tpl, PS_HEADERS)
      ctx.out(table([head, ...lines].map((l) => l.split('\t'))))
    } else for (const l of lines) ctx.out(l + '\n')
    return 0
  }
  const rows = [['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'PORTS', 'NAMES']]
  for (const c of list) {
    const f = psFields(c)
    rows.push([f.ID, f.Image, f.Command, f.RunningFor, f.Status, f.Ports, f.Names])
  }
  ctx.out(table(rows))
  return 0
}

function cmdImages(ctx: CommandContext, st: DockerState, args: string[]): number {
  args = splitShort(args)
  const quiet = args.includes('-q') || args.includes('--quiet')
  const format = opt(args, '--format')
  const dangling = optAll(args, '-f', '--filter').includes('dangling=true')
  const filterRepo = positional(args, ['-f', '--filter', '--format'])[0]
  const rows = [['REPOSITORY', 'TAG', 'IMAGE ID', 'CREATED', 'SIZE']]
  const out: string[] = []
  for (const img of [...st.images].reverse()) {
    const refs = img.refs.length ? img.refs : ['<none>:<none>']
    if (dangling && img.refs.length) continue
    for (const r of refs) {
      const i = r.lastIndexOf(':')
      const repo = r.slice(0, i)
      if (filterRepo && repo !== filterRepo && r !== filterRepo) continue
      rows.push([repo, r.slice(i + 1), short(img.id), `${ago(Date.parse(img.created))} ago`, size(img.sizeMb)])
      out.push(short(img.id))
    }
  }
  if (quiet) ctx.out([...new Set(out)].map((x) => x + '\n').join(''))
  else if (format && format !== 'table') {
    const isTable = format.startsWith('table ')
    const tpl = isTable ? format.slice(6) : format
    const lines = rows.slice(1).map((r) => goTemplate(tpl, { Repository: r[0], Tag: r[1], ID: r[2], CreatedSince: r[3], Size: r[4] }))
    if (isTable) ctx.out(table([goTemplate(tpl, { Repository: 'REPOSITORY', Tag: 'TAG', ID: 'IMAGE ID', CreatedSince: 'CREATED', Size: 'SIZE' }), ...lines].map((l) => l.split('\t'))))
    else for (const l of lines) ctx.out(l + '\n')
  } else ctx.out(table(rows))
  return 0
}

function inspectContainer(st: DockerState, c: Container): unknown {
  return {
    Id: c.id,
    Created: new Date(c.created).toISOString(),
    Path: [...c.entrypoint, ...c.cmd][0] ?? '',
    Args: [...c.entrypoint, ...c.cmd].slice(1),
    State: { Status: c.state, Running: c.state === 'running', Paused: false, Restarting: c.state === 'restarting', OOMKilled: c.oomKilled, Dead: false, Pid: c.state === 'running' ? (c.hostPids[1] ?? 0) : 0, ExitCode: c.exitCode, Error: '', StartedAt: c.startedAt ? new Date(c.startedAt).toISOString() : '0001-01-01T00:00:00Z', FinishedAt: c.finishedAt ? new Date(c.finishedAt).toISOString() : '0001-01-01T00:00:00Z', ...(c.health ? { Health: { Status: c.health.status, FailingStreak: c.health.failing, Log: c.health.log.map((l) => ({ Start: new Date(l.start).toISOString(), End: new Date(l.start + 30).toISOString(), ExitCode: l.code, Output: l.out })) } } : {}) },
    Image: c.image.id,
    Name: `/${c.name}`,
    RestartCount: c.restartCount,
    HostConfig: {
      Binds: c.mounts.filter((m) => m.type === 'bind').map((m) => `${m.source}:${m.target}${m.ro ? ':ro' : ''}`),
      NetworkMode: c.networks[0]?.network ?? 'default',
      PortBindings: Object.fromEntries(c.ports.map((p) => [`${p.containerPort}/${p.proto}`, [{ HostIp: p.hostIp === '0.0.0.0' ? '' : p.hostIp, HostPort: String(p.hostPort) }]])),
      RestartPolicy: { Name: c.restart.name, MaximumRetryCount: c.restart.max },
      AutoRemove: c.autoRemove,
      Memory: Math.round((c.memoryMb ?? 0) * 1024 * 1024),
      NanoCpus: Math.round((c.cpus ?? 0) * 1e9),
    },
    Mounts: c.mounts.map((m) => (m.type === 'volume' ? { Type: 'volume', Name: m.source, Source: volDir(st, m.source), Destination: m.target, Driver: 'local', Mode: m.ro ? 'ro' : 'z', RW: !m.ro, Propagation: '' } : { Type: m.type, Source: m.source, Destination: m.target, Mode: m.ro ? 'ro' : '', RW: !m.ro, Propagation: 'rprivate' })),
    Config: { Hostname: c.hostname, User: c.user ?? '', ExposedPorts: Object.fromEntries(c.image.config.exposed.map((e) => [e, {}])), Env: Object.entries(c.env).map(([k, v]) => `${k}=${v}`), Cmd: c.cmd, Image: c.imageRef, Volumes: c.image.config.volumes.length ? Object.fromEntries(c.image.config.volumes.map((v) => [v, {}])) : null, WorkingDir: c.workdir ?? '', Entrypoint: c.entrypoint.length ? c.entrypoint : null, Labels: c.labels, ...(c.healthcheck ? { Healthcheck: { Test: c.healthcheck.test } } : {}) },
    NetworkSettings: {
      Ports: Object.fromEntries([...c.image.config.exposed.map((e) => [e, null]), ...c.ports.map((p) => [`${p.containerPort}/${p.proto}`, [{ HostIp: p.hostIp, HostPort: String(p.hostPort) }, ...(p.hostIp === '0.0.0.0' ? [{ HostIp: '::', HostPort: String(p.hostPort) }] : [])]])]),
      Networks: Object.fromEntries(c.networks.map((n) => [n.network, { Aliases: n.aliases.length ? n.aliases : null, MacAddress: n.mac, NetworkID: st.networks.get(n.network)?.id ?? '', Gateway: st.networks.get(n.network)?.gateway ?? '', IPAddress: c.state === 'running' ? n.ip : '', IPPrefixLen: 16, DNSNames: st.networks.get(n.network)?.builtin ? null : [c.name, short(c.id), ...n.aliases] }])),
    },
  }
}

function inspectImage(img: LocalImage): unknown {
  return {
    Id: img.id,
    RepoTags: img.refs,
    RepoDigests: img.digest ? img.refs.map((r) => `${r.slice(0, r.lastIndexOf(':'))}@${img.digest}`) : [],
    Created: img.created,
    Config: { User: img.config.user ?? '', ExposedPorts: Object.fromEntries(img.config.exposed.map((e) => [e, {}])), Env: Object.entries(img.config.env).map(([k, v]) => `${k}=${v}`), Cmd: img.config.cmd ?? null, Entrypoint: img.config.entrypoint ?? null, WorkingDir: img.config.workdir ?? '', Volumes: img.config.volumes.length ? Object.fromEntries(img.config.volumes.map((v) => [v, {}])) : null, Labels: img.config.labels, ...(img.config.healthcheck ? { Healthcheck: { Test: img.config.healthcheck.test } } : {}) },
    Architecture: 'amd64',
    Os: 'linux',
    Size: Math.round(img.sizeMb * 1e6),
    RootFS: { Type: 'layers', Layers: Array.from({ length: img.layers }, (_, k) => `sha256:${hex64(img.id + k)}`) },
  }
}

function printJson(ctx: CommandContext, v: unknown[], format?: string) {
  if (format) {
    for (const x of v) ctx.out(goTemplate(format, x) + '\n')
    return
  }
  ctx.out(JSON.stringify(v, null, 4) + '\n')
}

async function cmdExec(ctx: CommandContext, st: DockerState, args: string[]): Promise<number> {
  const withVal = ['-u', '--user', '-w', '--workdir', '-e', '--env']
  let i = 0
  let interactive = false
  let tty = false
  let user: string | undefined
  let workdir: string | undefined
  const env: string[] = []
  for (; i < args.length; i++) {
    const a = args[i]
    if (!a.startsWith('-')) break
    if (/^-[it]+$/.test(a)) {
      if (a.includes('i')) interactive = true
      if (a.includes('t')) tty = true
    } else if (a === '-d' || a === '--detach') {
      // nada
    } else if (withVal.includes(a)) {
      const v = args[++i]
      if (a === '-u' || a === '--user') user = v
      else if (a === '-w' || a === '--workdir') workdir = v
      else env.push(v)
    } else if (a.startsWith('--user=')) user = a.slice(7)
  }
  const ref = args[i]
  const cmd = args.slice(i + 1)
  if (!ref || !cmd.length) {
    ctx.err("docker: 'docker exec' requires at least 2 arguments\n\nUsage:  docker exec [OPTIONS] CONTAINER COMMAND [ARG...]\n\nSee 'docker exec --help' for more information\n")
    return 1
  }
  const c = findContainer(st, ref)
  if (!c) {
    ctx.err(`Error response from daemon: No such container: ${ref}\n`)
    return 1
  }
  if (c.state !== 'running' || !c.sys) {
    ctx.err(`Error response from daemon: container ${c.id} is not running\n`)
    return 1
  }
  const exe = cmd[0]
  const base = exe.split('/').pop()!
  if (!c.sys.commandSet?.has(base) && !(base === 'sh' && c.image.os !== 'scratch' && c.image.os !== 'distroless')) {
    ctx.err(`OCI runtime exec failed: exec failed: unable to start container process: exec: "${exe}": executable file not found in $PATH: unknown\n`)
    return 126
  }
  const u = user ?? c.user ?? 'root'
  const shUser = c.sys.users.has(u) ? u : /^\d+$/.test(u) ? ([...c.sys.users.values()].find((x) => x.uid === Number(u))?.name ?? 'root') : 'root'
  if (user && !c.sys.users.has(user) && !/^\d+$/.test(user)) {
    ctx.err(`unable to find user ${user}: no matching entries in passwd file\n`)
    return 126
  }
  const dir = workdir ?? c.workdir ?? c.image.config.workdir ?? '/'
  if (interactive && tty && /^(ba)?sh$|^ash$/.test(base) && cmd.length === 1) {
    ctx.sh.pushHost(c.sys, shUser, '', undefined, dir)
    for (const e of env) ctx.sh.vars.set(e.split('=')[0], e.split('=').slice(1).join('='))
    for (const [k, v] of Object.entries(c.env)) {
      ctx.sh.vars.set(k, v)
      ctx.sh.exported.add(k)
    }
    return 0
  }
  const line = cmd.length === 3 && /^(ba)?sh$/.test(base) && cmd[1] === '-c' ? cmd[2] : cmd.map((a) => (/[\s"'$;&|<>*?]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a)).join(' ')
  return ctx.sh.onHost(
    c.sys,
    shUser,
    async () => {
      for (const [k, v] of Object.entries(c.env)) {
        ctx.sh.vars.set(k, v)
        ctx.sh.exported.add(k)
      }
      for (const e of env) ctx.sh.vars.set(e.split('=')[0], e.split('=').slice(1).join('='))
      return ctx.sh.runSource(line, 'sh', [], { stdin: ctx.stdin, out: ctx.out, err: ctx.err, isTTY: tty })
    },
    dir,
  )
}

function cmdLogs(ctx: CommandContext, st: DockerState, args: string[]): number {
  const ref = positional(args, ['--tail', '-n', '--since', '--until'])[0]
  const c = ref ? findContainer(st, ref) : undefined
  if (!c) {
    ctx.err(`Error response from daemon: No such container: ${ref ?? ''}\n`)
    return 1
  }
  let lines = [...c.logs]
  // nginx: el access.log de la imagen va a la salida estándar.
  if (c.image.kind === 'nginx' && c.sys) {
    try {
      const acc = c.sys.vfs.readFile('/var/log/nginx/access.log', ROOT_CRED).split('\n').filter(Boolean)
      lines = [...lines, ...acc.map((line) => ({ t: vnow(), err: false, line }))]
    } catch {
      // sin access.log
    }
  }
  const tail = opt(args, '--tail', '-n')
  if (tail && tail !== 'all') lines = lines.slice(-Number(tail))
  const ts = args.includes('-t') || args.includes('--timestamps')
  for (const l of lines) (l.err ? ctx.err : ctx.out)(`${ts ? new Date(l.t).toISOString().replace('Z', '000000Z').replace(/\.(\d{3})000000Z/, '.$1000000Z') + ' ' : ''}${l.line}\n`)
  if (args.includes('-f') || args.includes('--follow')) ctx.err('[simulador] docker logs -f se queda mostrando líneas nuevas en vivo; acá termina enseguida. En una terminal real se corta con Ctrl+C.\n')
  return 0
}

async function cmdStopLike(ctx: CommandContext, st: DockerState, verb: 'stop' | 'start' | 'restart' | 'kill' | 'rm', args: string[]): Promise<number> {
  const force = args.includes('-f') || args.includes('--force')
  const vols = args.includes('-v') || args.includes('--volumes')
  const refs = positional(args, ['-t', '--time', '-s', '--signal'])
  if (!refs.length) {
    ctx.err(`docker: 'docker ${verb}' requires at least 1 argument\n\nUsage:  docker ${verb} [OPTIONS] CONTAINER [CONTAINER...]\n\nSee 'docker ${verb} --help' for more information\n`)
    return 1
  }
  let code = 0
  for (const ref of refs) {
    const c = findContainer(st, ref)
    if (!c) {
      ctx.err(`Error response from daemon: No such container: ${ref}\n`)
      code = 1
      continue
    }
    if (verb === 'rm') {
      if ((c.state === 'running' || c.state === 'restarting') && !force) {
        ctx.err(`Error response from daemon: cannot remove container "${c.name}": container is ${c.state}: stop the container before removing or force remove\n`)
        code = 1
        continue
      }
      if (c.state === 'running') exitContainerQuiet(ctx.sys, st, c, 137)
      removeContainer(ctx.sys, st, c, vols)
      ctx.out(`${ref}\n`)
      continue
    }
    if (verb === 'start') {
      if (c.state !== 'running') {
        for (const p of c.ports) {
          const taken = portTaken(ctx.sys, st, p)
          if (taken) {
            ctx.err(`Error response from daemon: failed to set up container networking: driver failed programming external connectivity on endpoint ${c.name} (${c.id}): ${taken}\nError: failed to start containers: ${ref}\n`)
            return 1
          }
        }
        await start(ctx.sys, st, c)
        if (c.startError) {
          ctx.err(`Error response from daemon: ${startErrorText(c)}\nError: failed to start containers: ${ref}\n`)
          code = 1
          continue
        }
      }
      ctx.out(`${ref}\n`)
      continue
    }
    if (c.state !== 'running' && c.state !== 'restarting') {
      if (verb === 'kill') {
        ctx.err(`Error response from daemon: cannot kill container: ${ref}: container ${c.id} is not running\n`)
        code = 1
        continue
      }
      if (verb === 'restart') await start(ctx.sys, st, c)
      ctx.out(`${ref}\n`)
      continue
    }
    // Un shell o un sleep como PID 1 no atiende SIGTERM: docker espera 10 s y lo mata (137).
    const exit = verb === 'kill' ? 137 : ignoresTerm(c) ? 137 : 0
    if (exit === 137 && verb !== 'kill') for (const h of System.sleepHooks) h(ctx.sys, Number(opt(args, '-t', '--time') ?? 10))
    c.stoppedByUser = verb !== 'restart'
    if (c.image.kind === 'nginx') log(c, [{ err: true, line: `${new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/-/g, '/')} [notice] 1#1: signal 3 (SIGQUIT) received, shutting down` }])
    if (c.image.kind === 'postgres') log(c, ['LOG:  received fast shutdown request', 'LOG:  aborting any active transactions', 'LOG:  database system is shut down'].map((l) => ({ err: true, line: `${new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, '.000 UTC')} [1] ${l}` })))
    exitContainerQuiet(ctx.sys, st, c, exit)
    if (verb === 'restart') await start(ctx.sys, st, c)
    ctx.out(`${ref}\n`)
  }
  return code
}

/** El proceso principal no termina con SIGTERM: un shell (CMD en forma de texto) o un sleep. */
function ignoresTerm(c: Container): boolean {
  const pid1 = c.sys?.procs.find((p) => p.pid === 1)
  return c.image.kind === 'shell' || /^(sleep|tail)/.test(c.cmd.join(' ')) || pid1?.comm === 'sh' || /^\/bin\/sh -c/.test(pid1?.cmd ?? '')
}

/** Parar sin aplicar la política de reinicio (lo paró una persona). */
function exitContainerQuiet(host: System, st: DockerState, c: Container, code: number) {
  const r = c.restart
  c.restart = { name: 'no', max: 0 }
  const auto = c.autoRemove
  c.autoRemove = false
  exitContainer(host, st, c, code)
  c.restart = r
  c.autoRemove = auto
  if (auto) removeContainer(host, st, c, true)
}

function cmdVolume(ctx: CommandContext, st: DockerState, args: string[]): number {
  const [sub, ...rest] = args
  const host = ctx.sys
  switch (sub) {
    case 'create': {
      const name = positional(rest, ['-d', '--driver', '--label', '-o', '--opt'])[0] ?? hex64(`vol:${vnow()}`)
      if (!st.volumes.has(name)) st.volumes.set(name, { name, created: new Date().toISOString(), labels: {}, anonymous: false })
      host.vfs.mkdirp(volDir(st, name), ROOT_CRED)
      ctx.out(`${name}\n`)
      return 0
    }
    case 'ls':
    case 'list': {
      const dangling = optAll(rest, '-f', '--filter').includes('dangling=true')
      const quiet = rest.includes('-q')
      const inUse = new Set(st.containers.flatMap((c) => c.mounts.filter((m) => m.type === 'volume').map((m) => m.source)))
      const list = [...st.volumes.values()].filter((v) => !dangling || !inUse.has(v.name))
      if (quiet) ctx.out(list.map((v) => v.name + '\n').join(''))
      else ctx.out(table([['DRIVER', 'VOLUME NAME'], ...list.map((v) => ['local', v.name])]))
      return 0
    }
    case 'inspect': {
      const out: unknown[] = []
      for (const n of positional(rest, ['-f', '--format'])) {
        const v = st.volumes.get(n)
        if (!v) {
          ctx.err(`Error response from daemon: get ${n}: no such volume\n`)
          return 1
        }
        out.push({ CreatedAt: v.created.replace(/\.\d+Z$/, 'Z'), Driver: 'local', Labels: v.labels, Mountpoint: volDir(st, v.name), Name: v.name, Options: null, Scope: 'local' })
      }
      printJson(ctx, out, opt(rest, '-f', '--format'))
      return 0
    }
    case 'rm':
    case 'remove': {
      let code = 0
      for (const n of positional(rest, [])) {
        if (!st.volumes.has(n)) {
          ctx.err(`Error response from daemon: get ${n}: no such volume\n`)
          code = 1
          continue
        }
        const users = st.containers.filter((c) => c.mounts.some((m) => m.type === 'volume' && m.source === n))
        if (users.length) {
          ctx.err(`Error response from daemon: remove ${n}: volume is in use - [${users.map((c) => c.id).join(', ')}]\n`)
          code = 1
          continue
        }
        removeVolume(host, st, n)
        ctx.out(`${n}\n`)
      }
      return code
    }
    case 'prune': {
      const all = rest.includes('-a') || rest.includes('--all')
      const inUse = new Set(st.containers.flatMap((c) => c.mounts.filter((m) => m.type === 'volume').map((m) => m.source)))
      const gone = [...st.volumes.values()].filter((v) => !inUse.has(v.name) && (all || v.anonymous))
      if (!rest.includes('-f') && !rest.includes('--force')) ctx.out(`WARNING! This will remove ${all ? 'all local volumes' : 'anonymous local volumes'} not used by at least one container.\nAre you sure you want to continue? [y/N] y\n`)
      if (gone.length) ctx.out(`Deleted Volumes:\n${gone.map((v) => v.name).join('\n')}\n\n`)
      for (const v of gone) removeVolume(host, st, v.name)
      ctx.out(`Total reclaimed space: ${gone.length ? size(gone.length * 41.3) : '0B'}\n`)
      return 0
    }
    default:
      ctx.err(`docker: unknown command: docker volume ${sub ?? ''}\n\nRun 'docker volume --help' for more information\n`)
      return 1
  }
}

function cmdNetwork(ctx: CommandContext, st: DockerState, args: string[]): number {
  const [sub, ...rest] = args
  switch (sub) {
    case 'create': {
      const name = positional(rest, ['-d', '--driver', '--subnet', '--gateway', '--label'])[0]
      if (!name) {
        ctx.err("docker: 'docker network create' requires 1 argument\n")
        return 1
      }
      if (st.networks.has(name)) {
        ctx.err(`Error response from daemon: network with name ${name} already exists\n`)
        return 1
      }
      const n = newNetwork(st, name, {}, rest.includes('--internal'))
      const subnet = opt(rest, '--subnet')
      if (subnet) {
        n.subnet = subnet
        n.prefix = Number(subnet.split('/')[1] ?? 16)
        n.gateway = opt(rest, '--gateway') ?? subnet.split('/')[0].replace(/\.\d+$/, '.1')
      }
      ensureIface(ctx.sys, n, false)
      ctx.out(`${n.id}\n`)
      return 0
    }
    case 'ls':
    case 'list':
      ctx.out(table([['NETWORK ID', 'NAME', 'DRIVER', 'SCOPE'], ...[...st.networks.values()].map((n) => [short(n.id), n.name, n.driver === 'none' ? 'null' : n.driver, 'local'])]))
      return 0
    case 'inspect': {
      const out: unknown[] = []
      for (const name of positional(rest, ['-f', '--format'])) {
        const n = st.networks.get(name)
        if (!n) {
          ctx.err(`Error response from daemon: network ${name} not found\n`)
          return 1
        }
        out.push({ Name: n.name, Id: n.id, Created: n.created, Scope: 'local', Driver: n.driver === 'none' ? 'null' : n.driver, EnableIPv6: false, IPAM: { Driver: 'default', Options: {}, Config: n.subnet ? [{ Subnet: n.subnet, Gateway: n.gateway }] : [] }, Internal: n.internal, Attachable: false, Ingress: false, Containers: Object.fromEntries(st.containers.filter((c) => c.state === 'running' && c.networks.some((x) => x.network === n.name)).map((c) => { const a = c.networks.find((x) => x.network === n.name)!; return [c.id, { Name: c.name, MacAddress: a.mac, IPv4Address: `${a.ip}/${n.prefix}`, IPv6Address: '' }] })), Options: n.builtin && n.name === 'bridge' ? { 'com.docker.network.bridge.default_bridge': 'true', 'com.docker.network.bridge.name': 'docker0' } : {}, Labels: n.labels })
      }
      printJson(ctx, out, opt(rest, '-f', '--format'))
      return 0
    }
    case 'rm':
    case 'remove': {
      let code = 0
      for (const name of positional(rest, [])) {
        const n = st.networks.get(name)
        if (!n) {
          ctx.err(`Error response from daemon: network ${name} not found\n`)
          code = 1
          continue
        }
        if (n.builtin) {
          ctx.err(`Error response from daemon: ${name} is a pre-defined network and cannot be removed\n`)
          code = 1
          continue
        }
        if (st.containers.some((c) => c.state === 'running' && c.networks.some((x) => x.network === name))) {
          ctx.err(`Error response from daemon: error while removing network: network ${name} id ${n.id} has active endpoints\n`)
          code = 1
          continue
        }
        st.networks.delete(name)
        ctx.sys.interfaces = ctx.sys.interfaces.filter((i) => i.name !== n.iface)
        ctx.out(`${name}\n`)
      }
      return code
    }
    case 'connect': {
      const [net, ref] = positional(rest, ['--alias', '--ip'])
      const n = st.networks.get(net ?? '')
      const c = findContainer(st, ref ?? '')
      if (!n) {
        ctx.err(`Error response from daemon: network ${net} not found\n`)
        return 1
      }
      if (!c) {
        ctx.err(`Error response from daemon: No such container: ${ref}\n`)
        return 1
      }
      if (c.networks.some((x) => x.network === net)) {
        ctx.err(`Error response from daemon: endpoint with name ${c.name} already exists in network ${net}\n`)
        return 1
      }
      const a = { network: n.name, ip: allocIp(n), aliases: optAll(rest, '--alias'), mac: `02:42:${hex64(c.id + n.name).slice(0, 8).replace(/(..)(?=.)/g, '$1:')}` }
      c.networks.push(a)
      if (c.sys) {
        c.sys.interfaces.push({ ...c.sys.interfaces[0], name: `eth${c.sys.interfaces.length}`, ip: `${a.ip}/${n.prefix}`, mac: a.mac })
        for (const o of peersOf(st, c)) {
          if (!o.sys!.lab.includes(c.sys)) o.sys!.lab.push(c.sys)
          if (!c.sys.lab.includes(o.sys!)) c.sys.lab.push(o.sys!)
        }
      }
      ensureIface(ctx.sys, n, true)
      return 0
    }
    case 'disconnect': {
      const [net, ref] = positional(rest, [])
      const c = findContainer(st, ref ?? '')
      if (!c || !c.networks.some((x) => x.network === net)) {
        ctx.err(`Error response from daemon: container ${ref} is not connected to network ${net}\n`)
        return 1
      }
      const a = c.networks.find((x) => x.network === net)!
      c.networks = c.networks.filter((x) => x !== a)
      if (c.sys) c.sys.interfaces = c.sys.interfaces.filter((i) => i.ip?.split('/')[0] !== a.ip)
      return 0
    }
    case 'prune': {
      const used = new Set(st.containers.flatMap((c) => c.networks.map((n) => n.network)))
      const gone = [...st.networks.values()].filter((n) => !n.builtin && !used.has(n.name))
      ctx.out(`WARNING! This will remove all custom networks not used by at least one container.\nAre you sure you want to continue? [y/N] y\n${gone.length ? `Deleted Networks:\n${gone.map((n) => n.name).join('\n')}\n` : ''}`)
      for (const n of gone) st.networks.delete(n.name)
      return 0
    }
    default:
      ctx.err(`docker: unknown command: docker network ${sub ?? ''}\n\nRun 'docker network --help' for more information\n`)
      return 1
  }
}

function cmdRmi(ctx: CommandContext, st: DockerState, refs: string[], force: boolean): number {
  let code = 0
  for (const ref of refs) {
    const img = findLocal(st, ref)
    if (!img) {
      ctx.err(`Error response from daemon: No such image: ${ref}\n`)
      code = 1
      continue
    }
    const users = st.containers.filter((c) => c.image === img)
    const n = normRef(ref)
    if (users.length && !force) {
      ctx.err(`Error response from daemon: conflict: unable to remove repository reference "${ref}" (must force) - container ${short(users[0].id)} is using its referenced image ${short(img.id)}\n`)
      code = 1
      continue
    }
    if (n && img.refs.includes(n) && img.refs.length > 1) {
      img.refs = img.refs.filter((r) => r !== n)
      ctx.out(`Untagged: ${n}\n`)
      continue
    }
    for (const r of img.refs) ctx.out(`Untagged: ${r}\n${img.digest ? `Untagged: ${r.slice(0, r.lastIndexOf(':'))}@${img.digest}\n` : ''}`)
    ctx.out(`Deleted: ${img.id}\n`)
    st.images = st.images.filter((x) => x !== img)
  }
  return code
}

function cmdPush(ctx: CommandContext, st: DockerState, ref: string): number {
  const img = findLocal(st, ref)
  const r = parseRef(ref)
  if (!img || !r) {
    ctx.err(`An image does not exist locally with the tag: ${ref}\n`)
    return 1
  }
  if (r.registry === 'docker.io') {
    ctx.err(`The push refers to repository [docker.io/${r.path}]\n`)
    ctx.err(`push access denied, repository does not exist or may require authorization: server message: insufficient_scope: authorization failed\n`)
    return 1
  }
  const reg = privateRegistry(ctx.sys, r.registry)
  if (!reg) {
    ctx.err(`The push refers to repository [${r.registry}/${r.path}]\nGet "https://${r.registry}/v2/": dial tcp: connect: connection refused\n`)
    return 1
  }
  if (needsTls(st, r.registry)) {
    ctx.err(`The push refers to repository [${r.registry}/${r.path}]\nGet "https://${r.registry}/v2/": http: server gave HTTP response to HTTPS client\n`)
    return 1
  }
  const shown = `${displayRepo(r)}:${r.tag}`
  img.digest ??= `sha256:${hex64(img.id + 'digest')}`
  reg.set(`${r.path}:${r.tag}`, { ...img, refs: [shown] })
  let out = `The push refers to repository [${r.registry}/${r.path}]\n`
  for (let k = 0; k < Math.min(img.layers, 6); k++) out += `${hex64(img.id + k).slice(0, 12)}: Pushed\n`
  out += `${r.tag}: digest: ${img.digest} size: ${1200 + img.layers * 180}\n`
  ctx.out(out)
  return 0
}

function cmdTop(ctx: CommandContext, st: DockerState, ref: string): number {
  const c = findContainer(st, ref)
  if (!c) {
    ctx.err(`Error response from daemon: No such container: ${ref}\n`)
    return 1
  }
  if (c.state !== 'running') {
    ctx.err(`Error response from daemon: container ${c.id} is not running\n`)
    return 1
  }
  const procs = ctx.sys.procs.filter((p) => c.hostPids.slice(1).includes(p.pid) && p.comm !== 'docker-proxy')
  ctx.out(table([['UID', 'PID', 'PPID', 'C', 'STIME', 'TTY', 'TIME', 'CMD'], ...procs.map((p) => [p.user, String(p.pid), String(p.ppid), '0', new Date(p.start).toTimeString().slice(0, 5), '?', '00:00:00', p.cmd])]))
  return 0
}

function cmdStats(ctx: CommandContext, st: DockerState, args: string[]): number {
  if (!args.includes('--no-stream')) ctx.err('[simulador] docker stats se actualiza en vivo; acá se muestra una sola vez (como --no-stream).\n')
  const list = st.containers.filter((c) => c.state === 'running')
  const mem = (c: Container) => (c.image.kind === 'postgres' ? 38.6 : c.image.kind === 'app' ? (c.image.app?.memoria_mb ?? 64) * 0.8 : c.image.kind === 'nginx' ? 9.4 : 2.1)
  const totalMb = ctx.sys.memTotalKb / 1024
  ctx.out(table([['CONTAINER ID', 'NAME', 'CPU %', 'MEM USAGE / LIMIT', 'MEM %', 'NET I/O', 'BLOCK I/O', 'PIDS'], ...list.map((c) => [short(c.id), c.name, '0.02%', `${mem(c).toFixed(2)}MiB / ${c.memoryMb ? `${c.memoryMb}MiB` : `${(totalMb / 1024).toFixed(2)}GiB`}`, `${((mem(c) / (c.memoryMb ?? totalMb)) * 100).toFixed(2)}%`, '1.2kB / 126B', '0B / 4.1kB', String(c.image.kind === 'postgres' ? 6 : c.image.kind === 'nginx' ? 3 : 1)])]))
  return 0
}

function systemDf(ctx: CommandContext, st: DockerState): number {
  const used = new Set(st.containers.map((c) => c.image.id))
  const imgMb = st.images.reduce((a, i) => a + i.sizeMb, 0)
  const relImg = st.images.filter((i) => !used.has(i.id)).reduce((a, i) => a + i.sizeMb, 0)
  const vols = [...st.volumes.values()]
  const inUse = new Set(st.containers.flatMap((c) => c.mounts.filter((m) => m.type === 'volume').map((m) => m.source)))
  ctx.out(table([['TYPE', 'TOTAL', 'ACTIVE', 'SIZE', 'RECLAIMABLE'], ['Images', String(st.images.length), String(used.size), size(imgMb), `${size(relImg)} (${imgMb ? Math.round((relImg / imgMb) * 100) : 0}%)`], ['Containers', String(st.containers.length), String(st.containers.filter((c) => c.state === 'running').length), '2.1kB', '0B (0%)'], ['Local Volumes', String(vols.length), String(vols.filter((v) => inUse.has(v.name)).length), size(vols.length * 41.3), `${size(vols.filter((v) => !inUse.has(v.name)).length * 41.3)} (${vols.length ? Math.round((vols.filter((v) => !inUse.has(v.name)).length / vols.length) * 100) : 0}%)`], ['Build Cache', '0', '0', '0B', '0B']]))
  return 0
}

/** Los subcomandos que vienen de otros módulos (build, compose). */
export const DOCKER_SUBCOMMANDS: Record<string, (ctx: CommandContext, st: DockerState, args: string[]) => Promise<number> | number> = {}

register('docker', {
  usage: 'docker COMMAND',
  summary: '  run | ps | images | pull | logs | exec | stop | start | rm | inspect | volume | network | build | compose | system df',
  async run(ctx) {
    const args = ctx.args
    const sub = args[0]
    if (!sub || sub === '--help' || sub === '-h') {
      ctx.out(`\nUsage:  docker [OPTIONS] COMMAND\n\nA self-sufficient runtime for containers\n\nCommon Commands:\n  run         Create and run a new container from an image\n  exec        Execute a command in a running container\n  ps          List containers\n  build       Build an image from a Dockerfile\n  pull        Download an image from a registry\n  push        Upload an image to a registry\n  images      List images\n  login       Authenticate to a registry\n  logout      Log out from a registry\n  version     Show the Docker version information\n  info        Display system-wide information\n\nManagement Commands:\n  compose*    Docker Compose\n  container   Manage containers\n  image       Manage images\n  network     Manage networks\n  system      Manage Docker\n  volume      Manage volumes\n\nRun 'docker COMMAND --help' for more information on a command.\n`)
      return 0
    }
    if (sub === '--version' || sub === '-v') {
      ctx.out(`Docker version ${DOCKER_VERSION}, build 6b2a5ee\n`)
      return 0
    }
    if (sub === 'version') {
      ctx.out(`Client: Docker Engine - Community\n Version:           ${DOCKER_VERSION}\n API version:       1.52\n Go version:        go1.25.4\n Git commit:        6b2a5ee\n Built:             Tue Nov 25 10:02:11 2026\n OS/Arch:           linux/amd64\n Context:           default\n\n`)
      const ok = ctx.sys.services.get('docker')?.active
      if (!ok) {
        ctx.err('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n')
        return 1
      }
      ctx.out(`Server: Docker Engine - Community\n Engine:\n  Version:          ${DOCKER_VERSION}\n  API version:      1.52 (minimum version 1.24)\n  Go version:       go1.25.4\n  Git commit:       e5f9a1c\n  OS/Arch:          linux/amd64\n containerd:\n  Version:          v${CONTAINERD_VERSION}\n runc:\n  Version:          1.3.3\n docker-init:\n  Version:          0.19.0\n`)
      return 0
    }
    if (ctx.name !== 'podman') await STATE.get(ctx.sys)?.ready
    const st = daemon(ctx)
    if (!st) return 1
    await tick(ctx.sys, st)
    const rest = args.slice(1)
    const plugin = DOCKER_SUBCOMMANDS[sub]
    if (plugin) {
      if (sub === 'compose' && !ctx.sys.installed.has('docker-compose-plugin')) {
        ctx.err("docker: unknown command: docker compose\n\nRun 'docker --help' for more information\n")
        return 1
      }
      return plugin(ctx, st, rest)
    }
    const c0 = rest[0]
    switch (sub) {
      case 'run':
        return cmdRun(ctx, st, rest)
      case 'create':
        return cmdRun(ctx, st, rest, true)
      case 'ps':
        return cmdPs(ctx, st, rest)
      case 'container':
        if (c0 === 'ls' || c0 === 'list' || c0 === 'ps') return cmdPs(ctx, st, rest.slice(1))
        if (c0 === 'prune') {
          const gone = st.containers.filter((c) => c.state === 'exited' || c.state === 'created')
          ctx.out(`WARNING! This will remove all stopped containers.\nAre you sure you want to continue? [y/N] y\n${gone.length ? `Deleted Containers:\n${gone.map((c) => c.id).join('\n')}\n\n` : ''}Total reclaimed space: 0B\n`)
          for (const c of gone) removeContainer(ctx.sys, st, c, false)
          return 0
        }
        if (c0 && ['run', 'create', 'exec', 'logs', 'stop', 'start', 'restart', 'kill', 'rm', 'inspect', 'top', 'stats', 'port'].includes(c0)) {
          ctx.args = [c0, ...rest.slice(1)]
          return this.run(ctx)
        }
        ctx.err(`docker: unknown command: docker container ${c0 ?? ''}\n`)
        return 1
      case 'images':
        return cmdImages(ctx, st, rest)
      case 'image':
        if (c0 === 'ls' || c0 === 'list') return cmdImages(ctx, st, rest.slice(1))
        if (c0 === 'pull') return pullImage(ctx, st, rest[1] ?? '') ? 0 : 1
        if (c0 === 'rm') return cmdRmi(ctx, st, positional(rest.slice(1), []), rest.includes('-f'))
        if (c0 === 'inspect') {
          const out: unknown[] = []
          for (const r of positional(rest.slice(1), ['-f', '--format'])) {
            const img = findLocal(st, r)
            if (!img) {
              ctx.err(`Error response from daemon: No such image: ${r}\n`)
              return 1
            }
            out.push(inspectImage(img))
          }
          printJson(ctx, out, opt(rest, '-f', '--format'))
          return 0
        }
        if (c0 === 'history' && DOCKER_SUBCOMMANDS['history']) return DOCKER_SUBCOMMANDS['history'](ctx, st, rest.slice(1))
        if (c0 === 'history') {
          const img = findLocal(st, rest[1] ?? '')
          if (!img) {
            ctx.err(`Error response from daemon: No such image: ${rest[1] ?? ''}\n`)
            return 1
          }
          ctx.out(table([['IMAGE', 'CREATED', 'CREATED BY', 'SIZE', 'COMMENT'], ...[...img.history].reverse().map((h, k) => [k === 0 ? short(img.id) : '<missing>', `${ago(Date.parse(h.created))} ago`, h.createdBy.length > 45 ? h.createdBy.slice(0, 44) + '…' : h.createdBy, size(h.sizeMb), h.comment ?? ''])]))
          return 0
        }
        if (c0 === 'prune') {
          const all = rest.includes('-a') || rest.includes('--all')
          const used = new Set(st.containers.map((c) => c.image.id))
          const gone = st.images.filter((i) => !used.has(i.id) && (all || !i.refs.length))
          ctx.out(`WARNING! This will remove all ${all ? 'images without at least one container associated to them' : 'dangling images'}.\nAre you sure you want to continue? [y/N] y\n${gone.length ? `Deleted Images:\n${gone.map((i) => `deleted: ${i.id}`).join('\n')}\n\n` : ''}Total reclaimed space: ${size(gone.reduce((a, i) => a + i.sizeMb, 0))}\n`)
          st.images = st.images.filter((i) => !gone.includes(i))
          return 0
        }
        if (c0 === 'tag' || c0 === 'build' || c0 === 'push') {
          ctx.args = [c0, ...rest.slice(1)]
          return this.run(ctx)
        }
        ctx.err(`docker: unknown command: docker image ${c0 ?? ''}\n`)
        return 1
      case 'pull': {
        const ref = positional(rest, ['--platform'])[0]
        const q = rest.includes('-q') || rest.includes('--quiet')
        if (!ref) {
          ctx.err("docker: 'docker pull' requires 1 argument\n")
          return 1
        }
        if (!ref.includes(':') && !ref.includes('@') && !q) ctx.out('Using default tag: latest\n')
        const got = pullImage(ctx, st, ref, q)
        if (got && q) ctx.out(`${parseRef(ref)?.registry}/${parseRef(ref)?.path}:${parseRef(ref)?.tag}\n`)
        return got ? 0 : 1
      }
      case 'rmi':
        return cmdRmi(ctx, st, positional(rest, []), rest.includes('-f') || rest.includes('--force'))
      case 'tag': {
        const [src, dst] = positional(rest, [])
        const img = src ? findLocal(st, src) : undefined
        const n = dst ? normRef(dst) : undefined
        if (!img) {
          ctx.err(`Error response from daemon: No such image: ${src ?? ''}\n`)
          return 1
        }
        if (!n) {
          ctx.err(`Error parsing reference: "${dst ?? ''}" is not a valid repository/tag: invalid reference format\n`)
          return 1
        }
        for (const other of st.images) other.refs = other.refs.filter((r) => r !== n)
        img.refs.push(n)
        return 0
      }
      case 'push':
        return cmdPush(ctx, st, c0 ?? '')
      case 'login':
        if (!rest.some((a) => a === '-u' || a.startsWith('--username'))) {
          ctx.err('[simulador] docker login pide usuario y contraseña; en el laboratorio usá: docker login REGISTRO -u USUARIO --password-stdin\n')
          return 1
        }
        ctx.out('\nWARNING! Your credentials are stored unencrypted in \'/root/.docker/config.json\'.\nConfigure a credential helper to remove this warning. See\nhttps://docs.docker.com/go/credential-store/\n\nLogin Succeeded\n')
        return 0
      case 'logout':
        ctx.out(`Removing login credentials for ${c0 ?? 'https://index.docker.io/v1/'}\n`)
        return 0
      case 'exec':
        return cmdExec(ctx, st, rest)
      case 'logs':
        return cmdLogs(ctx, st, rest)
      case 'stop':
      case 'start':
      case 'restart':
      case 'kill':
      case 'rm':
        return cmdStopLike(ctx, st, sub, rest)
      case 'inspect': {
        const fmt = opt(rest, '-f', '--format')
        const out: unknown[] = []
        for (const r of positional(rest, ['-f', '--format', '--type'])) {
          const c = findContainer(st, r)
          if (c) {
            out.push(inspectContainer(st, c))
            continue
          }
          const img = findLocal(st, r)
          if (img) {
            out.push(inspectImage(img))
            continue
          }
          const v = st.volumes.get(r)
          if (v) {
            out.push({ CreatedAt: v.created, Driver: 'local', Labels: v.labels, Mountpoint: volDir(st, v.name), Name: v.name, Scope: 'local' })
            continue
          }
          if (!fmt) ctx.out('[]\n')
          ctx.err(`Error: No such object: ${r}\n`)
          return 1
        }
        printJson(ctx, out, fmt)
        return 0
      }
      case 'port': {
        const c = findContainer(st, c0 ?? '')
        if (!c) {
          ctx.err(`Error response from daemon: No such container: ${c0 ?? ''}\n`)
          return 1
        }
        for (const p of c.ports) ctx.out(`${p.containerPort}/${p.proto} -> ${p.hostIp}:${p.hostPort}\n${p.hostIp === '0.0.0.0' ? `${p.containerPort}/${p.proto} -> [::]:${p.hostPort}\n` : ''}`)
        return 0
      }
      case 'top':
        return cmdTop(ctx, st, c0 ?? '')
      case 'stats':
        return cmdStats(ctx, st, rest)
      case 'volume':
        return cmdVolume(ctx, st, rest)
      case 'network':
        return cmdNetwork(ctx, st, rest)
      case 'system':
        if (c0 === 'df') return systemDf(ctx, st)
        if (c0 === 'prune') {
          const stopped = st.containers.filter((c) => c.state === 'exited' || c.state === 'created')
          for (const c of stopped) removeContainer(ctx.sys, st, c, false)
          const used = new Set(st.containers.map((c) => c.image.id))
          const gone = st.images.filter((i) => !used.has(i.id) && (!i.refs.length || rest.includes('-a') || rest.includes('--all')))
          st.images = st.images.filter((i) => !gone.includes(i))
          ctx.out(`WARNING! This will remove:\n  - all stopped containers\n  - all networks not used by at least one container\n  - all ${rest.includes('-a') ? 'images without at least one container associated to them' : 'dangling images'}\n  - unused build cache\n\nAre you sure you want to continue? [y/N] y\n${stopped.length ? `Deleted Containers:\n${stopped.map((c) => c.id).join('\n')}\n\n` : ''}Total reclaimed space: ${size(gone.reduce((a, i) => a + i.sizeMb, 0))}\n`)
          return 0
        }
        if (c0 === 'info') {
          ctx.args = ['info']
          return this.run(ctx)
        }
        ctx.err(`docker: unknown command: docker system ${c0 ?? ''}\n`)
        return 1
      case 'info': {
        const running = st.containers.filter((c) => c.state === 'running').length
        ctx.out(`Client: Docker Engine - Community\n Version:    ${DOCKER_VERSION}\n Context:    default\n Debug Mode: false\n Plugins:\n  buildx: Docker Buildx (Docker Inc.)\n    Version:  v${BUILDX_VERSION}\n  compose: Docker Compose (Docker Inc.)\n    Version:  v${COMPOSE_VERSION}\n\nServer:\n Containers: ${st.containers.length}\n  Running: ${running}\n  Paused: 0\n  Stopped: ${st.containers.length - running}\n Images: ${st.images.length}\n Server Version: ${DOCKER_VERSION}\n Storage Driver: overlayfs\n  driver-type: io.containerd.snapshotter.v1\n Logging Driver: json-file\n Cgroup Driver: systemd\n Cgroup Version: 2\n Runtimes: io.containerd.runc.v2 runc\n Default Runtime: runc\n Security Options:\n  seccomp\n   Profile: builtin\n  cgroupns\n Kernel Version: ${ctx.sys.kernelRelease ?? KERNEL_VERSION[ctx.sys.distro === 'rocky' ? 'rocky' : 'ubuntu']}\n Operating System: ${ctx.sys.distro === 'rocky' ? 'Rocky Linux 10.0 (Red Quartz)' : 'Ubuntu 24.04.2 LTS'}\n OSType: linux\n Architecture: x86_64\n CPUs: ${ctx.sys.ncpu}\n Total Memory: ${(ctx.sys.memTotalKb / 1024 / 1024).toFixed(2)}GiB\n Name: ${ctx.sys.hostname}\n Docker Root Dir: /var/lib/docker\n Live Restore Enabled: false\n`)
        return 0
      }
      default:
        ctx.err(`docker: unknown command: docker ${sub}\n\nRun 'docker --help' for more information\n`)
        return 1
    }
  },
})

// ---------------------------------------------------------------------------------------
// Docker que ya estaba instalado (el estado inicial del ejercicio)
// ---------------------------------------------------------------------------------------

/** Una imagen del catálogo, sin bajarla (ya estaba en el equipo). */
export function catalogImage(st: DockerState, ref: string): LocalImage | undefined {
  const r = parseRef(ref)
  const spec = r ? findImage(r) : undefined
  if (!r || !spec) return undefined
  return findLocal(st, ref) ?? addImage(st, { ...fromCatalog(spec, r.tag, displayRepo(r)), created: spec.created })
}

System.initHooks.push((sys, state) => {
  const d = state.docker
  if (!d) return
  CURRENT = sys
  for (const p of DOCKER_PKGS) sys.installPackage(p, true)
  for (const name of ['containerd', 'docker']) {
    const s = sys.services.get(name)
    if (!s) continue
    s.enabled = true
    if (d.activo && !s.active) {
      s.active = true
      s.since = sys.bootTime + 30_000
      s.pid = sys.spawnService(name, s.since).pid
    }
  }
  const g = sys.groups.get('docker')
  if (g) for (const u of d.grupo) if (!g.members.includes(u)) g.members.push(u)
  const st = dockerState(sys)
  st.apps = d.apps
  ensureIface(sys, st.networks.get('bridge')!, true)
  for (const ref of d.imagenes) catalogImage(st, ref)
  for (const v of d.volumenes) {
    st.volumes.set(v, { name: v, created: new Date(sys.bootTime).toISOString(), labels: {}, anonymous: false })
    sys.vfs.mkdirp(volDir(st, v), ROOT_CRED)
  }
  for (const n of d.redes) if (!st.networks.has(n)) ensureIface(sys, newNetwork(st, n), true)
  if (!d.contenedores.length) return
  // Los contenedores arrancan apenas el equipo está armado (después de conectar la red del laboratorio).
  st.ready = Promise.resolve().then(async () => {
    for (const spec of d.contenedores) {
      const img = catalogImage(st, spec.imagen) ?? findLocal(st, spec.imagen)
      if (!img) throw new Error(`docker: la imagen ${spec.imagen} no está en el catálogo`)
      const fake = { sh: { resolve: (x: string) => normalizePath(x, '/root') }, sys } as unknown as CommandContext
      const mounts = parseMounts(fake, spec.volumenes, [])
      const ports = parsePorts(spec.puertos, img, false)
      if (typeof mounts === 'string' || typeof ports === 'string') throw new Error(`docker: ${spec.nombre}: ${mounts}${ports}`)
      const rm = /^(no|always|unless-stopped|on-failure)(?::(\d+))?$/.exec(spec.reinicio)
      const c = createContainer(st, {
        name: spec.nombre,
        image: img,
        imageRef: spec.imagen,
        cmd: spec.comando,
        env: spec.entorno,
        ports,
        mounts,
        networks: spec.red ? [{ name: spec.red, aliases: [] }] : [],
        restart: { name: (rm?.[1] ?? 'no') as Container['restart']['name'], max: Number(rm?.[2] ?? 0) },
        memoryMb: spec.memoria ? memBytesMb(spec.memoria) : undefined,
        labels: {},
        autoRemove: false,
      })
      if (typeof c === 'string') throw new Error(`docker: ${c}`)
      c.created = sys.bootTime + 60_000
      if (!d.activo) continue
      await start(sys, st, c)
      // Lo que estaba de antes ya terminó de arrancar hace rato.
      if (c.sys) c.sys.startingUntil = undefined
      for (const cmd of spec.al_iniciar) await runIn(c, cmd)
      c.startedAt = sys.bootTime + 60_000
      if (spec.estado === 'exited') exitContainerQuiet(sys, st, c, 0)
    }
    // Lo que escribieron los comandos de preparación no es parte de los registros que ve el estudiante.
    st.ready = undefined
  })
})

// ---------------------------------------------------------------------------------------
// Para las verificaciones de los ejercicios
// ---------------------------------------------------------------------------------------

/** Las verificaciones docker_* de los ejercicios. */
export function verifyDocker(sys: System, check: object): { ok: boolean; label: string } | undefined {
  const st = STATE.get(sys)
  if ('docker_contenedor' in check) {
    const c = check as { docker_contenedor: string; existe: boolean; estado?: string; imagen?: string; puerto?: string; monta_volumen?: string; monta_carpeta?: string; red?: string; reinicio?: string; salud?: string; variable?: string; corre_como?: string; memoria_mb?: number; reinicios_min?: number }
    const k = st ? findContainer(st, c.docker_contenedor) : undefined
    const parts: string[] = []
    let ok = !!k === c.existe
    if (k && c.existe) {
      if (c.estado) {
        parts.push(c.estado === 'running' ? 'corriendo' : `en estado ${c.estado}`)
        ok &&= k.state === c.estado
      }
      if (c.imagen) {
        parts.push(`con la imagen ${c.imagen}`)
        ok &&= k.image.refs.includes(normRef(c.imagen) ?? c.imagen) || normRef(k.imageRef) === normRef(c.imagen)
      }
      if (c.puerto) {
        parts.push(`publicando ${c.puerto}`)
        const m = /^(?:(\d+\.\d+\.\d+\.\d+):)?(\d+):(\d+)(?:\/(tcp|udp))?$/.exec(c.puerto)
        ok &&= !!m && k.ports.some((p) => p.hostPort === Number(m[2]) && p.containerPort === Number(m[3]) && (!m[1] || p.hostIp === m[1]) && p.proto === (m[4] ?? 'tcp'))
      }
      if (c.monta_volumen) {
        const [vol, path] = c.monta_volumen.split(':')
        parts.push(`con el volumen ${vol}${path ? ` en ${path}` : ''}`)
        ok &&= k.mounts.some((m) => m.type === 'volume' && m.source === vol && (!path || m.target === path))
      }
      if (c.monta_carpeta) {
        const [src, dst] = c.monta_carpeta.split(':')
        parts.push(`con la carpeta ${src} montada${dst ? ` en ${dst}` : ''}`)
        ok &&= k.mounts.some((m) => m.type === 'bind' && normalizePath(m.source) === normalizePath(src) && (!dst || m.target === dst))
      }
      if (c.red) {
        parts.push(`en la red ${c.red}`)
        ok &&= k.networks.some((n) => n.network === c.red)
      }
      if (c.reinicio) {
        parts.push(`con reinicio ${c.reinicio}`)
        ok &&= `${k.restart.name}${k.restart.max ? `:${k.restart.max}` : ''}` === c.reinicio || k.restart.name === c.reinicio
      }
      if (c.salud) {
        parts.push(`con salud ${c.salud}`)
        ok &&= k.health?.status === c.salud
      }
      if (c.variable) {
        const [key, ...val] = c.variable.split('=')
        parts.push(`con la variable ${key}`)
        ok &&= key in k.env && (!val.length || k.env[key] === val.join('='))
      }
      if (c.corre_como) {
        parts.push(`corriendo como ${c.corre_como}`)
        ok &&= (k.user ?? 'root') === c.corre_como || (c.corre_como === 'root' && !k.user)
      }
      if (c.memoria_mb !== undefined) {
        parts.push(`con límite de ${c.memoria_mb} MB de memoria`)
        ok &&= k.memoryMb === c.memoria_mb
      }
      if (c.reinicios_min !== undefined) {
        parts.push(`con al menos ${c.reinicios_min} reinicios`)
        ok &&= k.restartCount >= c.reinicios_min
      }
    }
    return { ok, label: c.existe ? `Docker tiene el contenedor ${c.docker_contenedor}${parts.length ? ` ${parts.join(', ')}` : ''}` : `No existe el contenedor ${c.docker_contenedor}` }
  }
  if ('docker_imagen' in check) {
    const c = check as { docker_imagen: string; existe: boolean; corre_como?: string; puerto?: string; capas_max?: number; tamano_max_mb?: number; base?: string }
    const img = st ? findLocal(st, c.docker_imagen) : undefined
    let ok = !!img === c.existe
    const parts: string[] = []
    if (img && c.existe) {
      if (c.corre_como) {
        parts.push(`que corre como ${c.corre_como}`)
        ok &&= (img.config.user ?? 'root') === c.corre_como
      }
      if (c.puerto) {
        parts.push(`que expone ${c.puerto}`)
        ok &&= img.config.exposed.includes(c.puerto.includes('/') ? c.puerto : `${c.puerto}/tcp`)
      }
      if (c.capas_max !== undefined) {
        parts.push(`con ${c.capas_max} capas o menos`)
        ok &&= img.layers <= c.capas_max
      }
      if (c.tamano_max_mb !== undefined) {
        parts.push(`de ${c.tamano_max_mb} MB o menos`)
        ok &&= img.sizeMb <= c.tamano_max_mb
      }
      if (c.base) {
        parts.push(`basada en ${c.base}`)
        ok &&= normRef(img.base ?? '') === normRef(c.base)
      }
    }
    return { ok, label: c.existe ? `Docker tiene la imagen ${c.docker_imagen}${parts.length ? ` ${parts.join(', ')}` : ''}` : `No está la imagen ${c.docker_imagen}` }
  }
  if ('docker_volumen' in check) {
    const c = check as { docker_volumen: string; existe: boolean; en_uso?: boolean }
    const v = st?.volumes.get(c.docker_volumen)
    const used = !!st?.containers.some((k) => k.mounts.some((m) => m.type === 'volume' && m.source === c.docker_volumen))
    const ok = !!v === c.existe && (c.en_uso === undefined || used === c.en_uso)
    return { ok, label: c.existe ? `Docker tiene el volumen ${c.docker_volumen}${c.en_uso === true ? ' en uso' : c.en_uso === false ? ' sin usar' : ''}` : `No existe el volumen ${c.docker_volumen}` }
  }
  if ('docker_red' in check) {
    const c = check as { docker_red: string; existe: boolean; contenedores: string[] }
    const n = st?.networks.get(c.docker_red)
    const ok = !!n === c.existe && c.contenedores.every((name) => !!st && st.containers.some((k) => k.name === name && k.networks.some((x) => x.network === c.docker_red)))
    return { ok, label: c.existe ? `Docker tiene la red ${c.docker_red}${c.contenedores.length ? ` con ${c.contenedores.join(', ')}` : ''}` : `No existe la red ${c.docker_red}` }
  }
  return undefined
}

export function containersOf(sys: System): Container[] {
  return STATE.get(sys)?.containers ?? []
}

export function volumesOf(sys: System): string[] {
  return [...(STATE.get(sys)?.volumes.keys() ?? [])]
}

export function imagesOf(sys: System): LocalImage[] {
  return STATE.get(sys)?.images ?? []
}

export { fromCatalog, addImage, checkHealth, runIn, splitShort, startErrorText, start as startContainer, exitContainerQuiet, removeContainer, newNetwork, ensureIface, findContainer, statusText, portsText, table, ago, size, short, positional, opt, optAll, findImage, parseEnvFile, memBytesMb, parsePorts, parseMounts, portTaken, tick }
