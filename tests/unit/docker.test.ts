import { describe, expect, it } from 'vitest'
import { createBashSession, stripAnsi, verifyBash } from '@/engines/shell'
import { bashCheckSchema, type BashStateInput } from '@/engines/shell/schema'
import { goTemplate, parseRunArgs } from '@/engines/shell/docker'

const NOPASS = { '/etc/sudoers.d/ana': { contenido: 'ana ALL=(ALL) NOPASSWD: ALL\n' } }

function lab(extra: Partial<BashStateInput> = {}, distro: 'rocky' | 'ubuntu' = 'rocky'): BashStateInput {
  return {
    distro,
    hostname: 'srv01',
    usuario: 'ana',
    usuarios: [{ nombre: 'ana', sudo: true, clave_ssh: true }],
    red: { interfaces: [{ nombre: 'enp1s0', ip: '192.168.10.20/24', estado: 'UP' }], puerta_enlace: '192.168.10.1' },
    archivos: NOPASS,
    servidores: [{ hostname: 'web01', ip: '192.168.10.11', clave_conocida: 'si', usuarios: [{ nombre: 'ana', clave_ssh: true }], archivos: NOPASS }],
    ...extra,
  } as BashStateInput
}

/** Docker ya instalado y ana en el grupo (como después de la lección de instalación). */
const READY = { docker: { grupo: ['ana'] } } as Partial<BashStateInput>

async function session(state: BashStateInput) {
  const sh = createBashSession(state)
  const run = async (cmd: string) => {
    const r = await sh.run(cmd)
    return { out: stripAnsi(r.chunks.map((c) => c.text).join('')), code: sh.lastExit }
  }
  const check = (c: object) => verifyBash(sh, bashCheckSchema.parse(c)).ok
  return { sh, run, check }
}

describe('Docker: instalación y permisos', () => {
  it('en Rocky hace falta el repositorio de Docker, el servicio y el grupo (que se aplica al volver a entrar)', async () => {
    const { run } = await session(lab())
    expect((await run('docker ps')).code).toBe(127)
    expect((await run('sudo dnf -y install docker-ce')).out).toContain('No match for argument: docker-ce')
    expect((await run('sudo dnf config-manager --add-repo https://download.docker.com/linux/rhel/docker-ce.repo')).out).toContain('Adding repo from:')
    expect((await run('sudo dnf -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin')).code).toBe(0)
    expect((await run('docker ps')).out).toContain('Cannot connect to the Docker daemon')
    await run('sudo systemctl enable --now docker')
    expect((await run('systemctl is-active containerd')).out).toBe('active\n')
    expect((await run('docker ps')).out).toContain('permission denied while trying to connect to the Docker daemon socket')
    await run('sudo usermod -aG docker ana')
    // La sesión abierta todavía no tiene el grupo nuevo.
    expect((await run('id')).out).not.toContain('docker')
    expect((await run('id ana')).out).toContain('docker')
    expect((await run('docker ps')).code).toBe(1)
    await run('newgrp docker')
    expect((await run('id')).out).toContain('(docker)')
    expect((await run('docker ps')).out).toMatch(/^CONTAINER ID +IMAGE +COMMAND/)
    expect((await run('sudo docker info')).out).toContain('Cgroup Driver: systemd')
  })

  it('en Ubuntu el repositorio necesita la clave que nombra', async () => {
    const { run } = await session(lab({}, 'ubuntu'))
    await run('sudo install -m 0755 -d /etc/apt/keyrings')
    expect((await run('stat -c %a /etc/apt/keyrings')).out).toBe('755\n')
    const sources = 'printf "Types: deb\\nURIs: https://download.docker.com/linux/ubuntu\\nSuites: $(. /etc/os-release && echo "$VERSION_CODENAME")\\nComponents: stable\\nSigned-By: /etc/apt/keyrings/docker.asc\\n" | sudo tee /etc/apt/sources.list.d/docker.sources'
    expect((await run(sources)).out).toContain('Suites: noble')
    await run('sudo apt-get update')
    expect((await run('sudo apt-get install -y docker-ce')).out).toContain('Unable to locate package docker-ce')
    expect((await run('sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc')).code).toBe(0)
    expect((await run('sudo apt-get install -y docker-ce docker-ce-cli containerd.io')).code).toBe(0)
    // En Ubuntu el servicio queda corriendo apenas se instala.
    expect((await run('systemctl is-active docker')).out).toBe('active\n')
    expect((await run('sudo docker run --rm hello-world')).out).toContain('Hello from Docker!')
  })
})

