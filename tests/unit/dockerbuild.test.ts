import { describe, expect, it } from 'vitest'
import { createBashSession, stripAnsi, verifyBash } from '@/engines/shell'
import { bashCheckSchema, type BashStateInput } from '@/engines/shell/schema'
import { expandVars, keyValues, validateDockerfile } from '@/engines/config/dockerfile'
import { ignoreMatcher } from '@/engines/shell/dockerbuild'

const NOPASS = { '/etc/sudoers.d/ana': { contenido: 'ana ALL=(ALL) NOPASSWD: ALL\n' } }
const T = '/home/ana/tienda'

function lab(files: Record<string, string> = {}): BashStateInput {
  return {
    distro: 'rocky',
    hostname: 'srv01',
    usuario: 'ana',
    directorio: T,
    usuarios: [{ nombre: 'ana', sudo: true, clave_ssh: true }],
    red: { interfaces: [{ nombre: 'enp1s0', ip: '192.168.10.20/24', estado: 'UP' }], puerta_enlace: '192.168.10.1' },
    archivos: {
      ...NOPASS,
      [`${T}/app.py`]: { contenido: 'from flask import Flask\napp = Flask(__name__)\n', dueno: 'ana' },
      [`${T}/requirements.txt`]: { contenido: 'flask==3.1.2\ngunicorn==23.0.0\n', dueno: 'ana' },
      [`${T}/.env`]: { contenido: 'DB_PASSWORD=secreto\n', dueno: 'ana' },
      ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`${T}/${k}`, { contenido: v, dueno: 'ana' }])),
    },
    docker: { grupo: ['ana'], apps: { [T]: { puerto: 8000, cuerpo: '{"tienda":"ok"}\n' } } },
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

const SIMPLE = `FROM python:3.14-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
EXPOSE 8000
CMD ["gunicorn", "--bind", "0.0.0.0:8000", "app:app"]
`

const MULTI = `FROM python:3.14-slim AS build
WORKDIR /app
COPY requirements.txt .
RUN python -m venv /opt/venv \\
 && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt

FROM python:3.14-slim
RUN useradd --create-home --uid 10001 app
WORKDIR /app
COPY --from=build /opt/venv /opt/venv
COPY . .
ENV PATH="/opt/venv/bin:$PATH"
USER app
EXPOSE 8000
HEALTHCHECK --interval=10s CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://localhost:8000/')"]
CMD ["gunicorn", "--bind", "0.0.0.0:8000", "app:app"]
`

