/**
 * El registro de imágenes del laboratorio (sin conexión): las imágenes oficiales más usadas, con
 * sus etiquetas, tamaños, configuración (CMD, ENTRYPOINT, puertos, usuario, volúmenes) y el
 * comportamiento que tiene cada una al arrancar en el simulador. Las referencias se interpretan
 * como Docker: "nginx" es docker.io/library/nginx:latest.
 */

export type ImageOs = 'debian' | 'alpine' | 'ubuntu' | 'distroless' | 'scratch'

/** Qué hace un contenedor de esta imagen cuando arranca. */
export type ImageKind = 'nginx' | 'httpd' | 'postgres' | 'mariadb' | 'redis' | 'shell' | 'hello' | 'registry' | 'runtime' | 'app'

export interface Vuln {
  id: string
  pkg: string
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL'
  installed: string
  fixed?: string
  status: 'fixed' | 'affected' | 'will_not_fix'
  title: string
}

export interface ImageConfig {
  cmd?: string[]
  entrypoint?: string[]
  env: Record<string, string>
  exposed: string[]
  user?: string
  workdir?: string
  volumes: string[]
  labels: Record<string, string>
  healthcheck?: { test: string[]; interval?: string; timeout?: string; retries?: number; startPeriod?: string }
  stopSignal?: string
}

export interface ImageSpec {
  /** docker.io/library/nginx */
  repo: string
  tags: string[]
  os: ImageOs
  osVersion: string
  /** Tamaño descomprimido en MB (lo que muestra docker images). */
  sizeMb: number
  layers: number
  created: string
  kind: ImageKind
  config: ImageConfig
  /** Versiones de los programas que trae (nginx, postgres...). */
  versions: Record<string, string>
  /** Programas que hay adentro (para exec). */
  commands: string[]
  vulns: Vuln[]
}

const DEBIAN_BASE = ['sh', 'bash', 'which', 'useradd', 'groupadd', 'usermod', 'userdel', 'groupdel', 'passwd', 'chpasswd', 'ls', 'cat', 'echo', 'env', 'printenv', 'id', 'whoami', 'hostname', 'pwd', 'cd', 'mkdir', 'rm', 'cp', 'mv', 'touch', 'chmod', 'chown', 'ln', 'grep', 'sed', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'find', 'df', 'du', 'date', 'sleep', 'test', 'true', 'false', 'exit', 'export', 'uname', 'tee', 'stat', 'readlink', 'basename', 'dirname', 'xargs', 'seq', 'mount', 'nproc', 'getent', 'apt', 'apt-get', 'dpkg', 'gzip', 'tar', 'less', 'more', 'su', 'kill', 'timeout']
const ALPINE_BASE = ['sh', 'ash', 'which', 'getent', 'adduser', 'addgroup', 'deluser', 'delgroup', 'passwd', 'ls', 'cat', 'echo', 'env', 'printenv', 'id', 'whoami', 'hostname', 'pwd', 'cd', 'mkdir', 'rm', 'cp', 'mv', 'touch', 'chmod', 'chown', 'ln', 'grep', 'sed', 'awk', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'find', 'df', 'du', 'date', 'sleep', 'test', 'true', 'false', 'exit', 'export', 'uname', 'tee', 'stat', 'readlink', 'basename', 'dirname', 'xargs', 'seq', 'mount', 'nproc', 'ps', 'top', 'free', 'wget', 'nc', 'ping', 'ip', 'netstat', 'vi', 'apk', 'gzip', 'tar', 'less', 'more', 'su', 'kill', 'nslookup', 'timeout']

/** Los LOW de siempre en las imágenes de Debian (aparecen en casi cualquier análisis). */
const DEBIAN_LOWS: Vuln[] = [
  { id: 'CVE-2011-3374', pkg: 'apt', severity: 'LOW', installed: '3.0.3', status: 'affected', title: 'It was found that apt-key in apt, all versions, do not correctly validate ...' },
  { id: 'CVE-2022-0563', pkg: 'util-linux', severity: 'LOW', installed: '2.41-5', status: 'affected', title: 'util-linux: partial disclosure of arbitrary files in chfn and chsh when compiled ...' },
  { id: 'CVE-2017-18018', pkg: 'coreutils', severity: 'LOW', installed: '9.7-3', status: 'affected', title: 'coreutils: race condition vulnerability in chown and chgrp' },
]

