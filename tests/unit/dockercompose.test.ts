import { describe, expect, it } from 'vitest'
import { createBashSession, stripAnsi, verifyBash } from '@/engines/shell'
import { bashCheckSchema, type BashStateInput } from '@/engines/shell/schema'

const NOPASS = { '/etc/sudoers.d/ana': { contenido: 'ana ALL=(ALL) NOPASSWD: ALL\n' } }
const T = '/home/ana/tienda'

const DOCKERFILE = `FROM python:3.14-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
CMD ["gunicorn", "--bind", "0.0.0.0:8000", "app:app"]
`

const COMPOSE = `services:
  db:
    image: postgres:\${TAG:-18}
    environment:
      POSTGRES_PASSWORD: \${DB_PASSWORD:?falta la clave}
      POSTGRES_DB: tienda
    volumes:
      - pgdata:/var/lib/postgresql
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 5s
      retries: 5
  web:
    build: .
    environment:
      DATABASE_URL: postgresql://postgres:\${DB_PASSWORD}@db:5432/tienda
    depends_on:
      db:
        condition: service_healthy
    restart: unless-stopped
  proxy:
    image: nginx:1.31
    ports:
      - "8080:80"
    volumes:
      - ./proxy/default.conf:/etc/nginx/conf.d/default.conf:ro
    depends_on:
      - web
  herramientas:
    image: alpine:3.24
    command: sleep infinity
    profiles: ["debug"]
volumes:
  pgdata:
`

const PROXY = 'server {\n    listen 80;\n    location / {\n        proxy_pass http://web:8000;\n    }\n}\n'

function lab(files: Record<string, string> = {}): BashStateInput {
  const all: Record<string, string> = { 'app.py': 'from flask import Flask\napp = Flask(__name__)\n', 'requirements.txt': 'flask==3.1.2\ngunicorn==23.0.0\n', Dockerfile: DOCKERFILE, 'compose.yaml': COMPOSE, 'proxy/default.conf': PROXY, '.env': 'DB_PASSWORD=secreto\n', ...files }
  return {
    distro: 'rocky',
    hostname: 'srv01',
    usuario: 'ana',
    directorio: T,
    usuarios: [{ nombre: 'ana', sudo: true, clave_ssh: true }],
    red: { interfaces: [{ nombre: 'enp1s0', ip: '192.168.10.20/24', estado: 'UP' }], puerta_enlace: '192.168.10.1' },
    archivos: { ...NOPASS, ...Object.fromEntries(Object.entries(all).map(([k, v]) => [`${T}/${k}`, { contenido: v, dueno: 'ana' }])) },
    docker: { grupo: ['ana'], apps: { [T]: { puerto: 8000, cuerpo: '{"tienda":"ok"}\n', base_de_datos: 'DATABASE_URL' } } },
  } as BashStateInput
}

async function session(state: BashStateInput) {
  const sh = createBashSession(state)
  const run = async (cmd: string) => {
    const r = await sh.run(cmd)
    return { out: stripAnsi(r.chunks.map((c) => c.text).join('')), code: sh.lastExit }
  }
  const check = (c: object) => verifyBash(sh, bashCheckSchema.parse(c)).ok
  return { sh, run, check }
}

