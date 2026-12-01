/**
 * Cómo arranca un contenedor en el simulador: un equipo liviano (System) con solo los archivos y
 * los programas de su imagen, su IP en la red de Docker y su proceso principal. Lo que hace al
 * arrancar depende de la imagen: nginx sirve con el motor web, postgres usa el motor de bases
 * (con los datos en su volumen), las aplicaciones propias responden por HTTP y revisan su base, y
 * las imágenes de sistema (alpine, debian) corren el comando que se les pase.
 */
import { KERNEL_VERSION, System, type Service } from './system'
import { UBUNTU_PACKAGES } from './packages'
import { DEBIAN_EXTRA } from '../containers/pkgs'
import { aptListsPresent } from './apk'
import { installedPyModules, PYPI } from './pytools'
import { bashStateSchema } from './schema'
import { normalizePath, ROOT_CRED, VFS, type Cred } from './vfs'
import { web } from './http'
import { reach } from './http'
import { attachServer, dbServer, newDb, type DbServer } from './db/engine'
import type { ImageSpec, ImageConfig, ImageKind, ImageOs } from '../containers/images'

/** Lo que hace una aplicación propia (la imagen construida desde un contexto del ejercicio). */
export interface AppSpec {
  puerto: number
  cuerpo?: string
  tipo_contenido?: string
  /** Variable con la URL de la base (postgresql://usuario:clave@host:5432/base). */
  base_de_datos?: string
  /** Variables sin las que no arranca. */
  requiere?: string[]
  /** Memoria que usa (MB): con --memory menor, el kernel la mata (OOMKilled). */
  memoria_mb?: number
  /** Ruta que responde 200 si la app está sana (para HEALTHCHECK). */
  salud?: string
  /** Líneas que escribe al arrancar. */
  arranque?: string[]
  /** Mensaje cuando no llega a la base. */
  error_base?: string
  /** Paquetes de Python que importa (si no, los de requirements.txt). */
  paquetes?: string[]
}

/** Una imagen en el equipo: una del catálogo o una construida con docker build. */
export interface LocalImage {
  id: string
  refs: string[]
  created: string
  sizeMb: number
  layers: number
  os: ImageOs
  osVersion: string
  kind: ImageKind
  config: ImageConfig
  versions: Record<string, string>
  commands: string[]
  vulns: ImageSpec['vulns']
  /** Archivos que agregó el Dockerfile (COPY, ADD, RUN que escribe). */
  files: Record<string, ImageFile>
  /** Archivos de la base que borró algún RUN. */
  removed?: string[]
  /** Usuarios que creó el Dockerfile (useradd, adduser). */
  users: { name: string; uid: number }[]
  app?: AppSpec
  digest?: string
  /** Para docker history: una línea por capa. */
  history: { created: string; createdBy: string; sizeMb: number; comment?: string }[]
  /** Base de la que salió (para trivy y docker history). */
  base?: string
}

export interface ImageFile {
  content: string
  mode?: number
  /** Nombre de usuario o "uid:gid". */
  owner?: string
  /** Tamaño en bytes (los programas simulados ocupan más que su contenido). */
  size?: number
  type?: 'file' | 'dir' | 'link'
}

export interface Mount {
  type: 'volume' | 'bind' | 'tmpfs'
  source: string
  target: string
  ro: boolean
}

export interface BootResult {
  /** undefined: quedó corriendo. Un número: terminó con ese código. */
  exitCode?: number
  logs: { err: boolean; line: string }[]
  oom?: boolean
  /** Proceso principal (lo que muestran ps y docker top). */
  proc?: { cmd: string; user: string; comm: string; children?: { cmd: string; user: string; comm: string }[] }
}

export interface BootInput {
  host: System
  id: string
  name: string
  image: LocalImage
  env: Record<string, string>
  cmd: string[]
  user?: string
  workdir?: string
  ip: string
  prefix: number
  gateway: string
  hostname: string
  mounts: Mount[]
  memoryMb?: number
  /** Servidor de base que ya vive en el volumen de datos (si lo hay). */
  volumeDb?: DbServer
  /** Para guardar el servidor de base en el volumen la primera vez. */
  saveDb?: (s: DbServer) => void
  /** Ruta del volumen de datos (para avisar si está montado donde no corresponde). */
  peers: () => System[]
  resolve: (name: string) => string | undefined
}

/** Un "servicio" adentro del contenedor (no hay systemd: es el proceso principal). */
function svc(name: string, ports: number[]): Service {
  return { name, description: name, active: true, enabled: false, failed: false, ports, since: Date.now(), pid: 1 }
}