/** Lo que encuentra Trivy en imágenes viejas (Debian 12 sin actualizar). */
const OLD_DEBIAN: Vuln[] = [
  { id: 'CVE-2023-4911', pkg: 'libc6', severity: 'HIGH', installed: '2.36-9+deb12u1', fixed: '2.36-9+deb12u3', status: 'fixed', title: 'glibc: buffer overflow in ld.so leading to privilege escalation (Looney Tunables)' },
  { id: 'CVE-2023-38545', pkg: 'curl', severity: 'HIGH', installed: '7.88.1-10+deb12u1', fixed: '7.88.1-10+deb12u4', status: 'fixed', title: 'curl: heap based buffer overflow in the SOCKS5 proxy handshake' },
  { id: 'CVE-2023-38545', pkg: 'libcurl4', severity: 'HIGH', installed: '7.88.1-10+deb12u1', fixed: '7.88.1-10+deb12u4', status: 'fixed', title: 'curl: heap based buffer overflow in the SOCKS5 proxy handshake' },
  { id: 'CVE-2011-3374', pkg: 'apt', severity: 'LOW', installed: '2.6.1', status: 'affected', title: 'It was found that apt-key in apt, all versions, do not correctly validate ...' },
  { id: 'CVE-2022-0563', pkg: 'util-linux', severity: 'LOW', installed: '2.38.1-5+b1', status: 'affected', title: 'util-linux: partial disclosure of arbitrary files in chfn and chsh when compiled ...' },
  { id: 'CVE-2017-18018', pkg: 'coreutils', severity: 'LOW', installed: '9.1-1', status: 'affected', title: 'coreutils: race condition vulnerability in chown and chgrp' },
]

const NGINX_OLD: Vuln[] = [{ id: 'CVE-2023-44487', pkg: 'nginx', severity: 'HIGH', installed: '1.25.2-1~bookworm', fixed: '1.25.3-1~bookworm', status: 'fixed', title: 'HTTP/2: Multiple HTTP/2 enabled web servers are vulnerable to a DDoS attack (Rapid Reset Attack)' }]

const nginxConfig = (): ImageConfig => ({
  entrypoint: ['/docker-entrypoint.sh'],
  cmd: ['nginx', '-g', 'daemon off;'],
  env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' },
  exposed: ['80/tcp'],
  volumes: [],
  labels: { maintainer: 'NGINX Docker Maintainers <docker-maint@nginx.com>' },
  stopSignal: 'SIGQUIT',
})

const pgConfig = (major: string): ImageConfig => ({
  entrypoint: ['docker-entrypoint.sh'],
  cmd: ['postgres'],
  env: {
    PATH: `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/${major}/bin`,
    PG_MAJOR: major,
    PGDATA: Number(major) >= 18 ? `/var/lib/postgresql/${major}/docker` : '/var/lib/postgresql/data',
  },
  exposed: ['5432/tcp'],
  volumes: [Number(major) >= 18 ? '/var/lib/postgresql' : '/var/lib/postgresql/data'],
  labels: {},
  stopSignal: 'SIGINT',
})