describe('Docker: contenedores', () => {
  it('nginx con un puerto publicado: responde desde otro equipo aunque el firewall no lo tenga abierto', async () => {
    const { run, check } = await session(lab(READY))
    const r = await run('docker run -d --name web -p 8080:80 nginx:1.31')
    expect(r.code).toBe(0)
    expect(r.out).toContain("Unable to find image 'nginx:1.31' locally")
    expect(r.out).toMatch(/[a-f0-9]{64}\n$/)
    expect((await run('docker ps')).out).toMatch(/nginx:1\.31 +"\/docker-entrypoint\.s…".*0\.0\.0\.0:8080->80\/tcp, \[::\]:8080->80\/tcp +web/)
    expect((await run('curl -s localhost:8080')).out).toContain('Welcome to nginx!')
    expect((await run('sudo firewall-cmd --list-ports')).out.trim()).toBe('')
    expect((await run('ssh web01 curl -sI http://192.168.10.20:8080')).out).toContain('Server: nginx/1.31.2')
    expect((await run('sudo ss -tlnp')).out).toMatch(/0\.0\.0\.0:8080 .*docker-proxy/)
    const logs = (await run('docker logs web')).out
    expect(logs).toContain('Configuration complete; ready for start up')
    expect(logs).toMatch(/172\.17\.0\.1 - - .*"HEAD \/ HTTP\/1\.1" 200/)
    expect((await run('docker exec web nginx -v')).out).toBe('nginx version: nginx/1.31.2\n')
    expect((await run('docker exec web ps')).out).toContain('executable file not found in $PATH')
    expect((await run('docker top web')).out).toContain('nginx: master process nginx -g daemon off;')
    expect(check({ docker_contenedor: 'web', estado: 'running', imagen: 'nginx:1.31', puerto: '8080:80' })).toBe(true)
    expect((await run('docker run -d --name web2 -p 8080:80 nginx:1.31')).out).toContain('port is already allocated')
    expect((await run('docker rm web')).out).toContain('stop the container before removing or force remove')
    await run('docker stop web')
    expect((await run('docker ps -a --format "{{.Names}} {{.Status}}"')).out).toMatch(/^web Exited \(0\)/m)
    expect((await run('docker exec web ls')).out).toContain('is not running')
    expect((await run('curl -s localhost:8080; echo $?')).out).toBe('7\n')
    await run('docker rm web web2')
    expect(check({ docker_contenedor: 'web', existe: false })).toBe(true)
  })

  it('una carpeta del host montada en el contenedor (y de solo lectura)', async () => {
    const { run, check } = await session(lab(READY))
    await run('sudo mkdir -p /srv/web && echo "<h1>Hola</h1>" | sudo tee /srv/web/index.html')
    await run('docker run -d --name web -p 8080:80 -v /srv/web:/usr/share/nginx/html:ro nginx:1.31')
    expect((await run('curl -s localhost:8080')).out).toBe('<h1>Hola</h1>\n')
    await run('echo "<h1>Cambio</h1>" | sudo tee /srv/web/index.html')
    expect((await run('curl -s localhost:8080')).out).toBe('<h1>Cambio</h1>\n')
    expect((await run('docker exec web sh -c "echo x > /usr/share/nginx/html/a.txt"')).out).toContain('Read-only file system')
    expect(check({ docker_contenedor: 'web', monta_carpeta: '/srv/web:/usr/share/nginx/html' })).toBe(true)
  })

  it('docker exec -it abre un shell adentro y exit vuelve al equipo', async () => {
    const { run } = await session(lab(READY))
    await run('docker run -d --name web nginx:1.31')
    await run('docker exec -it web bash')
    expect((await run('cat /etc/os-release')).out).toContain('Debian GNU/Linux 13 (trixie)')
    expect((await run('ls /usr/share/nginx/html')).out).toContain('index.html')
    expect((await run('hostname')).out).not.toBe('srv01\n')
    await run('exit')
    expect((await run('hostname')).out).toBe('srv01\n')
    expect((await run('docker ps -q | wc -l')).out.trim()).toBe('1')
  })

  it('docker run -it con un shell: al salir, el contenedor termina', async () => {
    const { run } = await session(lab(READY))
    await run('docker run -it --name prueba alpine:3.24 sh')
    expect((await run('cat /etc/alpine-release')).out).toBe('3.24.1\n')
    expect((await run('bash')).out).toBe('sh: bash: not found\n')
    await run('exit')
    expect((await run('docker ps -a --format "{{.Names}} {{.State}}"')).out).toBe('prueba exited\n')
  })

  it('un comando que termina: su salida y su código; con --rm no queda el contenedor', async () => {
    const { run } = await session(lab(READY))
    const r = await run('docker run --rm ubuntu:24.04 bash -c "echo hola; exit 3"')
    expect(r.out).toContain('hola\n')
    expect(r.code).toBe(3)
    expect((await run('docker ps -aq')).out).toBe('')
    expect((await run('docker run --rm alpine:3.24 noexiste')).code).not.toBe(0)
  })

  it('opciones de docker run', () => {
    const o = parseRunArgs(['-dit', '--name', 'x', '-p', '8080:80', '-e', 'A=1', '--restart=always', 'nginx', 'nginx', '-g', 'daemon off;'])
    expect(o).toMatchObject({ detach: true, interactive: true, tty: true, name: 'x', ports: ['8080:80'], env: ['A=1'], restart: 'always', image: 'nginx', args: ['nginx', '-g', 'daemon off;'] })
    expect(parseRunArgs(['--nope', 'nginx'])).toEqual({ error: 'unknown flag: --nope' })
  })

  it('plantillas de --format', () => {
    expect(goTemplate('{{.Name}}\\t{{.State.Status}}', { Name: '/web', State: { Status: 'running' } })).toBe('/web\trunning')
    expect(goTemplate('{{range .Mounts}}{{.Name}} {{end}}', { Mounts: [{ Name: 'a' }, { Name: 'b' }] })).toBe('a b ')
    expect(goTemplate('{{json .Config.Env}}', { Config: { Env: ['A=1'] } })).toBe('["A=1"]')
    expect(goTemplate('{{index .Labels "app"}}', { Labels: { app: 'tienda' } })).toBe('tienda')
    expect(goTemplate('{{if .Running}}sí{{else}}no{{end}}', { Running: false })).toBe('no')
  })
})