describe('Dockerfile: validación', () => {
  it('errores y avisos de siempre', () => {
    const d = validateDockerfile(`FROM python
WORKDIR app
RUN apt-get update
RUN apt-get install curl
ENV DB_PASSWORD=secreto
COPY . .
RUN cd /app && pip install -r requirements.txt
EXPOSE 80000
CMD gunicorn app:app
FORM x
`).diagnostics
    const msgs = d.map((x) => `${x.line} ${x.severity} ${x.message}`)
    expect(msgs.some((m) => /^1 warning .*no tiene etiqueta/.test(m))).toBe(true)
    expect(msgs.some((m) => /^2 warning WorkdirRelativePath/.test(m))).toBe(true)
    expect(msgs.some((m) => /^4 error apt-get install sin -y/.test(m))).toBe(true)
    expect(msgs.some((m) => /^5 warning SecretsUsedInArgOrEnv: DB_PASSWORD/.test(m))).toBe(true)
    expect(msgs.some((m) => /^7 warning .*--no-cache-dir/.test(m))).toBe(true)
    expect(msgs.some((m) => /^7 warning Para cambiar de carpeta usá WORKDIR/.test(m))).toBe(true)
    expect(msgs.some((m) => /^8 error El puerto 80000/.test(m))).toBe(true)
    expect(msgs.some((m) => /^9 warning JSONArgsRecommended/.test(m))).toBe(true)
    expect(msgs.some((m) => /^10 error "FORM" no es una instrucción.*¿Quisiste poner FROM\?/.test(m))).toBe(true)
    expect(msgs.some((m) => /corre como root/.test(m))).toBe(true)
  })

  it('un Dockerfile bien armado no tiene errores ni avisos', () => {
    expect(validateDockerfile(MULTI).diagnostics).toEqual([])
  })

  it('variables, pares clave=valor y .dockerignore', () => {
    expect(expandVars('/opt/venv/bin:$PATH', { PATH: '/usr/bin' })).toBe('/opt/venv/bin:/usr/bin')
    expect(expandVars('${VER:-3.14}-slim \\$HOME', {})).toBe('3.14-slim $HOME')
    expect(keyValues('A=1 B="dos tres" C=\'x\'')).toEqual([['A', '1'], ['B', 'dos tres'], ['C', 'x']])
    expect(keyValues('VIEJO con espacios')).toEqual([['VIEJO', 'con espacios']])
    const ign = ignoreMatcher('.git\n*.log\n**/__pycache__\nsecretos/\n!secretos/publico.txt\n')
    expect(ign('.git')).toBe(true)
    expect(ign('error.log')).toBe(true)
    expect(ign('app/__pycache__')).toBe(true)
    expect(ign('secretos/clave.pem')).toBe(true)
    expect(ign('secretos/publico.txt')).toBe(false)
    expect(ign('app.py')).toBe(false)
  })
})