describe('docker compose', () => {
  it('levanta la aplicación: baja, construye, espera el healthcheck y publica el proxy', async () => {
    const { run, check } = await session(lab())
    const up = await run('docker compose up -d')
    expect(up.code).toBe(0)
    expect(up.out).toContain('✔ web  Built')
    expect(up.out).toMatch(/✔ Network tienda_default +Created/)
    expect(up.out).toMatch(/✔ Volume tienda_pgdata +Created/)
    expect(up.out).toMatch(/✔ Container tienda-db-1 +Healthy/)
    expect(up.out).toMatch(/✔ Container tienda-proxy-1 +Started/)
    expect(up.out).not.toContain('herramientas')
    expect((await run('curl -s localhost:8080')).out).toBe('{"tienda":"ok"}\n')
    const ps = (await run('docker compose ps')).out
    expect(ps).toMatch(/^NAME +IMAGE +COMMAND +SERVICE +CREATED +STATUS +PORTS/)
    expect(ps).toMatch(/tienda-db-1 +postgres:18 .* db .*\(healthy\)/)
    expect(ps).toMatch(/tienda-web-1 +tienda-web/)
    expect((await run('docker compose logs --tail 1 web')).out).toMatch(/^web-1 +\| .*Booting worker/)
    expect((await run('docker compose exec db psql -U postgres -d tienda -tAc "SELECT 1"')).out).toBe('1\n')
    expect(check({ docker_contenedor: 'tienda-db-1', monta_volumen: 'tienda_pgdata', salud: 'healthy' })).toBe(true)
    expect(check({ docker_red: 'tienda_default', contenedores: ['tienda-db-1', 'tienda-web-1', 'tienda-proxy-1'] })).toBe(true)

    // Sin cambios no recrea nada; con un cambio, solo ese servicio.
    expect((await run('docker compose up -d')).out).toMatch(/tienda-web-1 +Running/)
    await run('sed -i "s/restart: unless-stopped/restart: always/" compose.yaml')
    const again = (await run('docker compose up -d')).out
    expect(again).toMatch(/tienda-web-1 +Recreated/)
    expect(again).toMatch(/tienda-proxy-1 +Running/)

    // Perfiles: el servicio de depuración solo con --profile.
    expect((await run('docker compose --profile debug up -d')).out).toMatch(/tienda-herramientas-1 +Started/)

    // down conserva los volúmenes; down -v los borra.
    await run('docker compose exec db psql -U postgres -d tienda -c "CREATE TABLE t (id int)"')
    await run('docker compose --profile debug down')
    expect(check({ docker_volumen: 'tienda_pgdata' })).toBe(true)
    expect(check({ docker_red: 'tienda_default', existe: false })).toBe(true)
    await run('docker compose up -d')
    expect((await run('docker compose exec db psql -U postgres -d tienda -tAc "SELECT count(*) FROM t"')).out).toBe('0\n')
    await run('docker compose down -v')
    expect(check({ docker_volumen: 'tienda_pgdata', existe: false })).toBe(true)
  })

  it('depends_on sin healthcheck: la app arranca antes que la base y se reinicia', async () => {
    const compose = 'services:\n  db:\n    image: postgres:18\n    environment:\n      POSTGRES_PASSWORD: secreto\n      POSTGRES_DB: tienda\n  web:\n    build: .\n    ports: ["8000:8000"]\n    environment:\n      DATABASE_URL: postgresql://postgres:secreto@db:5432/tienda\n    depends_on: [db]\n    restart: on-failure\n'
    const { run } = await session(lab({ 'compose.yaml': compose }))
    await run('docker compose up -d')
    expect((await run('docker compose logs web')).out).toContain('the database system is starting up')
    expect((await run('docker compose ps -a')).out).toMatch(/tienda-web-1 .*Restarting \(3\)/)
    await run('sleep 5')
    expect((await run('docker compose ps')).out).toMatch(/tienda-web-1 .*Up/)
    expect((await run('curl -s localhost:8000')).out).toBe('{"tienda":"ok"}\n')
  })

  it('variables: .env, valores por defecto, obligatorias y avisos', async () => {
    const { run } = await session(lab({ '.env': '' }))
    expect((await run('docker compose config')).out).toContain('required variable DB_PASSWORD is missing a value: falta la clave')
    await run('echo "DB_PASSWORD=otra" > .env')
    const cfg = (await run('docker compose config')).out
    expect(cfg).toContain('POSTGRES_PASSWORD: otra')
    expect(cfg).toContain('image: postgres:18')
    expect((await run('TAG=17 docker compose config | grep image:')).out).toContain('postgres:17')
    await run('sed -i "1i version: \\"3.8\\"" compose.yaml')
    expect((await run('docker compose config --services')).out).toContain('the attribute `version` is obsolete')
  })

  it('errores del archivo y de la línea de comandos', async () => {
    const { run } = await session(lab({ 'compose.yaml': 'services:\n  web:\n    image: nginx:1.31\n    port:\n      - "80:80"\n' }))
    expect((await run('docker compose up -d')).out).toContain('additional property port is not allowed')
    await run('rm compose.yaml')
    expect((await run('docker compose ps')).out).toContain('no configuration file provided: not found')
    expect((await run('docker compose -f otro.yaml ps')).out).toContain('no such file or directory')
  })

  it('docker compose run y la versión', async () => {
    const { run } = await session(lab())
    expect((await run('docker compose version')).out).toBe('Docker Compose version v2.40.3\n')
    await run('docker compose up -d db')
    const r = await run('docker compose run --rm herramientas cat /etc/alpine-release')
    expect(r.out).toBe('3.24.1\n')
    expect((await run('docker ps -a --format "{{.Names}}"')).out).toBe('tienda-db-1\n')
  })
})