describe('Docker: datos y volúmenes', () => {
  it('con un volumen con nombre los datos sobreviven al contenedor; con el anónimo se pierden', async () => {
    const { run, check } = await session(lab(READY))
    await run('docker run -d --name db -e POSTGRES_PASSWORD=secreto -v pgdata:/var/lib/postgresql postgres:18')
    // La primera vez, PostgreSQL tarda unos segundos en inicializar la base.
    expect((await run('docker exec db pg_isready')).code).toBe(2)
    expect((await run('docker exec db psql -U postgres -c "SELECT 1"')).out).toContain('the database system is starting up')
    await run('sleep 5')
    expect((await run('docker exec db pg_isready')).out).toContain('accepting connections')
    expect((await run('docker exec db psql -U postgres -c "CREATE TABLE pedidos (id int); INSERT INTO pedidos VALUES (1),(2);"')).out).toContain('INSERT 0 2')
    await run('docker rm -f db')
    expect(check({ docker_volumen: 'pgdata', en_uso: false })).toBe(true)
    await run('docker run -d --name db -e POSTGRES_PASSWORD=otra -v pgdata:/var/lib/postgresql postgres:18')
    expect((await run('docker logs db 2>&1')).out).toContain('Skipping initialization')
    expect((await run('docker exec db psql -U postgres -tAc "SELECT count(*) FROM pedidos"')).out).toBe('2\n')
    expect(check({ docker_contenedor: 'db', monta_volumen: 'pgdata:/var/lib/postgresql' })).toBe(true)

    // Sin -v: la imagen declara VOLUME y Docker crea uno anónimo nuevo en cada contenedor.
    await run('docker run -d --name db2 -e POSTGRES_PASSWORD=x postgres:17')
    await run('sleep 5')
    await run('docker exec db2 psql -U postgres -c "CREATE TABLE t (id int)"')
    const anon = (await run('docker inspect -f "{{range .Mounts}}{{.Name}}{{end}}" db2')).out.trim()
    expect(anon).toMatch(/^[a-f0-9]{64}$/)
    await run('docker rm -f db2')
    await run('docker run -d --name db2 -e POSTGRES_PASSWORD=x postgres:17')
    await run('sleep 5')
    expect((await run('docker exec db2 psql -U postgres -c "SELECT * FROM t"')).out).toContain('relation "t" does not exist')
    // El volumen viejo sigue ahí, sin usar: se puede recuperar.
    expect((await run('docker volume ls -f dangling=true -q')).out).toContain(anon)
    await run('docker rm -f db2')
    await run(`docker run -d --name db2 -e POSTGRES_PASSWORD=x -v ${anon}:/var/lib/postgresql/data postgres:17`)
    expect((await run('docker exec db2 psql -U postgres -tAc "SELECT count(*) FROM t"')).out).toBe('0\n')
  })

  it('PostgreSQL 18 no arranca con el volumen en la ruta vieja', async () => {
    const { run, check } = await session(lab(READY))
    await run('docker run -d --name db -e POSTGRES_PASSWORD=x -v viejo:/var/lib/postgresql/data postgres:18')
    expect((await run('docker logs db 2>&1')).out).toContain('Error: in 18+, these Docker images are configured to store database data')
    expect(check({ docker_contenedor: 'db', estado: 'exited' })).toBe(true)
  })

  it('sin POSTGRES_PASSWORD el contenedor termina enseguida', async () => {
    const { run } = await session(lab(READY))
    await run('docker run -d --name db postgres:18')
    expect((await run('docker ps -a --format "{{.Status}}"')).out).toMatch(/^Exited \(1\)/)
    expect((await run('docker logs db 2>&1')).out).toContain('superuser password is not specified')
  })

  it('un volumen en uso no se puede borrar; prune borra los anónimos sin usar', async () => {
    const { run } = await session(lab(READY))
    await run('docker volume create datos')
    await run('docker run -d --name a -v datos:/datos alpine:3.24 sleep infinity')
    expect((await run('docker volume rm datos')).out).toContain('volume is in use')
    await run('docker rm -f a')
    expect((await run('docker volume rm datos')).out).toBe('datos\n')
    expect((await run('docker volume inspect -f "{{.Mountpoint}}" datos')).code).toBe(1)
  })
})

