import { describe, expect, it } from 'vitest'
import { createBashSession, stripAnsi, verifyBash } from '@/engines/shell'
import { bashCheckSchema, type BashStateInput } from '@/engines/shell/schema'

const NOPASS = { '/etc/sudoers.d/ana': { contenido: 'ana ALL=(ALL) NOPASSWD: ALL\n' } }

function lab(extra: Partial<BashStateInput> = {}): BashStateInput {
  return {
    distro: 'rocky',
    hostname: 'srv01',
    usuario: 'ana',
    usuarios: [{ nombre: 'ana', sudo: true, clave_ssh: true }],
    red: { interfaces: [{ nombre: 'enp1s0', ip: '192.168.10.20/24', estado: 'UP' }], puerta_enlace: '192.168.10.1' },
    archivos: NOPASS,
    servidores: [{ hostname: 'web01', ip: '192.168.10.11', clave_conocida: 'si', usuarios: [{ nombre: 'ana', clave_ssh: true, sudo: true }], archivos: NOPASS, docker: { grupo: ['ana'] } }],
    ...extra,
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

const TRIVY_REPO = 'printf "[trivy]\\nname=Trivy repository\\nbaseurl=https://aquasecurity.github.io/trivy-repo/rpm/releases/\\$basearch/\\ngpgcheck=1\\nenabled=1\\n" | sudo tee /etc/yum.repos.d/trivy.repo'

describe('Trivy', () => {
  it('se instala desde su repositorio y analiza imágenes con filtros y código de salida', async () => {
    const { run } = await session(lab({ docker: { grupo: ['ana'], imagenes: ['nginx:1.25', 'nginx:1.31'] } } as Partial<BashStateInput>))
    expect((await run('sudo dnf -y install trivy')).out).toContain('No match for argument: trivy')
    await run(TRIVY_REPO)
    expect((await run('sudo dnf -y install trivy')).code).toBe(0)
    const r = await run('trivy image --severity HIGH,CRITICAL nginx:1.25')
    expect(r.out).toContain('Report Summary')
    expect(r.out).toContain('nginx:1.25 (debian 12.1)')
    expect(r.out).toMatch(/CVE-2023-4911 +│ HIGH/)
    expect(r.out).toMatch(/Total: \d+ \(HIGH: \d+, CRITICAL: \d+\)/)
    expect(r.out).not.toContain('LOW')
    expect(r.out).toContain('[vulndb] Downloading vulnerability DB')
    // Para frenar un pipeline: --exit-code con la severidad que importa.
    expect((await run('trivy image -q --exit-code 1 --severity HIGH nginx:1.25 >/dev/null')).code).toBe(1)
    expect((await run('trivy image -q --exit-code 1 --severity CRITICAL --ignore-unfixed nginx:1.31 >/dev/null')).code).toBe(0)
    const j = JSON.parse((await run('trivy image -q -f json nginx:1.31')).out)
    expect(j.ArtifactName).toBe('nginx:1.31')
    expect(j.Results[0].Vulnerabilities.every((v: { Severity: string }) => v.Severity === 'LOW')).toBe(true)
  })

  it('encuentra secretos que quedaron en la imagen', async () => {
    const { run } = await session(lab({ docker: { grupo: ['ana'], imagenes: ['alpine:3.24'] }, archivos: { ...NOPASS, '/home/ana/app/clave.txt': { contenido: 'AWS_KEY=AKIAIOSFODNN7EXAMPLE\n', dueno: 'ana' }, '/home/ana/app/Dockerfile': { contenido: 'FROM alpine:3.24\nCOPY clave.txt /app/\n', dueno: 'ana' } } } as Partial<BashStateInput>))
    await run(TRIVY_REPO)
    await run('sudo dnf -y install trivy')
    await run('docker build -q -t app ~/app')
    const r = (await run('trivy image -q app')).out
    expect(r).toMatch(/app\/clave\.txt +│ text +│ - +│ 1/)
    expect(r).toContain('CRITICAL: AWS Access Key ID (aws-access-key-id)')
    expect(r).not.toContain('AKIAIOSFODNN7EXAMPLE')
  })
})

describe('Registro privado', () => {
  it('push a localhost:5000 y pull desde otro equipo (con insecure-registries)', async () => {
    const { run } = await session(lab({ docker: { grupo: ['ana'], imagenes: ['nginx:1.31'] } } as Partial<BashStateInput>))
    await run('docker run -d --name registro -p 5000:5000 -v regdata:/var/lib/registry registry:3')
    await run('docker tag nginx:1.31 localhost:5000/equipo/web:1.0')
    expect((await run('docker push localhost:5000/equipo/web:1.0')).out).toMatch(/1\.0: digest: sha256:[a-f0-9]{64} size: \d+/)
    expect((await run('curl -s localhost:5000/v2/_catalog')).out).toBe('{"repositories":["equipo/web"]}\n')
    expect((await run('curl -s localhost:5000/v2/equipo/web/tags/list')).out).toBe('{"name":"equipo/web","tags":["1.0"]}\n')
    await run('ssh web01')
    expect((await run('docker pull 192.168.10.20:5000/equipo/web:1.0')).out).toContain('http: server gave HTTP response to HTTPS client')
    // Un JSON roto en daemon.json no deja arrancar Docker.
    await run('echo \'{ "insecure-registries": ["192.168.10.20:5000"] \' | sudo tee /etc/docker/daemon.json')
    expect((await run('sudo systemctl restart docker')).code).toBe(1)
    await run('echo \'{ "insecure-registries": ["192.168.10.20:5000"] }\' | sudo tee /etc/docker/daemon.json')
    expect((await run('sudo systemctl restart docker')).code).toBe(0)
    expect((await run('docker pull 192.168.10.20:5000/equipo/web:1.0')).out).toContain('Status: Downloaded newer image for 192.168.10.20:5000/equipo/web:1.0')
    await run('exit')
    // Los datos del registro viven en su volumen.
    await run('docker rm -f registro')
    await run('docker run -d --name registro -p 5000:5000 -v regdata:/var/lib/registry registry:3')
    expect((await run('curl -s localhost:5000/v2/_catalog')).out).toContain('equipo/web')
  })
})

describe('Podman sin root', () => {
  it('cada usuario con lo suyo, sin puertos privilegiados y con el firewall en el medio', async () => {
    const { run, check } = await session(lab())
    await run('sudo dnf -y install podman')
    expect((await run('podman --version')).out).toBe('podman version 5.6.0\n')
    const low = await run('podman run -d --name web -p 80:80 nginx:1.31')
    expect(low.out).toContain('rootlessport cannot expose privileged port 80')
    const r = await run('podman run -d --name web -p 8080:80 nginx:1.31')
    expect(r.out).toContain('Resolved "nginx" as an alias')
    expect(r.out).toContain('Trying to pull docker.io/library/nginx:1.31...')
    expect((await run('podman ps --format "{{.Image}} {{.Names}}"')).out).toBe('docker.io/library/nginx:1.31 web\n')
    expect((await run('curl -s localhost:8080')).out).toContain('Welcome to nginx!')
    expect(check({ podman_contenedor: 'web', de: 'ana', estado: 'running', puerto: '8080:80' })).toBe(true)
    // Otro usuario (o root) no ve los contenedores de ana.
    expect((await run('sudo podman ps -q')).out).toBe('')
    expect((await run('podman volume create datos && podman volume inspect -f "{{.Mountpoint}}" datos')).out).toContain('/home/ana/.local/share/containers/storage/volumes/datos/_data')
    // A diferencia de Docker, el firewall filtra el puerto.
    expect((await run('ssh web01 curl -sS http://192.168.10.20:8080')).out).toContain('No route to host')
    await run('sudo firewall-cmd --add-port=8080/tcp')
    expect((await run('ssh web01 curl -s http://192.168.10.20:8080')).out).toContain('Welcome to nginx!')
    expect((await run('podman rm -f web')).out).toBe('web\n')
  })

  it('Quadlet: un .container se vuelve servicio de systemctl --user', async () => {
    const unit = '[Unit]\nDescription=Sitio web\n\n[Container]\nImage=docker.io/library/nginx:1.31\nPublishPort=8080:80\nVolume=/home/ana/sitio:/usr/share/nginx/html:ro\n\n[Service]\nRestart=always\n\n[Install]\nWantedBy=default.target\n'
    const { run, check } = await session(lab({ archivos: { ...NOPASS, '/home/ana/.config/containers/systemd/web.container': { contenido: unit, dueno: 'ana' }, '/home/ana/sitio/index.html': { contenido: '<h1>Hola</h1>\n', dueno: 'ana' } } } as Partial<BashStateInput>))
    await run('sudo dnf -y install podman')
    expect((await run('systemctl --user start web')).out).toContain('Unit web.service not found')
    await run('systemctl --user daemon-reload')
    expect((await run('systemctl --user start web')).code).toBe(0)
    const status = (await run('systemctl --user status web')).out
    expect(status).toContain('Loaded: loaded (/home/ana/.config/containers/systemd/web.container; generated)')
    expect(status).toContain('Active: active (running)')
    expect((await run('curl -s localhost:8080')).out).toBe('<h1>Hola</h1>\n')
    expect((await run('podman ps --format "{{.Names}}"')).out).toBe('systemd-web\n')
    expect((await run('systemctl --user enable web')).out).toContain('is transient or generated')
    expect(check({ quadlet_servicio: 'web', de: 'ana', activo: true, linger: false })).toBe(true)
    await run('loginctl enable-linger')
    expect((await run('loginctl show-user ana -p Linger')).out).toBe('Linger=yes\n')
    expect(check({ quadlet_servicio: 'web', de: 'ana', activo: true, linger: true })).toBe(true)

    // Una clave mal escrita: el generador no crea el servicio y lo dice.
    await run('sed -i "s/^PublishPort/Port/" ~/.config/containers/systemd/web.container')
    await run('systemctl --user daemon-reload')
    expect((await run('systemctl --user restart web')).out).toContain('Unit web.service not found')
    expect((await run('/usr/libexec/podman/quadlet --dryrun --user')).out).toContain("unsupported key 'Port' in group 'Container'")
    expect((await run('journalctl --user -xeu web')).out).toContain("unsupported key 'Port'")
  })
})
