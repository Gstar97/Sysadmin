/**
 * Los paquetes que se pueden instalar adentro de un contenedor: con apt-get en las imágenes de
 * Debian y Ubuntu, con apk en las de Alpine. Solo importa qué programas deja cada uno.
 */
import type { PackageInfo } from '../shell/packages'

const p = (version: string, commands: string[] = [], summary = ''): PackageInfo => ({ version, commands, summary })

/** Paquetes de Debian que el catálogo de Ubuntu del laboratorio no tiene. */
export const DEBIAN_EXTRA: Record<string, PackageInfo> = {
  procps: p('2:4.0.4-9', ['ps', 'top', 'free', 'pgrep', 'pkill', 'uptime', 'watch', 'kill'], '/proc file system utilities'),
  'iputils-ping': p('3:20240905-3', ['ping'], 'Tools to test the reachability of network hosts'),
  'ca-certificates': p('20250419', [], 'Common CA certificates'),
  'netcat-openbsd': p('1.229-1', ['nc'], 'TCP/IP swiss army knife'),
  iproute2: p('6.15.0-1', ['ip', 'ss'], 'networking and traffic control tools'),
  tzdata: p('2025b-4', [], 'time zone and daylight-saving time data'),
  openssl: p('3.5.1-1', ['openssl'], 'Secure Sockets Layer toolkit'),
  less: p('668-1', ['less'], 'pager program similar to more'),
  'python3-pip': p('25.1.1+dfsg-1', ['pip', 'pip3'], 'Python package installer'),
  'python3-venv': p('3.13.5-1', [], 'venv module for python3'),
  nodejs: p('20.19.2+dfsg-1', ['node'], 'evented I/O for V8 javascript'),
  npm: p('9.2.0~ds1-3', ['npm'], 'package manager for Node.js'),
  'build-essential': p('12.12', ['gcc', 'make', 'g++'], 'Informational list of build-essential packages'),
  'libpq-dev': p('17.5-1', [], 'header files for libpq5 (PostgreSQL library)'),
}

/** Paquetes de Alpine (apk): nombre → versión y programas. */
export const ALPINE_PKGS: Record<string, { version: string; commands: string[]; deps?: string[] }> = {
  curl: { version: '8.17.0-r0', commands: ['curl'], deps: ['ca-certificates', 'brotli-libs', 'c-ares', 'libcurl', 'libidn2', 'libpsl', 'nghttp2-libs', 'zstd-libs'] },
  wget: { version: '1.25.0-r2', commands: ['wget'], deps: ['libidn2', 'pcre2'] },
  bash: { version: '5.3.3-r1', commands: ['bash'], deps: ['readline'] },
  'ca-certificates': { version: '20251003-r0', commands: [] },
  tzdata: { version: '2025b-r0', commands: [] },
  jq: { version: '1.8.1-r0', commands: ['jq'], deps: ['oniguruma'] },
  git: { version: '2.51.2-r0', commands: ['git'], deps: ['libcurl', 'pcre2', 'zlib'] },
  'bind-tools': { version: '9.20.15-r0', commands: ['dig', 'nslookup', 'host'], deps: ['libuv', 'json-c', 'krb5-libs'] },
  'postgresql18-client': { version: '18.1-r0', commands: ['psql', 'pg_dump', 'pg_restore', 'pg_isready'], deps: ['libpq', 'lz4-libs', 'readline'] },
  'postgresql-client': { version: '18.1-r0', commands: ['psql', 'pg_dump', 'pg_restore', 'pg_isready'], deps: ['libpq', 'lz4-libs', 'readline'] },
  python3: { version: '3.12.12-r0', commands: ['python3', 'python'], deps: ['libffi', 'gdbm', 'mpdecimal', 'sqlite-libs'] },
  'py3-pip': { version: '25.1.1-r0', commands: ['pip', 'pip3'], deps: ['python3'] },
  nodejs: { version: '22.21.1-r0', commands: ['node'], deps: ['icu-libs', 'libuv', 'c-ares'] },
  npm: { version: '11.6.2-r0', commands: ['npm'], deps: ['nodejs'] },
  openssl: { version: '3.5.4-r0', commands: ['openssl'] },
  procps: { version: '4.0.5-r0', commands: ['ps', 'top', 'free', 'pgrep', 'pkill', 'uptime', 'watch'], deps: ['libproc2'] },
  iputils: { version: '20250605-r0', commands: ['ping'] },
  'iproute2': { version: '6.17.0-r0', commands: ['ip', 'ss'], deps: ['libelf', 'libmnl'] },
  'netcat-openbsd': { version: '1.229.1-r0', commands: ['nc'], deps: ['libbsd', 'libmd'] },
  vim: { version: '9.1.1859-r0', commands: ['vim'], deps: ['xxd'] },
  nano: { version: '8.6-r0', commands: ['nano'], deps: ['ncurses-libs'] },
  shadow: { version: '4.18.0-r0', commands: ['useradd', 'groupadd', 'usermod'] },
  'build-base': { version: '0.5-r3', commands: ['gcc', 'make', 'g++'], deps: ['binutils', 'musl-dev', 'libc-dev'] },
  'postgresql-dev': { version: '18.1-r0', commands: [], deps: ['libpq-dev'] },
  'libpq': { version: '18.1-r0', commands: [] },
}

/** Versiones de las bibliotecas que entran como dependencias. */
export const ALPINE_LIBS: Record<string, string> = {
  'brotli-libs': '1.1.0-r2', 'c-ares': '1.34.5-r0', libcurl: '8.17.0-r0', libidn2: '2.3.8-r0', libpsl: '0.21.5-r3', 'nghttp2-libs': '1.67.1-r0', 'zstd-libs': '1.5.7-r0',
  pcre2: '10.46-r0', readline: '8.3.1-r0', oniguruma: '6.9.10-r0', zlib: '1.3.1-r2', libuv: '1.51.0-r0', 'json-c': '0.18-r1', 'krb5-libs': '1.21.3-r0',
  'lz4-libs': '1.10.0-r0', libffi: '3.5.2-r0', gdbm: '1.26-r0', mpdecimal: '4.0.1-r0', 'sqlite-libs': '3.50.4-r1', 'icu-libs': '76.1-r1', libproc2: '4.0.5-r0',
  libelf: '0.193-r0', libmnl: '1.0.5-r2', libbsd: '0.12.2-r0', libmd: '1.1.0-r0', xxd: '9.1.1859-r0', 'ncurses-libs': '6.5_p20251010-r0', binutils: '2.45-r0',
  'musl-dev': '1.2.5-r10', 'libc-dev': '0.7.2-r5', 'libpq-dev': '18.1-r0',
}