describe('Docker: redes', () => {
  it('en una red propia los contenedores se encuentran por nombre; en la de por defecto no', async () => {
    const { run, check } = await session(lab(READY))
    await run('docker network create tienda')
    await run('docker run -d --name db --network tienda -e POSTGRES_PASSWORD=secreto postgres:18')
    await run('sleep 5')
    const r = await run('docker run --rm --network tienda -e PGPASSWORD=secreto postgres:18 psql -h db -U postgres -tAc "SELECT 1"')
    expect(r.out).toContain('1\n')
    expect((await run('docker run --rm -e PGPASSWORD=secreto postgres:18 psql -h db -U postgres -c "SELECT 1"')).out).toContain('could not translate host name "db"')
    expect((await run('docker run --rm --network tienda postgres:18 psql -h db -U postgres -c "SELECT 1"')).out).toContain('no password supplied')
    await run('docker run -d --name cli --network tienda alpine:3.24 sleep infinity')
    expect((await run('docker exec cli getent hosts db')).out).toMatch(/^172\.18\.0\.\d+ +db\n$/)
    expect(check({ docker_red: 'tienda', contenedores: ['db', 'cli'] })).toBe(true)
    expect((await run('docker network rm tienda')).out).toContain('has active endpoints')
    expect((await run('docker network rm bridge')).out).toContain('pre-defined network')
    expect((await run('ip -br addr show docker0')).out).toContain('172.17.0.1/16')
  })
})