describe('docker build', () => {
  it('construye la imagen, la app responde y la caché se reutiliza desde el primer cambio', async () => {
    const { run, check } = await session(lab({ Dockerfile: SIMPLE }))
    const b = await run('docker build -t tienda:1.0 .')
    expect(b.code).toBe(0)
    expect(b.out).toMatch(/\[\+\] Building [\d.]+s \(\d+\/\d+\) FINISHED/)
    expect(b.out).toContain('=> [4/5] RUN pip install --no-cache-dir -r requirements.txt')
    expect(b.out).toContain('naming to docker.io/library/tienda:1.0')
    expect(check({ docker_imagen: 'tienda:1.0', puerto: '8000', base: 'python:3.14-slim' })).toBe(true)
    await run('docker run -d --name t -p 8000:8000 tienda:1.0')
    expect((await run('curl -s localhost:8000')).out).toBe('{"tienda":"ok"}\n')
    expect((await run('docker logs t 2>&1')).out).toContain('Listening at: http://0.0.0.0:8000')
    // Sin .dockerignore, el .env con la contraseña quedó adentro de la imagen.
    expect((await run('docker exec t cat /app/.env')).out).toBe('DB_PASSWORD=secreto\n')

    await run('echo "# cambio" >> app.py')
    const b2 = (await run('docker build -t tienda:1.1 .')).out
    expect(b2).toContain('CACHED [4/5] RUN pip install')
    expect(b2).toMatch(/=> \[5\/5\] COPY \. \./)
    await run('echo "requests==2.32.5" >> requirements.txt')
    const b3 = (await run('docker build -t tienda:1.2 .')).out
    expect(b3).not.toContain('CACHED [4/5]')
    expect(b3).toContain('CACHED [2/5] WORKDIR /app')
    expect((await run('docker build --no-cache -t tienda:1.2 .')).out).not.toContain('CACHED')
    expect((await run('docker images tienda --format "{{.Tag}}"')).out).toBe('1.2\n1.1\n1.0\n')
  })

  it('varias etapas, usuario sin privilegios, .dockerignore y healthcheck', async () => {
    const { run, check } = await session(lab({ Dockerfile: MULTI, '.dockerignore': '.env\nDockerfile\n' }))
    const b = await run('docker build -t tienda:2.0 .')
    expect(b.code).toBe(0)
    expect(b.out).toContain('[build 4/4] RUN python -m venv /opt/venv')
    expect(b.out).toContain('[stage-1 3/5] WORKDIR /app')
    await run('docker run -d --name t -p 8000:8000 tienda:2.0')
    expect((await run('docker exec t id')).out).toBe('uid=10001(app) gid=10001(app) groups=10001(app)\n')
    expect((await run('docker exec t ls /app')).out).not.toContain('.env')
    expect((await run('docker exec t which gunicorn')).out).toBe('/opt/venv/bin/gunicorn\n')
    // La imagen final no trae lo de la etapa de build.
    expect((await run('docker exec t ls /app')).out).not.toContain('Dockerfile')
    expect((await run('docker ps --format "{{.Status}}"')).out).toContain('(health: starting)')
    await run('sleep 11')
    expect((await run('docker ps --format "{{.Status}}"')).out).toContain('(healthy)')
    expect(check({ docker_contenedor: 't', salud: 'healthy', corre_como: 'app' })).toBe(true)
    expect(check({ docker_imagen: 'tienda:2.0', corre_como: 'app' })).toBe(true)
    expect((await run('docker top t')).out).toMatch(/^app +\d+/m)
  })

  it('--target construye solo hasta esa etapa; --build-arg cambia un ARG', async () => {
    const df = 'ARG VER=3.14\nFROM python:${VER}-slim AS base\nRUN echo base > /base.txt\nFROM base AS final\nARG MENSAJE=hola\nRUN echo $MENSAJE > /m.txt\nCMD ["sleep", "infinity"]\n'
    const { run } = await session(lab({ Dockerfile: df }))
    const t = (await run('docker build --target base -t solo-base .')).out
    expect(t).not.toContain('final')
    await run('docker build --build-arg MENSAJE=chau -t final .')
    expect((await run('docker run --rm final cat /m.txt /base.txt')).out).toBe('chau\nbase\n')
    expect((await run('docker build --build-arg NADIE=1 -t final .')).out).toContain('One or more build-args [NADIE] were not consumed')
  })

  it('errores de build con el formato de BuildKit', async () => {
    const { run } = await session(
      lab({
        'mal.Dockerfile': 'FROM python:3.14-slim\nWORKDIR /app\nCOPY requirments.txt .\n',
        'user.Dockerfile': 'FROM python:3.14-slim\nRUN useradd app\nUSER app\nCOPY requirements.txt .\nRUN pip install -r requirements.txt\n',
        'parse.Dockerfile': 'FROM python:3.14-slim\nCOPPY . .\n',
        'alp.Dockerfile': 'FROM alpine:3.24\nRUN apk add curl\n',
        'tag.Dockerfile': 'FROM python:3.99-slim\n',
      }),
    )
    const m = await run('docker build -f mal.Dockerfile .')
    expect(m.code).toBe(1)
    expect(m.out).toContain('"/requirments.txt": not found')
    const u = (await run('docker build -f user.Dockerfile .')).out
    expect(u).toContain('Permission denied')
    expect(u).toMatch(/ 5 \| >>> RUN pip install -r requirements.txt/)
    expect(u).toContain('ERROR: failed to build: failed to solve: process "/bin/sh -c pip install -r requirements.txt" did not complete successfully: exit code: 1')
    expect((await run('docker build -f parse.Dockerfile .')).out).toContain('dockerfile parse error on line 2: unknown instruction: COPPY')
    expect((await run('docker build -f alp.Dockerfile .')).out).toContain('curl (no such package)')
    expect((await run('docker build -f tag.Dockerfile .')).out).toContain('failed to resolve source metadata for docker.io/library/python:3.99-slim')
    expect((await run('docker build -f noexiste .')).out).toContain('failed to read dockerfile')
  })

  it('borrar la lista de apt en el mismo RUN achica la imagen', async () => {
    const { run } = await session(
      lab({
        'a.Dockerfile': 'FROM debian:13\nRUN apt-get update\nRUN apt-get install -y curl\nRUN rm -rf /var/lib/apt/lists/*\n',
        'b.Dockerfile': 'FROM debian:13\nRUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*\n',
      }),
    )
    await run('docker build -q -t a -f a.Dockerfile .')
    await run('docker build -q -t b -f b.Dockerfile .')
    const sizes = Object.fromEntries((await run('docker images --format "{{.Repository}} {{.Size}}"')).out.trim().split('\n').map((l) => l.split(' ')))
    expect(parseFloat(sizes.a)).toBeGreaterThan(parseFloat(sizes.b) + 40)
    expect((await run('docker history a')).out).toMatch(/apt-get update.*41\.9MB/)
    expect((await run('docker run --rm b which curl')).code).toBe(0)
  })

  it('errores al arrancar: programa que no existe, usuario que no existe, gunicorn sin --bind', async () => {
    const { run } = await session(
      lab({
        'typo.Dockerfile': 'FROM python:3.14-slim\nCMD ["gunicron", "app:app"]\n',
        'user.Dockerfile': 'FROM python:3.14-slim\nUSER nadie\nCMD ["python3"]\n',
        'nobind.Dockerfile': 'FROM python:3.14-slim\nWORKDIR /app\nCOPY . .\nRUN pip install --no-cache-dir -r requirements.txt\nCMD gunicorn app:app\n',
        'nomod.Dockerfile': 'FROM python:3.14-slim\nWORKDIR /app\nRUN pip install --no-cache-dir gunicorn\nCMD ["gunicorn", "-b", "0.0.0.0:8000", "app:app"]\n',
      }),
    )
    await run('docker build -q -t typo -f typo.Dockerfile .')
    const r = await run('docker run -d --name typo typo')
    expect(r.out).toContain('exec: "gunicron": executable file not found in $PATH')
    expect(r.code).toBe(127)
    expect((await run('docker ps -a --format "{{.Names}} {{.Status}}"')).out).toContain('typo Created')
    await run('docker build -q -t u -f user.Dockerfile .')
    expect((await run('docker run --rm u')).out).toContain('unable to find user nadie: no matching entries in passwd file')

    await run('docker build -q -t nb -f nobind.Dockerfile .')
    await run('docker run -d --name nb -p 8000:8000 nb')
    expect((await run('curl -sS localhost:8000')).out).toBe('curl: (56) Recv failure: Connection reset by peer\n')
    expect((await run('docker logs nb 2>&1')).out).toContain('Listening at: http://127.0.0.1:8000')
    // Con CMD en forma de texto, /bin/sh es el PID 1 y no pasa la señal: docker stop lo mata a los 10 s.
    await run('docker stop nb')
    expect((await run('docker inspect -f "{{.State.ExitCode}}" nb')).out).toBe('137\n')

    await run('docker build -q -t nomod -f nomod.Dockerfile .')
    await run('docker run -d --name nomod nomod')
    const logs = (await run('docker logs nomod 2>&1')).out
    expect(logs).toContain("ModuleNotFoundError: No module named 'app'")
    expect(logs).toContain('Reason: Worker failed to boot.')
  })

  it('Alpine: usuario con adduser de BusyBox y apk add --no-cache', async () => {
    const df = 'FROM alpine:3.24\nRUN addgroup -S app && adduser -S -G app app\nRUN apk add --no-cache curl\nUSER app\nCMD ["sleep", "infinity"]\n'
    const { run } = await session(lab({ Dockerfile: df }))
    expect((await run('docker build -q -t alp .')).code).toBe(0)
    await run('docker run -d --name a alp')
    expect((await run('docker exec a id')).out).toMatch(/^uid=\d+\(app\) gid=\d+\(app\)/)
    expect((await run('docker exec a which curl')).code).toBe(0)
    expect((await run('docker exec a sh -c "ls /var/cache/apk | wc -l"')).out.trim()).toBe('0')
  })
})