const shellConfig = (cmd: string): ImageConfig => ({ cmd: [cmd], env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' }, exposed: [], volumes: [], labels: {} })

export const IMAGES: ImageSpec[] = [
  { repo: 'docker.io/library/nginx', tags: ['1.31', '1.31.2', 'mainline', 'latest'], os: 'debian', osVersion: '13.2', sizeMb: 197, layers: 7, created: '2026-11-18T22:41:09Z', kind: 'nginx', config: nginxConfig(), versions: { nginx: '1.31.2' }, commands: [...DEBIAN_BASE, 'nginx', 'curl', 'envsubst'], vulns: DEBIAN_LOWS },
  { repo: 'docker.io/library/nginx', tags: ['1.30', '1.30.1', 'stable'], os: 'debian', osVersion: '13.2', sizeMb: 195, layers: 7, created: '2026-11-18T22:40:51Z', kind: 'nginx', config: nginxConfig(), versions: { nginx: '1.30.1' }, commands: [...DEBIAN_BASE, 'nginx', 'curl', 'envsubst'], vulns: DEBIAN_LOWS },
  { repo: 'docker.io/library/nginx', tags: ['1.31-alpine', 'alpine', 'mainline-alpine'], os: 'alpine', osVersion: '3.24.1', sizeMb: 52.8, layers: 8, created: '2026-11-18T22:44:02Z', kind: 'nginx', config: nginxConfig(), versions: { nginx: '1.31.2' }, commands: [...ALPINE_BASE, 'nginx', 'curl', 'envsubst'], vulns: [] },
  { repo: 'docker.io/library/nginx', tags: ['1.30-alpine', 'stable-alpine'], os: 'alpine', osVersion: '3.24.1', sizeMb: 52.5, layers: 8, created: '2026-11-18T22:43:40Z', kind: 'nginx', config: nginxConfig(), versions: { nginx: '1.30.1' }, commands: [...ALPINE_BASE, 'nginx', 'curl', 'envsubst'], vulns: [] },
  { repo: 'docker.io/library/nginx', tags: ['1.25', '1.25.2'], os: 'debian', osVersion: '12.1', sizeMb: 187, layers: 7, created: '2023-08-16T09:50:55Z', kind: 'nginx', config: nginxConfig(), versions: { nginx: '1.25.2' }, commands: [...DEBIAN_BASE, 'nginx', 'curl', 'envsubst'], vulns: [...NGINX_OLD, ...OLD_DEBIAN] },
  { repo: 'docker.io/library/httpd', tags: ['2.4', '2.4.66', 'latest'], os: 'debian', osVersion: '13.2', sizeMb: 117, layers: 6, created: '2026-11-12T03:11:20Z', kind: 'httpd', config: { cmd: ['httpd-foreground'], env: { PATH: '/usr/local/apache2/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HTTPD_PREFIX: '/usr/local/apache2' }, exposed: ['80/tcp'], workdir: '/usr/local/apache2', volumes: [], labels: {}, stopSignal: 'SIGWINCH' }, versions: { httpd: '2.4.66' }, commands: [...DEBIAN_BASE, 'httpd'], vulns: DEBIAN_LOWS },
  { repo: 'docker.io/library/postgres', tags: ['18', '18.1', 'latest'], os: 'debian', osVersion: '13.2', sizeMb: 456, layers: 14, created: '2026-11-14T00:12:43Z', kind: 'postgres', config: pgConfig('18'), versions: { postgres: '18.1' }, commands: [...DEBIAN_BASE, 'psql', 'pg_dump', 'pg_restore', 'pg_isready', 'postgres', 'initdb'], vulns: DEBIAN_LOWS },
  { repo: 'docker.io/library/postgres', tags: ['17', '17.7'], os: 'debian', osVersion: '13.2', sizeMb: 438, layers: 14, created: '2026-11-14T00:11:02Z', kind: 'postgres', config: pgConfig('17'), versions: { postgres: '17.7' }, commands: [...DEBIAN_BASE, 'psql', 'pg_dump', 'pg_restore', 'pg_isready', 'postgres', 'initdb'], vulns: DEBIAN_LOWS },
  { repo: 'docker.io/library/postgres', tags: ['16', '16.11'], os: 'debian', osVersion: '13.2', sizeMb: 431, layers: 14, created: '2026-11-14T00:09:55Z', kind: 'postgres', config: pgConfig('16'), versions: { postgres: '16.11' }, commands: [...DEBIAN_BASE, 'psql', 'pg_dump', 'pg_restore', 'pg_isready', 'postgres', 'initdb'], vulns: DEBIAN_LOWS },
  { repo: 'docker.io/library/postgres', tags: ['18-alpine', 'alpine'], os: 'alpine', osVersion: '3.24.1', sizeMb: 278, layers: 12, created: '2026-11-14T00:15:20Z', kind: 'postgres', config: pgConfig('18'), versions: { postgres: '18.1' }, commands: [...ALPINE_BASE, 'psql', 'pg_dump', 'pg_restore', 'pg_isready', 'postgres', 'initdb'], vulns: [] },
  { repo: 'docker.io/library/mariadb', tags: ['11.8', '11.8.5', 'lts', 'latest'], os: 'ubuntu', osVersion: '24.04', sizeMb: 336, layers: 10, created: '2026-11-07T19:02:31Z', kind: 'mariadb', config: { entrypoint: ['docker-entrypoint.sh'], cmd: ['mariadbd'], env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', MARIADB_VERSION: '1:11.8.5+maria~ubu2404' }, exposed: ['3306/tcp'], volumes: ['/var/lib/mysql'], labels: {} }, versions: { mariadb: '11.8.5' }, commands: [...DEBIAN_BASE, 'mariadb', 'mysql', 'mariadb-dump', 'mysqldump', 'mariadb-admin', 'healthcheck.sh'], vulns: [] },
  { repo: 'docker.io/library/redis', tags: ['8.2', '8.2.3', 'latest'], os: 'debian', osVersion: '13.2', sizeMb: 137, layers: 9, created: '2026-11-03T15:22:07Z', kind: 'redis', config: { entrypoint: ['docker-entrypoint.sh'], cmd: ['redis-server'], env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' }, exposed: ['6379/tcp'], workdir: '/data', volumes: ['/data'], labels: {} }, versions: { redis: '8.2.3' }, commands: [...DEBIAN_BASE, 'redis-server', 'redis-cli'], vulns: DEBIAN_LOWS },
  { repo: 'docker.io/library/alpine', tags: ['3.24', '3.24.1', 'latest'], os: 'alpine', osVersion: '3.24.1', sizeMb: 8.4, layers: 1, created: '2026-10-21T08:03:12Z', kind: 'shell', config: shellConfig('/bin/sh'), versions: {}, commands: ALPINE_BASE, vulns: [] },
  { repo: 'docker.io/library/debian', tags: ['13', 'trixie', 'latest', '13-slim', 'trixie-slim'], os: 'debian', osVersion: '13.2', sizeMb: 78.6, layers: 1, created: '2026-11-17T00:00:00Z', kind: 'shell', config: shellConfig('bash'), versions: {}, commands: DEBIAN_BASE, vulns: DEBIAN_LOWS },
  { repo: 'docker.io/library/ubuntu', tags: ['26.04', 'resolute', 'latest'], os: 'ubuntu', osVersion: '26.04', sizeMb: 81.3, layers: 1, created: '2026-11-05T00:00:00Z', kind: 'shell', config: shellConfig('/bin/bash'), versions: {}, commands: DEBIAN_BASE, vulns: [] },
  { repo: 'docker.io/library/ubuntu', tags: ['24.04', 'noble'], os: 'ubuntu', osVersion: '24.04', sizeMb: 78.1, layers: 1, created: '2026-11-05T00:00:00Z', kind: 'shell', config: shellConfig('/bin/bash'), versions: {}, commands: DEBIAN_BASE, vulns: [] },
  { repo: 'docker.io/library/busybox', tags: ['1.37', 'latest'], os: 'scratch', osVersion: '', sizeMb: 4.3, layers: 1, created: '2025-09-26T21:31:42Z', kind: 'shell', config: shellConfig('sh'), versions: {}, commands: ALPINE_BASE.filter((c) => c !== 'apk'), vulns: [] },
  { repo: 'docker.io/library/hello-world', tags: ['latest'], os: 'scratch', osVersion: '', sizeMb: 0.01, layers: 1, created: '2025-08-13T19:21:56Z', kind: 'hello', config: { cmd: ['/hello'], env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' }, exposed: [], volumes: [], labels: {} }, versions: {}, commands: [], vulns: [] },
  { repo: 'docker.io/library/python', tags: ['3.14-slim', '3.14.1-slim', 'slim'], os: 'debian', osVersion: '13.2', sizeMb: 143, layers: 4, created: '2026-11-10T21:04:11Z', kind: 'runtime', config: { cmd: ['python3'], env: { PATH: '/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin', PYTHON_VERSION: '3.14.1', LANG: 'C.UTF-8' }, exposed: [], volumes: [], labels: {} }, versions: { python: '3.14.1' }, commands: [...DEBIAN_BASE, 'python3', 'python', 'pip', 'pip3'], vulns: DEBIAN_LOWS },
  { repo: 'docker.io/library/python', tags: ['3.14', '3.14.1', 'latest'], os: 'debian', osVersion: '13.2', sizeMb: 1180, layers: 7, created: '2026-11-10T21:01:43Z', kind: 'runtime', config: { cmd: ['python3'], env: { PATH: '/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin', PYTHON_VERSION: '3.14.1', LANG: 'C.UTF-8' }, exposed: [], volumes: [], labels: {} }, versions: { python: '3.14.1' }, commands: [...DEBIAN_BASE, 'python3', 'python', 'pip', 'pip3', 'gcc', 'make', 'git', 'curl', 'wget'], vulns: [...DEBIAN_LOWS, { id: 'CVE-2023-45853', pkg: 'zlib1g-dev', severity: 'CRITICAL', installed: '1:1.3.dfsg+really1.3.1-1+b1', status: 'will_not_fix', title: 'zlib: integer overflow and resultant heap-based buffer overflow in zipOpenNewFileInZip4_6' }] },
  { repo: 'docker.io/library/node', tags: ['24-alpine', '24.11-alpine', 'lts-alpine'], os: 'alpine', osVersion: '3.24.1', sizeMb: 163, layers: 5, created: '2026-11-11T17:30:00Z', kind: 'runtime', config: { entrypoint: ['docker-entrypoint.sh'], cmd: ['node'], env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', NODE_VERSION: '24.11.1' }, exposed: [], volumes: [], labels: {} }, versions: { node: '24.11.1' }, commands: [...ALPINE_BASE, 'node', 'npm', 'npx'], vulns: [] },
  { repo: 'docker.io/library/golang', tags: ['1.26', '1.26.3', 'latest'], os: 'debian', osVersion: '13.2', sizeMb: 912, layers: 7, created: '2026-11-07T00:58:41Z', kind: 'runtime', config: { cmd: ['bash'], env: { PATH: '/go/bin:/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', GOLANG_VERSION: '1.26.3', GOPATH: '/go' }, exposed: [], workdir: '/go', volumes: [], labels: {} }, versions: { go: '1.26.3' }, commands: [...DEBIAN_BASE, 'go', 'gcc', 'git', 'curl'], vulns: DEBIAN_LOWS },
  { repo: 'gcr.io/distroless/static-debian13', tags: ['nonroot', 'latest'], os: 'distroless', osVersion: '13', sizeMb: 2.1, layers: 2, created: '2026-11-01T00:00:00Z', kind: 'runtime', config: { env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' }, exposed: [], user: '65532', workdir: '/home/nonroot', volumes: [], labels: {} }, versions: {}, commands: [], vulns: [] },
  { repo: 'docker.io/library/registry', tags: ['3', '3.0.0', 'latest'], os: 'alpine', osVersion: '3.24.1', sizeMb: 57.7, layers: 5, created: '2026-06-02T10:19:07Z', kind: 'registry', config: { entrypoint: ['/entrypoint.sh'], cmd: ['/etc/distribution/config.yml'], env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' }, exposed: ['5000/tcp'], volumes: ['/var/lib/registry'], labels: {} }, versions: { registry: '3.0.0' }, commands: [...ALPINE_BASE, 'registry'], vulns: [] },
]

export interface ImageRef {
  /** docker.io, ghcr.io, localhost:5000... */
  registry: string
  /** library/nginx, ana/tienda */
  path: string
  tag: string
  digest?: string
}

/** Interpreta "nginx", "nginx:1.30", "localhost:5000/tienda:1.0" o "ghcr.io/x/y@sha256:..." como Docker. */
export function parseRef(ref: string): ImageRef | undefined {
  const m = /^(?:([a-z0-9.-]+(?::\d+)?|localhost(?::\d+)?)\/)?([a-z0-9]+(?:[._/-][a-z0-9]+)*)(?::([\w][\w.-]{0,127}))?(?:@(sha256:[a-f0-9]{64}))?$/.exec(ref)
  if (!m) return undefined
  let registry: string | undefined = m[1]
  let path = m[2]
  // "ana/tienda": el primer pedazo no es un registro si no tiene punto, dos puntos ni es localhost.
  if (registry && !/[.:]/.test(registry) && registry !== 'localhost') {
    path = `${registry}/${path}`
    registry = undefined
  }
  const reg = registry ?? 'docker.io'
  if (reg === 'docker.io' && !path.includes('/')) path = `library/${path}`
  return { registry: reg, path, tag: m[3] ?? 'latest', digest: m[4] }
}

/** Como lo muestra docker images: "nginx", "ana/tienda", "localhost:5000/tienda". */
export function displayRepo(r: ImageRef): string {
  if (r.registry === 'docker.io') return r.path.replace(/^library\//, '')
  return `${r.registry}/${r.path}`
}

export function fullRepo(r: ImageRef): string {
  return `${r.registry}/${r.path}`
}

/** La imagen del catálogo para una referencia (o undefined si no existe). */
export function findImage(ref: ImageRef): ImageSpec | undefined {
  const repo = fullRepo(ref)
  return IMAGES.find((i) => i.repo === repo && i.tags.includes(ref.tag))
}

export function repoExists(ref: ImageRef): boolean {
  return IMAGES.some((i) => i.repo === fullRepo(ref))
}

/** Hash estable de 64 hexadecimales (ids y digests). */
export function hex64(seed: string): string {
  let out = ''
  let h = 2166136261
  for (let round = 0; out.length < 64; round++) {
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i) + round
      h = Math.imul(h, 16777619) >>> 0
    }
    out += h.toString(16).padStart(8, '0')
  }
  return out.slice(0, 64)
}

export function digestOf(spec: ImageSpec): string {
  return `sha256:${hex64(`${spec.repo}@${spec.tags[0]}@${spec.created}`)}`
}