describe('Docker: reinicios y el servicio', () => {
  it('unless-stopped y always vuelven cuando arranca el servicio; sin política no', async () => {
    const { run, check } = await session(lab(READY))
    await run('docker run -d --name web --restart unless-stopped -p 8080:80 nginx:1.31')
    await run('docker run -d --name tmp alpine:3.24 sleep infinity')
    await run('sudo systemctl restart docker')
    const ps = (await run('docker ps -a --format "{{.Names}} {{.State}}"')).out
    expect(ps).toContain('web running')
    expect(ps).toContain('tmp exited')
    expect((await run('curl -s -o /dev/null -w "%{http_code}" localhost:8080')).out).toBe('200')
    expect(check({ docker_contenedor: 'web', reinicio: 'unless-stopped', estado: 'running' })).toBe(true)
    // Parado a mano, unless-stopped no vuelve.
    await run('docker stop web')
    await run('sudo systemctl restart docker')
    expect((await run('docker ps -a --format "{{.Names}} {{.State}}"')).out).toContain('web exited')
    // El sleep como PID 1 no atiende SIGTERM: docker lo mata (137).
    await run('docker start tmp')
    await run('docker stop tmp')
    expect((await run('docker inspect -f "{{.State.ExitCode}}" tmp')).out).toBe('137\n')
  })

  it('con --rm y --restart a la vez da error', async () => {
    const { run } = await session(lab(READY))
    expect((await run('docker run --rm --restart always nginx:1.31')).out).toContain('conflicting options')
  })
})

describe('Docker: paquetes adentro de los contenedores', () => {
  it('Debian necesita apt-get update antes de instalar; Alpine usa apk add --no-cache', async () => {
    const { run } = await session(lab(READY))
    await run('docker run -d --name deb debian:13 sleep infinity')
    expect((await run('docker exec deb curl --version')).out).toContain('executable file not found')
    expect((await run('docker exec deb apt-get install -y curl')).out).toContain('E: Unable to locate package curl')
    await run('docker exec deb apt-get update')
    expect((await run('docker exec deb apt-get install -y curl')).code).toBe(0)
    expect((await run('docker exec deb which curl')).code).toBe(0)

    await run('docker run -d --name alp alpine:3.24 sleep infinity')
    expect((await run('docker exec alp apk add curl')).out).toContain('curl (no such package)')
    const r = await run('docker exec alp apk add --no-cache curl postgresql18-client')
    expect(r.out).toContain('Installing curl (8.17.0-r0)')
    expect(r.out).toMatch(/OK: \d+ MiB in \d+ packages/)
    expect((await run('docker exec alp which psql')).code).toBe(0)
  })
})

describe('Docker: estado inicial del ejercicio', () => {
  it('contenedores que ya estaban corriendo, con datos cargados', async () => {
    const { run, check } = await session(
      lab({
        docker: {
          grupo: ['ana'],
          contenedores: [
            { nombre: 'db', imagen: 'postgres:17', entorno: { POSTGRES_PASSWORD: 'x' }, al_iniciar: ['psql -U postgres -c "CREATE TABLE clientes (id int); INSERT INTO clientes VALUES (1),(2),(3);"'] },
            { nombre: 'web', imagen: 'nginx:1.25', puertos: ['80:80'], reinicio: 'always' },
          ],
        },
      } as Partial<BashStateInput>),
    )
    expect((await run('docker ps --format "{{.Names}} {{.Image}}"')).out).toBe('web nginx:1.25\ndb postgres:17\n')
    expect((await run('docker exec db psql -U postgres -tAc "SELECT count(*) FROM clientes"')).out).toBe('3\n')
    expect((await run('docker logs db 2>&1')).out).not.toContain('INSERT')
    expect((await run('curl -sI localhost')).out).toContain('Server: nginx/1.25')
    expect((await run('docker images --format "{{.Repository}}:{{.Tag}}"')).out).toContain('postgres:17')
    expect(check({ docker_contenedor: 'web', reinicio: 'always', puerto: '80:80' })).toBe(true)
    expect(check({ docker_imagen: 'postgres:17' })).toBe(true)
    expect(check({ docker_imagen: 'redis:8.2', existe: false })).toBe(true)
  })
})