const nowLog = () => {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

const isoLog = () => new Date().toISOString().replace('Z', '000000Z').replace(/\.(\d{3})000000Z$/, '.$1000Z')

const OS_RELEASE: Record<string, (v: string) => string> = {
  debian: (v) => `PRETTY_NAME="Debian GNU/Linux ${v.split('.')[0]} (${Number(v.split('.')[0]) >= 13 ? 'trixie' : 'bookworm'})"\nNAME="Debian GNU/Linux"\nVERSION_ID="${v.split('.')[0]}"\nVERSION="${v.split('.')[0]} (${Number(v.split('.')[0]) >= 13 ? 'trixie' : 'bookworm'})"\nVERSION_CODENAME=${Number(v.split('.')[0]) >= 13 ? 'trixie' : 'bookworm'}\nID=debian\nHOME_URL="https://www.debian.org/"\nSUPPORT_URL="https://www.debian.org/support"\nBUG_REPORT_URL="https://bugs.debian.org/"\n`,
  alpine: (v) => `NAME="Alpine Linux"\nID=alpine\nVERSION_ID=${v}\nPRETTY_NAME="Alpine Linux v${v.split('.').slice(0, 2).join('.')}"\nHOME_URL="https://alpinelinux.org/"\nBUG_REPORT_URL="https://gitlab.alpinelinux.org/alpine/aports/-/issues"\n`,
  ubuntu: (v) => `PRETTY_NAME="Ubuntu ${v} LTS"\nNAME="Ubuntu"\nVERSION_ID="${v}"\nVERSION="${v} LTS"\nID=ubuntu\nID_LIKE=debian\nHOME_URL="https://www.ubuntu.com/"\n`,
}

const NGINX_CONF = `
user  nginx;
worker_processes  auto;

error_log  /var/log/nginx/error.log notice;
pid        /run/nginx.pid;


events {
    worker_connections  1024;
}


http {
    include       /etc/nginx/mime.types;
    default_type  application/octet-stream;

    log_format  main  '$remote_addr - $remote_user [$time_local] "$request" '
                      '$status $body_bytes_sent "$http_referer" '
                      '"$http_user_agent" "$http_x_forwarded_for"';

    access_log  /var/log/nginx/access.log  main;

    sendfile        on;
    #tcp_nopush     on;

    keepalive_timeout  65;

    #gzip  on;

    include /etc/nginx/conf.d/*.conf;
}
`

const NGINX_DEFAULT = `server {
    listen       80;
    listen  [::]:80;
    server_name  localhost;

    #access_log  /var/log/nginx/host.access.log  main;

    location / {
        root   /usr/share/nginx/html;
        index  index.html index.htm;
    }

    #error_page  404              /404.html;

    # redirect server error pages to the static page /50x.html
    #
    error_page   500 502 503 504  /50x.html;
    location = /50x.html {
        root   /usr/share/nginx/html;
    }
}
`

const NGINX_INDEX = `<!DOCTYPE html>
<html>
<head>
<title>Welcome to nginx!</title>
<style>
html { color-scheme: light dark; }
body { width: 35em; margin: 0 auto;
font-family: Tahoma, Verdana, Arial, sans-serif; }
</style>
</head>
<body>
<h1>Welcome to nginx!</h1>
<p>If you see this page, nginx is successfully installed and working.
Further configuration is required for the web server to be used.</p>

<p>For online documentation and support please refer to
<a href="https://nginx.org/">nginx.org</a>.<br/>
Commercial support is available at
<a href="https://www.f5.com/nginx">www.f5.com/nginx</a>.</p>

<p><em>Thank you for using nginx.</em></p>
</body>
</html>
`

const HELLO = `
Hello from Docker!
This message shows that your installation appears to be working correctly.

To generate this message, Docker took the following steps:
 1. The Docker client contacted the Docker daemon.
 2. The Docker daemon pulled the "hello-world" image from the Docker Hub.
    (amd64)
 3. The Docker daemon created a new container from that image which runs the
    executable that produces the output you are currently reading.
 4. The Docker daemon streamed that output to the Docker client, which sent it
    to your terminal.

To try something more ambitious, you can run an Ubuntu container with:
 $ docker run -it ubuntu bash

Share images, automate workflows, and more with a free Docker ID:
 https://hub.docker.com/

For more examples and ideas, visit:
 https://docs.docker.com/get-started/
`

const IMAGE_USERS: Record<string, { name: string; uid: number; home: string }[]> = {
  nginx: [{ name: 'nginx', uid: 101, home: '/nonexistent' }],
  postgres: [{ name: 'postgres', uid: 999, home: '/var/lib/postgresql' }],
  mariadb: [{ name: 'mysql', uid: 999, home: '/var/lib/mysql' }],
  redis: [{ name: 'redis', uid: 999, home: '/home/redis' }],
  runtime: [],
  app: [],
}

function passwd(users: { name: string; uid: number; home: string }[], os: ImageOs): string {
  const sh = os === 'alpine' ? '/bin/sh' : '/bin/bash'
  const nologin = os === 'alpine' ? '/sbin/nologin' : '/usr/sbin/nologin'
  const lines = [`root:x:0:0:root:/root:${sh}`, `daemon:x:1:1:daemon:/usr/sbin:${nologin}`, `bin:x:2:2:bin:/bin:${nologin}`, `nobody:x:65534:65534:nobody:/nonexistent:${nologin}`]
  for (const u of users) lines.push(`${u.name}:x:${u.uid}:${u.uid}::${u.home}:${nologin}`)
  return lines.join('\n') + '\n'
}

/** Lo que agregó (o borró) el Dockerfile, encima de los archivos de la base. */
export function applyImageFiles(sys: System, img: LocalImage) {
  const v = sys.vfs
  for (const p of img.removed ?? []) {
    try {
      v.removeTree(p, ROOT_CRED)
    } catch {
      // ya no estaba
    }
  }
  for (const [p, f] of Object.entries(img.files).sort(([a], [b]) => a.length - b.length)) {
    const parent = p.slice(0, p.lastIndexOf('/')) || '/'
    v.mkdirp(parent, ROOT_CRED)
    try {
      if (f.type === 'dir') v.mkdirp(p, ROOT_CRED)
      else if (f.type === 'link') {
        if (v.exists(p, ROOT_CRED, false)) v.unlink(p, ROOT_CRED)
        v.symlink(f.content, p, ROOT_CRED)
        continue
      } else v.writeFile(p, f.content, ROOT_CRED, { mode: f.mode ?? 0o644 })
      const node = v.stat(p, ROOT_CRED)
      if (f.mode !== undefined) node.mode = f.mode
      if (f.size !== undefined && f.type !== 'dir') node.size = f.size
      if (f.owner) {
        const num = /^(\d+):(\d+)$/.exec(f.owner)
        const u = num ? undefined : [...sys.users.values()].find((x) => x.name === f.owner || String(x.uid) === f.owner)
        if (num) v.chown(p, Number(num[1]), Number(num[2]), ROOT_CRED)
        else if (u) v.chown(p, u.uid, u.gid, ROOT_CRED)
      }
    } catch {
      // una ruta que choca con otra (archivo donde había carpeta): se deja como está
    }
  }
}

/** El equipo liviano de un contenedor: solo los archivos y programas de la imagen. */
export function makeContainerSys(b: BootInput): System {
  const img = b.image
  const state = bashStateSchema.parse({
    distro: 'ubuntu',
    hostname: b.hostname,
    usuario: 'root',
    selinux: 'disabled',
    red: { interfaces: [{ nombre: 'eth0', ip: `${b.ip}/${b.prefix}`, estado: 'UP' }], puerta_enlace: b.gateway, internet: b.host.internet },
  })
  const sys = new System(state)
  sys.vfs = new VFS()
  sys.procs = []
  sys.services.clear()
  sys.timers.clear()
  sys.journal = []
  const v = sys.vfs
  for (const d of ['/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/local/bin', '/usr/local/sbin', '/usr/share', '/usr/lib', '/etc', '/root', '/home', '/var/log', '/var/lib', '/var/cache', '/run', '/dev', '/proc', '/sys', '/opt', '/srv', '/mnt']) v.mkdirp(d, ROOT_CRED)
  v.mkdirp('/tmp', ROOT_CRED, 0o1777)
  v.stat('/tmp', ROOT_CRED).mode = 0o1777
  v.writeFile('/dev/null', '', ROOT_CRED, { mode: 0o666 })
  if (img.os !== 'scratch' && img.os !== 'distroless') {
    v.writeFile('/etc/os-release', (OS_RELEASE[img.os] ?? OS_RELEASE.debian)(img.osVersion), ROOT_CRED)
  }
  v.writeFile('/etc/hostname', `${b.hostname}\n`, ROOT_CRED)
  v.writeFile('/etc/hosts', `127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\nfe00::\tip6-localnet\nff00::\tip6-mcastprefix\nff02::1\tip6-allnodes\nff02::2\tip6-allrouters\n${b.ip}\t${b.hostname}\n`, ROOT_CRED)
  const users = [...(IMAGE_USERS[img.kind] ?? []), ...img.users.map((u) => ({ name: u.name, uid: u.uid, home: `/home/${u.name}` }))]
  v.writeFile('/etc/passwd', passwd(users, img.os), ROOT_CRED)
  v.writeFile('/etc/group', ['root:x:0:', 'daemon:x:1:', 'bin:x:2:', 'nogroup:x:65534:', ...users.map((u) => `${u.name}:x:${u.uid}:`)].join('\n') + '\n', ROOT_CRED)
  // Los usuarios de la imagen, para id, whoami y los permisos de los archivos.
  for (const [n] of [...sys.users]) if (n !== 'root') sys.users.delete(n)
  for (const u of users) if (!sys.users.has(u.name)) sys.addSystemUser(u.name, u.uid, u.home, '')
  if (!sys.users.has('nobody')) sys.addSystemUser('nobody', 65534, '/nonexistent', '')
  // Programas: solo los de la imagen.
  sys.commandSet = new Set(img.commands)
  for (const c of img.commands) v.writeFile(`/usr/bin/${c}`, '\x7fELF\x02\x01\x01', ROOT_CRED, { mode: 0o755 })
  if (img.os !== 'scratch' && img.os !== 'distroless') v.symlink(img.os === 'alpine' ? '/bin/busybox' : 'bash', '/bin/sh', ROOT_CRED)
  applyImageFiles(sys, img)
  // Paquetes: la imagen trae los suyos y nada más; la lista de apt viene vacía.
  sys.installed = new Set()
  if (img.os === 'alpine') {
    v.writeFile('/etc/alpine-release', `${img.osVersion}\n`, ROOT_CRED)
    v.mkdirp('/var/cache/apk', ROOT_CRED)
  }
  else if (img.os === 'debian' || img.os === 'ubuntu') {
    sys.catalog = { ...UBUNTU_PACKAGES, ...DEBIAN_EXTRA }
    // La lista de paquetes solo está si un RUN anterior hizo apt-get update y no la borró.
    sys.aptListsEmpty = !aptListsPresent(sys)
    sys.aptMirror = img.os === 'ubuntu' ? 'http://archive.ubuntu.com/ubuntu noble/main' : 'http://deb.debian.org/debian trixie/main'
  }
  // El kernel es el del equipo: un contenedor no trae kernel propio.
  sys.kernelRelease = b.host.kernelRelease ?? KERNEL_VERSION[b.host.distro === 'rocky' ? 'rocky' : 'ubuntu']
  sys.kernelBuild = b.host.kernelBuild ?? (b.host.distro === 'rocky' ? '#1 SMP PREEMPT_DYNAMIC Fri Jun 20 12:00:00 UTC 2025' : '#60-Ubuntu SMP PREEMPT_DYNAMIC Fri Mar 14 18:29:48 UTC 2025')
  sys.containerInfo = { id: b.id, image: img.refs[0] ?? img.id, versions: img.versions, os: img.os, shell: img.os === 'alpine' || img.os === 'scratch' ? 'sh' : 'bash' }
  v.writeFile('/etc/resolv.conf', 'nameserver 127.0.0.11\noptions ndots:0\n', ROOT_CRED)
  sys.containerDns = b.resolve
  return sys
}

/** Monta los volúmenes y las carpetas del host adentro del contenedor. */
export function applyMounts(sys: System, host: System, mounts: Mount[], root = '/var/lib/docker', rootless?: { uid: number; gid: number }) {
  // Sin root (Podman): el root del contenedor es el usuario en el equipo; los demás, sus subuid.
  const map = rootless ? (c: Cred): Cred => (c.uid === 0 ? { uid: rootless.uid, gid: rootless.gid, groups: [rootless.gid] } : { uid: 524287 + c.uid, gid: 524287 + c.gid, groups: [524287 + c.gid] }) : (c: Cred) => c
  for (const m of mounts) {
    if (m.type === 'tmpfs') {
      sys.vfs.mkdirp(m.target, ROOT_CRED)
      continue
    }
    const src = m.type === 'volume' ? `${root}/volumes/${m.source}/_data` : m.source
    if (!host.vfs.exists(src)) host.vfs.mkdirp(src, ROOT_CRED)
    const isFile = host.vfs.stat(src, ROOT_CRED).type === 'file'
    if (isFile) {
      // Un archivo montado: se ve el del host (y se escribe allá).
      sys.vfs.mkdirp(m.target.slice(0, m.target.lastIndexOf('/')) || '/', ROOT_CRED)
      sys.vfs.addRemote({ target: m.target, vfs: host.vfs, path: src, cred: map, readonly: m.ro })
      continue
    }
    // Un volumen nuevo y vacío se llena con lo que la imagen tenía en esa carpeta (como Docker).
    if (m.type === 'volume' && sys.vfs.exists(m.target)) {
      try {
        if (!host.vfs.readdir(src, ROOT_CRED).length) copyTree(sys.vfs, m.target, host.vfs, src)
      } catch {
        // nada que copiar
      }
    }
    sys.vfs.mkdirp(m.target, ROOT_CRED)
    sys.vfs.addRemote({ target: m.target, vfs: host.vfs, path: src, cred: map, readonly: m.ro })
  }
}

function copyTree(from: VFS, fromPath: string, to: VFS, toPath: string) {
  const st = from.stat(fromPath, ROOT_CRED)
  if (st.type === 'dir') {
    to.mkdirp(toPath, ROOT_CRED, st.mode)
    to.chown(toPath, st.uid, st.gid, ROOT_CRED)
    for (const e of from.readdir(fromPath, ROOT_CRED)) copyTree(from, `${fromPath}/${e}`, to, `${toPath}/${e}`)
  } else if (st.type === 'file') {
    to.writeFile(toPath, from.readFile(fromPath, ROOT_CRED), ROOT_CRED, { mode: st.mode })
    to.chown(toPath, st.uid, st.gid, ROOT_CRED)
  }
}

// ---------------------------------------------------------------------------------------
// Lo que hace cada imagen al arrancar
// ---------------------------------------------------------------------------------------

/** Los archivos propios de cada imagen (antes de montar volúmenes, que los tapan). */
export function prepareImageFs(sys: System, img: LocalImage) {
  prepareBase(sys, img)
  // Lo del Dockerfile va encima de lo que trae la base (un COPY nginx.conf reemplaza al de la imagen).
  applyImageFiles(sys, img)
}

function prepareBase(sys: System, img: LocalImage) {
  const ep = img.config.entrypoint?.[0]
  if (ep && /docker-entrypoint\.sh$/.test(ep) && !sys.vfs.exists(`/usr/local/bin/docker-entrypoint.sh`)) {
    sys.vfs.mkdirp('/usr/local/bin', ROOT_CRED)
    sys.vfs.writeFile('/usr/local/bin/docker-entrypoint.sh', '#!/bin/sh\nset -e\nexec "$@"\n', ROOT_CRED, { mode: 0o755 })
  }
  if (img.kind === 'nginx') setupNginx(sys)
  if (img.kind === 'postgres') {
    sys.vfs.mkdirp('/var/lib/postgresql', ROOT_CRED)
    sys.vfs.mkdirp('/var/run/postgresql', ROOT_CRED)
    sys.vfs.mkdirp('/docker-entrypoint-initdb.d', ROOT_CRED)
    sys.vfs.writeFile('/usr/local/bin/docker-entrypoint.sh', '#!/usr/bin/env bash\nset -Eeo pipefail\n', ROOT_CRED, { mode: 0o755 })
  }
  if (img.kind === 'httpd') {
    sys.vfs.mkdirp('/usr/local/apache2/htdocs', ROOT_CRED)
    sys.vfs.writeFile('/usr/local/apache2/htdocs/index.html', '<html><body><h1>It works!</h1></body></html>\n', ROOT_CRED)
  }
  if (img.kind === 'registry') sys.vfs.mkdirp('/var/lib/registry', ROOT_CRED)
  if (img.kind === 'redis') sys.vfs.mkdirp('/data', ROOT_CRED)
  if (img.config.workdir) sys.vfs.mkdirp(img.config.workdir, ROOT_CRED)
}

function setupNginx(sys: System) {
  const v = sys.vfs
  sys.installPackage('nginx', true)
  sys.services.clear()
  for (const p of ['/etc/nginx/sites-available', '/etc/nginx/sites-enabled', '/etc/nginx/modules-enabled', '/var/www']) {
    try {
      v.removeTree(p, ROOT_CRED)
    } catch {
      // no estaba
    }
  }
  v.mkdirp('/etc/nginx/conf.d', ROOT_CRED)
  v.mkdirp('/usr/share/nginx/html', ROOT_CRED)
  v.mkdirp('/var/cache/nginx', ROOT_CRED)
  v.mkdirp('/docker-entrypoint.d', ROOT_CRED)
  v.writeFile('/etc/nginx/nginx.conf', NGINX_CONF, ROOT_CRED)
  if (!v.exists('/etc/nginx/conf.d/default.conf')) v.writeFile('/etc/nginx/conf.d/default.conf', NGINX_DEFAULT, ROOT_CRED)
  if (!v.exists('/usr/share/nginx/html/index.html')) v.writeFile('/usr/share/nginx/html/index.html', NGINX_INDEX, ROOT_CRED)
  if (!v.exists('/usr/share/nginx/html/50x.html')) v.writeFile('/usr/share/nginx/html/50x.html', '<!DOCTYPE html>\n<html>\n<head>\n<title>Error</title>\n</head>\n<body>\n<h1>An error occurred.</h1>\n</body>\n</html>\n', ROOT_CRED)
  v.writeFile('/var/log/nginx/access.log', '', ROOT_CRED)
  v.writeFile('/var/log/nginx/error.log', '', ROOT_CRED)
  v.writeFile('/docker-entrypoint.sh', '#!/bin/sh\n# vim:sw=4:ts=4:et\n\nset -e\n', ROOT_CRED, { mode: 0o755 })
}

/** Lo que pasa al arrancar un contenedor de nginx: revisa la configuración y queda escuchando. */
async function bootNginx(sys: System, run: (cmd: string) => Promise<{ code: number; out: string }>): Promise<BootResult> {
  const t = nowLog()
  const logs: BootResult['logs'] = [
    '/docker-entrypoint.sh: /docker-entrypoint.d/ is not empty, will attempt to perform configuration',
    '/docker-entrypoint.sh: Looking for shell scripts in /docker-entrypoint.d/',
    '/docker-entrypoint.sh: Launching /docker-entrypoint.d/10-listen-on-ipv6-by-default.sh',
    '10-listen-on-ipv6-by-default.sh: info: Getting the checksum of /etc/nginx/conf.d/default.conf',
    '10-listen-on-ipv6-by-default.sh: info: Enabled listen on IPv6 in /etc/nginx/conf.d/default.conf',
    '/docker-entrypoint.sh: Sourcing /docker-entrypoint.d/15-local-resolvers.envsh',
    '/docker-entrypoint.sh: Launching /docker-entrypoint.d/20-envsubst-on-templates.sh',
    '/docker-entrypoint.sh: Launching /docker-entrypoint.d/30-tune-worker-processes.sh',
    '/docker-entrypoint.sh: Configuration complete; ready for start up',
  ].map((line) => ({ err: false, line }))
  const test = await run('nginx -t')
  if (test.code !== 0) {
    for (const l of test.out.split('\n').filter((x) => x && !/test (is successful|failed)$/.test(x))) logs.push({ err: true, line: l.replace(/^nginx: /, `${t} [emerg] 1#1: `).replace(/^\d{4}\/\d\d\/\d\d [\d:]+ \[emerg\] 1#1: \[emerg\] /, `${t} [emerg] 1#1: `) })
    return { exitCode: 1, logs }
  }
  const ver = sys.containerInfo?.versions.nginx ?? '1.30.1'
  logs.push(...[`${t} [notice] 1#1: using the "epoll" event method`, `${t} [notice] 1#1: nginx/${ver}`, `${t} [notice] 1#1: built by gcc 14.2.0 (Debian 14.2.0-19) `, `${t} [notice] 1#1: OS: Linux ${sys.kernelRelease}`, `${t} [notice] 1#1: getrlimit(RLIMIT_NOFILE): 1073741816:1073741816`, `${t} [notice] 1#1: start worker processes`, `${t} [notice] 1#1: start worker process 29`, `${t} [notice] 1#1: start worker process 30`].map((line) => ({ err: true, line })))
  sys.services.set('nginx', svc('nginx', [80]))
  return { logs, proc: { cmd: 'nginx: master process nginx -g daemon off;', user: 'root', comm: 'nginx', children: [{ cmd: 'nginx: worker process', user: 'nginx', comm: 'nginx' }, { cmd: 'nginx: worker process', user: 'nginx', comm: 'nginx' }] } }
}

const PG_HBA = `# TYPE  DATABASE        USER            ADDRESS                 METHOD
local   all             all                                     trust
host    all             all             127.0.0.1/32            trust
host    all             all             ::1/128                 trust
local   replication     all                                     trust
host    replication     all             127.0.0.1/32            trust
host    replication     all             ::1/128                 trust

host all all all scram-sha-256
`

async function bootPostgres(sys: System, b: BootInput): Promise<BootResult> {
  const env = b.env
  const major = b.image.versions.postgres?.split('.')[0] ?? '18'
  const pgdata = env.PGDATA ?? b.image.config.env.PGDATA ?? '/var/lib/postgresql/data'
  const logs: BootResult['logs'] = []
  const t = isoLog().replace('T', ' ').replace(/\.\d+Z$/, '.000 UTC')
  // Desde la 18, la imagen guarda los datos en /var/lib/postgresql/18/docker y se niega a
  // arrancar si montaste un volumen en el lugar viejo (/var/lib/postgresql/data).
  if (Number(major) >= 18 && b.mounts.some((m) => m.target === '/var/lib/postgresql/data') && pgdata !== '/var/lib/postgresql/data') {
    for (const l of [
      'Error: in 18+, these Docker images are configured to store database data in a',
      '       format which is compatible with "pg_ctlcluster" (specifically, using',
      '       major-version-specific directory names).  This better reflects how',
      '       PostgreSQL itself works, and how upgrades are to be performed.',
      '',
      '       See also https://github.com/docker-library/postgres/pull/1259',
      '',
      '       Counter to that, there appears to be PostgreSQL data in:',
      '         /var/lib/postgresql/data (unused mount/volume)',
      '',
      '       This is usually the result of upgrading the Docker image without',
      '       upgrading the underlying database using "pg_upgrade" (which requires both',
      '       versions).',
      '',
      '       The suggested container configuration for 18+ is to place a single mount',
      '       at /var/lib/postgresql which will then place PostgreSQL data in a',
      '       subdirectory, allowing usage of "pg_upgrade --link" without mount point',
      '       boundary issues.',
    ])
      logs.push({ err: true, line: l })
    return { exitCode: 1, logs }
  }
  sys.containerInfo!.pgdata = pgdata
  const v = sys.vfs
  v.mkdirp(pgdata, ROOT_CRED)
  const pgUid = 999
  let server = b.volumeDb
  const hasData = v.exists(`${pgdata}/PG_VERSION`)
  if (!hasData || !server) {
    if (hasData && !server) {
      // Datos de otra versión o de afuera del simulador: se respetan como cluster existente.
    }
    const user = env.POSTGRES_USER ?? 'postgres'
    const db = env.POSTGRES_DB ?? user
    if (!env.POSTGRES_PASSWORD && env.POSTGRES_HOST_AUTH_METHOD !== 'trust') {
      for (const l of [
        'Error: Database is uninitialized and superuser password is not specified.',
        '       You must specify POSTGRES_PASSWORD to a non-empty value for the',
        '       superuser. For example, "-e POSTGRES_PASSWORD=password" on "docker run".',
        '',
        '       You may also use "POSTGRES_HOST_AUTH_METHOD=trust" to allow all',
        '       connections without a password. This is *not* recommended.',
        '',
        '       See PostgreSQL documentation about "trust":',
        '       https://www.postgresql.org/docs/current/auth-trust.html',
      ])
        logs.push({ err: true, line: l })
      return { exitCode: 1, logs }
    }
    server = dbServer(sys, 'postgres')
    // La primera vez, initdb y el arranque llevan unos segundos: hasta entonces no acepta conexiones.
    sys.startingUntil = System.nowOf(sys) + 3500
    server.initialized = true
    const su = server.users.find((u) => u.name === 'postgres')!
    if (user !== 'postgres') {
      su.name = user
    }
    su.password = env.POSTGRES_PASSWORD
    server.dbs.clear()
    newDb(server, 'postgres', user)
    if (db !== 'postgres') newDb(server, db, user)
    newDb(server, 'template1', user)
    v.writeFile(`${pgdata}/PG_VERSION`, `${major}\n`, ROOT_CRED)
    v.writeFile(`${pgdata}/postgresql.conf`, `# PostgreSQL configuration file\nlisten_addresses = '*'\nport = 5432\nmax_connections = 100\nshared_buffers = 128MB\ndynamic_shared_memory_type = posix\nmax_wal_size = 1GB\nmin_wal_size = 80MB\nlog_timezone = 'Etc/UTC'\ndatestyle = 'iso, mdy'\ntimezone = 'Etc/UTC'\nlc_messages = 'en_US.utf8'\ndefault_text_search_config = 'pg_catalog.english'\n`, ROOT_CRED)
    v.writeFile(`${pgdata}/pg_hba.conf`, PG_HBA, ROOT_CRED)
    for (const d of ['base', 'global', 'pg_wal', 'pg_xact', 'pg_stat', 'pg_tblspc']) v.mkdirp(`${pgdata}/${d}`, ROOT_CRED)
    b.saveDb?.(server)
    logs.push(...[
      'The files belonging to this database system will be owned by user "postgres".',
      'This user must also own the server process.',
      '',
      'The database cluster will be initialized with locale "en_US.utf8".',
      'The default database encoding has accordingly been set to "UTF8".',
      'The default text search configuration will be set to "english".',
      '',
      'Data page checksums are enabled.',
      '',
      `fixing permissions on existing directory ${pgdata} ... ok`,
      'creating subdirectories ... ok',
      'selecting dynamic shared memory implementation ... posix',
      'selecting default "max_connections" ... 100',
      'selecting default "shared_buffers" ... 128MB',
      'selecting default time zone ... Etc/UTC',
      'creating configuration files ... ok',
      'running bootstrap script ... ok',
      'performing post-bootstrap initialization ... ok',
      'syncing data to disk ... ok',
      '',
      '',
      'Success. You can now start the database server using:',
      '',
      `    pg_ctl -D ${pgdata} -l logfile start`,
      '',
      'waiting for server to start.... done',
      'server started',
      ...(db !== 'postgres' ? ['CREATE DATABASE', ''] : ['']),
      '',
      '/usr/local/bin/docker-entrypoint.sh: ignoring /docker-entrypoint-initdb.d/*',
      '',
      'waiting for server to shut down.... done',
      'server stopped',
      '',
      'PostgreSQL init process complete; ready for start up.',
      '',
    ].map((line) => ({ err: false, line })))
  } else {
    attachServer(sys, 'postgres', server)
    logs.push({ err: false, line: '' }, { err: false, line: 'PostgreSQL Database directory appears to contain a database; Skipping initialization' }, { err: false, line: '' })
  }
  for (const p of [pgdata]) {
    try {
      v.chown(p, pgUid, pgUid, ROOT_CRED)
    } catch {
      // en un montaje
    }
  }
  logs.push(...[`${t} [1] LOG:  starting PostgreSQL ${b.image.versions.postgres ?? major} (Debian ${b.image.versions.postgres}-1.pgdg130+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit`, `${t} [1] LOG:  listening on IPv4 address "0.0.0.0", port 5432`, `${t} [1] LOG:  listening on IPv6 address "::", port 5432`, `${t} [1] LOG:  listening on Unix socket "/var/run/postgresql/.s.PGSQL.5432"`, `${t} [1] LOG:  database system is ready to accept connections`].map((line) => ({ err: true, line })))
  sys.services.set('postgresql', svc('postgresql', [5432]))
  return { logs, proc: { cmd: 'postgres', user: 'postgres', comm: 'postgres', children: ['checkpointer', 'background writer', 'walwriter', 'autovacuum launcher', 'logical replication launcher'].map((n) => ({ cmd: `postgres: ${n} `, user: 'postgres', comm: 'postgres' })) } }
}

/** Una URL de base: postgresql://usuario:clave@host:5432/base. */
function parseDbUrl(url: string): { user: string; pass: string; host: string; port: number; db: string } | undefined {
  const m = /^(?:postgres(?:ql)?|mysql|mariadb):\/\/([^:@/]+)(?::([^@/]*))?@([^:/]+)(?::(\d+))?\/(\w+)/.exec(url)
  if (!m) return undefined
  return { user: decodeURIComponent(m[1]), pass: decodeURIComponent(m[2] ?? ''), host: m[3], port: Number(m[4] ?? (url.startsWith('postgres') ? 5432 : 3306)), db: m[5] }
}

async function bootApp(sys: System, b: BootInput, app: AppSpec): Promise<BootResult> {
  const env = b.env
  const logs: BootResult['logs'] = []
  const stamp = () => `[${new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' +0000')}] [1]`
  // CMD en forma de texto: /bin/sh -c "gunicorn app:app" (el shell queda como PID 1).
  const shellForm = /(^|\/)sh$/.test(b.cmd[0] ?? '') && b.cmd[1] === '-c'
  const argv = shellForm ? (b.cmd[2] ?? '').split(/\s+/).filter(Boolean) : b.cmd
  const wd = b.workdir ?? b.image.config.workdir ?? '/'
  const gunicorn = argv.findIndex((a) => /(^|\/)gunicorn$/.test(a))
  const uvicorn = argv.findIndex((a) => /(^|\/)uvicorn$/.test(a))
  const pyFile = /(^|\/)python3?$/.test(argv[0] ?? '') ? argv.slice(1).find((a) => a.endsWith('.py')) : undefined
  const mods = installedPyModules(sys)
  const missingPkg = (app.paquetes ?? []).map((p) => (PYPI[p]?.module ?? p.replace(/-/g, '_')).toLowerCase()).find((m) => !mods.has(m) && !mods.has(m.replace(/_/g, '-')))
  const tb = (err: string) => ['Traceback (most recent call last):', `  File "${wd}/app.py", line 1, in <module>`, err]
  // gunicorn: la dirección de --bind (sin --bind escucha solo en 127.0.0.1:8000, adentro del contenedor).
  let bind = '127.0.0.1:8000'
  if (gunicorn >= 0) {
    const i = argv.findIndex((a) => a === '--bind' || a === '-b')
    const eq = argv.find((a) => a.startsWith('--bind='))
    bind = i >= 0 ? argv[i + 1] : eq ? eq.slice(7) : (/(?:--bind|-b)[ =](\S+)/.exec(env.GUNICORN_CMD_ARGS ?? '')?.[1] ?? bind)
    const chdir = argv[argv.indexOf('--chdir') + 1]
    const mod = argv.slice(gunicorn + 1).reverse().find((a) => /^[A-Za-z_][\w.]*:[A-Za-z_][\w()]*$/.test(a))
    const modFile = mod ? `${normalizePath(argv.includes('--chdir') ? chdir : wd)}/${mod.split(':')[0].replace(/\./g, '/')}.py` : undefined
    const boot = [`${stamp()} [INFO] Starting gunicorn 23.0.0`, `${stamp()} [INFO] Listening at: http://${bind} (1)`, `${stamp()} [INFO] Using worker: sync`, `${stamp().replace('[1]', '[7]')} [INFO] Booting worker with pid: 7`]
    const fail = (err: string) => {
      logs.push(...[...boot, `${stamp().replace('[1]', '[7]')} [ERROR] Exception in worker process`, ...tb(err), `${stamp().replace('[1]', '[7]')} [INFO] Worker exiting (pid: 7)`, `${stamp()} [ERROR] Worker (pid:7) exited with code 3`, `${stamp()} [ERROR] Shutting down: Master`, `${stamp()} [ERROR] Reason: Worker failed to boot.`].map((line) => ({ err: true, line })))
      return { exitCode: 3, logs }
    }
    if (!mod) {
      logs.push({ err: true, line: 'usage: gunicorn [OPTIONS] [APP_MODULE]\ngunicorn: error: No application module specified.' })
      return { exitCode: 2, logs }
    }
    if (!modFile || !sys.vfs.exists(modFile)) return fail(`ModuleNotFoundError: No module named '${mod.split(':')[0]}'`)
    if (missingPkg) return fail(`ModuleNotFoundError: No module named '${missingPkg}'`)
  } else if (uvicorn >= 0) {
    const h = argv[argv.indexOf('--host') + 1]
    const p = argv[argv.indexOf('--port') + 1]
    bind = `${argv.includes('--host') ? h : '127.0.0.1'}:${argv.includes('--port') ? p : '8000'}`
    if (missingPkg) {
      logs.push(...tb(`ModuleNotFoundError: No module named '${missingPkg}'`).map((line) => ({ err: true, line })))
      return { exitCode: 1, logs }
    }
  } else if (pyFile) {
    const abs = normalizePath(pyFile, wd)
    if (!sys.vfs.exists(abs)) {
      logs.push({ err: true, line: `python3: can't open file '${abs}': [Errno 2] No such file or directory` })
      return { exitCode: 2, logs }
    }
    if (missingPkg) {
      logs.push(...tb(`ModuleNotFoundError: No module named '${missingPkg}'`).map((line) => ({ err: true, line })))
      return { exitCode: 1, logs }
    }
    bind = `0.0.0.0:${env.PORT ?? app.puerto}`
  } else bind = `0.0.0.0:${env.PORT ?? app.puerto}`
  for (const r of app.requiere ?? []) {
    if (!env[r]) {
      logs.push({ err: true, line: `Error de configuración: falta la variable ${r}` })
      return { exitCode: 2, logs }
    }
  }
  if (app.memoria_mb && b.memoryMb && b.memoryMb < app.memoria_mb) {
    // Arranca, y al cargar la aplicación pasa el límite: el kernel lo mata sin que llegue a decir nada.
    const g = b.cmd.some((a) => /gunicorn$/.test(a))
    if (g) logs.push(...[`${stamp()} [INFO] Starting gunicorn 23.0.0`, `${stamp()} [INFO] Listening at: http://0.0.0.0:${app.puerto} (1)`, `${stamp()} [INFO] Using worker: sync`, `${stamp().replace('[1]', '[7]')} [INFO] Booting worker with pid: 7`].map((line) => ({ err: true, line })))
    else logs.push({ err: true, line: ` * Serving Flask app 'app'` })
    return { exitCode: 137, oom: true, logs }
  }
  if (app.base_de_datos) {
    const url = env[app.base_de_datos]
    const u = url ? parseDbUrl(url) : undefined
    const fail = (why: string) => {
      logs.push({ err: false, line: `${stamp()} [INFO] Iniciando la aplicación...` })
      logs.push({ err: true, line: `${stamp()} [ERROR] ${app.error_base ?? 'No se pudo conectar a la base de datos'}: ${why}` })
      return { exitCode: 3, logs }
    }
    if (!u) return fail(`la variable ${app.base_de_datos} no tiene una URL válida`)
    const ip = b.resolve(u.host)
    if (!ip) return fail(`could not translate host name "${u.host}" to address: Name or service not known`)
    const r = reach(sys, ip, u.port)
    if ('error' in r) return fail(`connection to server at "${u.host}" (${ip}), port ${u.port} failed: ${r.error === 'timeout' ? 'Connection timed out' : 'No route to host'}`)
    const svc = r.target.services.get(u.port === 3306 ? 'mariadb' : 'postgresql')
    if (svc?.active && r.target.isStarting()) return fail(`connection to server at "${u.host}" (${ip}), port ${u.port} failed: FATAL:  the database system is starting up`)
    if (!svc?.active) return fail(`connection to server at "${u.host}" (${ip}), port ${u.port} failed: Connection refused\n\tIs the server running on that host and accepting TCP/IP connections?`)
    const s = dbServer(r.target, u.port === 3306 ? 'mariadb' : 'postgres')
    const role = s.users.find((x) => x.name === u.user)
    if (!role || (role.password ?? '') !== u.pass) return fail(`connection to server at "${u.host}" (${ip}), port ${u.port} failed: FATAL:  password authentication failed for user "${u.user}"`)
    if (!s.dbs.has(u.db)) return fail(`connection to server at "${u.host}" (${ip}), port ${u.port} failed: FATAL:  database "${u.db}" does not exist`)
  }
  const port = Number(bind.split(':').pop())
  const host = bind.includes(':') ? bind.slice(0, bind.lastIndexOf(':')) : '0.0.0.0'
  const line = shellForm ? b.cmd.join(' ') : argv.join(' ')
  if (gunicorn >= 0) logs.push(...[`${stamp()} [INFO] Starting gunicorn 23.0.0`, `${stamp()} [INFO] Listening at: http://${bind} (1)`, `${stamp()} [INFO] Using worker: sync`, `${stamp().replace('[1]', '[7]')} [INFO] Booting worker with pid: 7`, ...(app.arranque ?? []).map((l) => `${stamp()} [INFO] ${l}`)].map((l) => ({ err: true, line: l })))
  else if (uvicorn >= 0) logs.push(...['INFO:     Started server process [1]', 'INFO:     Waiting for application startup.', 'INFO:     Application startup complete.', `INFO:     Uvicorn running on http://${bind} (Press CTRL+C to quit)`].map((l) => ({ err: true, line: l })))
  else logs.push(...[` * Serving Flask app 'app'`, ' * Debug mode: off', 'WARNING: This is a development server. Do not use it in a production deployment. Use a production WSGI server instead.', ` * Running on all addresses (0.0.0.0)`, ` * Running on http://127.0.0.1:${port}`, ` * Running on http://${b.ip}:${port}`, 'Press CTRL+C to quit', ...(app.arranque ?? [])].map((l) => ({ err: true, line: l })))
  web(sys).apps['app'] = { escucha: `${host}:${port}`, cuerpo: app.cuerpo ?? '{"estado":"ok"}\n', eco_encabezados: false, websocket: false, demora_s: 0, codigo: 200, tipo_contenido: app.tipo_contenido ?? 'application/json' }
  sys.services.set('app', svc('app', [port]))
  const comm = gunicorn >= 0 ? 'gunicorn' : uvicorn >= 0 ? 'uvicorn' : 'python3'
  const user = b.user ?? 'root'
  if (shellForm) return { logs, proc: { cmd: `/bin/sh -c ${b.cmd[2]}`, user, comm: 'sh', children: [{ cmd: `/usr/local/bin/python3 /usr/local/bin/${argv.join(' ')}`, user, comm }] } }
  return { logs, proc: { cmd: line.startsWith('/') ? line : `/usr/local/bin/python3 /usr/local/bin/${line}`, user, comm, children: gunicorn >= 0 ? [{ cmd: `/usr/local/bin/python3 /usr/local/bin/${line}`, user, comm }] : [] } }
}

/** Arranca el proceso principal del contenedor. */
export async function bootContainer(sys: System, b: BootInput, run: (cmd: string) => Promise<{ code: number; out: string }>): Promise<BootResult> {
  const img = b.image
  const cmdline = b.cmd.join(' ')
  const isDefault = (img.config.cmd ?? []).join(' ') === cmdline
  // Un comando propio en una imagen de servicio (docker run nginx cat /etc/os-release): lo corre y termina.
  if (img.kind !== 'shell' && img.kind !== 'hello' && !isDefault && b.cmd.length) return runCommand(b.cmd, run)
  switch (img.kind) {
    case 'hello':
      return { exitCode: 0, logs: HELLO.split('\n').map((line) => ({ err: false, line })) }
    case 'nginx':
      return bootNginx(sys, run)
    case 'postgres':
      return bootPostgres(sys, b)
    case 'app':
      if (img.app) return bootApp(sys, b, img.app)
      return { exitCode: 0, logs: [] }
    case 'httpd':
      web(sys).apps['httpd'] = { escucha: '0.0.0.0:80', cuerpo: '<html><body><h1>It works!</h1></body></html>\n', eco_encabezados: false, websocket: false, demora_s: 0, codigo: 200, tipo_contenido: 'text/html' }
      sys.services.set('httpd', svc('httpd', [80]))
      return { logs: [`AH00558: httpd: Could not reliably determine the server's fully qualified domain name, using ${b.ip}. Set the 'ServerName' directive globally to suppress this message`, `[${new Date().toUTCString()}] [mpm_event:notice] [pid 1:tid 1] AH00489: Apache/2.4.66 (Unix) configured -- resuming normal operations`].map((line) => ({ err: true, line })), proc: { cmd: 'httpd -DFOREGROUND', user: 'root', comm: 'httpd' } }
    case 'redis':
      sys.services.set('redis', svc('redis', [6379]))
      return { logs: ['1:C 01 Dec 2026 14:00:00.000 * oO0OoO0OoO0Oo Redis is starting oO0OoO0OoO0Oo', `1:C 01 Dec 2026 14:00:00.000 * Redis version=${img.versions.redis}, bits=64, commit=00000000, modified=0, pid=1, just started`, '1:M 01 Dec 2026 14:00:00.001 * Running mode=standalone, port=6379.', '1:M 01 Dec 2026 14:00:00.002 * Server initialized', '1:M 01 Dec 2026 14:00:00.002 * Ready to accept connections tcp'].map((line) => ({ err: false, line })), proc: { cmd: 'redis-server *:6379', user: 'redis', comm: 'redis-server' } }
    case 'registry':
      sys.services.set('registry', svc('registry', [5000]))
      return { logs: [`time="${new Date().toISOString()}" level=info msg="Starting upload purge in 20m0s" go.version=go1.25.3 version=3.0.0`, `time="${new Date().toISOString()}" level=info msg="listening on [::]:5000" go.version=go1.25.3 version=3.0.0`].map((line) => ({ err: true, line })), proc: { cmd: 'registry serve /etc/distribution/config.yml', user: 'root', comm: 'registry' } }
    case 'mariadb':
      return { exitCode: 1, logs: [{ err: true, line: '[simulador] MariaDB en contenedor todavía no está en el laboratorio: usá postgres.' }] }
    default:
      return runCommand(b.cmd, run)
  }
}

/** Comandos que no terminan solos (el contenedor queda corriendo). */
const FOREVER = /^(sleep (infinity|inf|\d{4,})|tail -f \/dev\/null|while true|top|cat$|sh -c ["']?while|.*\bsleep infinity\b)/

async function runCommand(cmd: string[], run: (cmd: string) => Promise<{ code: number; out: string }>): Promise<BootResult> {
  const line = cmd.map((a) => (/[\s"'$;&|<>]/.test(a) && !/^-c$/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a)).join(' ')
  if (!cmd.length) return { exitCode: 0, logs: [] }
  const bare = cmd.length === 1 && /^(\/bin\/)?(ba)?sh$|^(\/usr\/local\/bin\/)?(python3?|node|bash)$/.test(cmd[0])
  if (bare) return { exitCode: 0, logs: [] }
  const joined = cmd.join(' ')
  if (FOREVER.test(joined) || FOREVER.test(cmd.slice(2).join(' '))) return { logs: [], proc: { cmd: joined, user: 'root', comm: cmd[0].split('/').pop() ?? 'sh' } }
  const r = await run(cmd[0] === 'sh' || cmd[0] === '/bin/sh' || cmd[0] === 'bash' || cmd[0] === '/bin/bash' ? (cmd[1] === '-c' ? cmd.slice(2).join(' ') : line) : line)
  return { exitCode: r.code, logs: r.out.split('\n').filter((x, i, arr) => x || i < arr.length - 1).map((l) => ({ err: false, line: l })) }
}
