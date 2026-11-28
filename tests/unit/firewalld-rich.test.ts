import { describe, expect, it } from 'vitest'
import { createBashSession, stripAnsi, verifyBash } from '@/engines/shell'
import { bashCheckSchema, type BashStateInput } from '@/engines/shell/schema'
import { parseRichRule } from '@/engines/shell/hosts'

const state = { distro: 'rocky', hostname: 'web01', usuario: 'ana', usuarios: [{ nombre: 'ana', sudo: true }], archivos: { '/etc/sudoers.d/ana': { contenido: 'ana ALL=(ALL) NOPASSWD: ALL\n' } } } as BashStateInput

async function session() {
  const sh = createBashSession(state)
  const run = async (cmd: string) => {
    const r = await sh.run(cmd)
    return { out: stripAnsi(r.chunks.map((c) => c.text).join('')), code: sh.lastExit }
  }
  const check = (c: object) => verifyBash(sh, bashCheckSchema.parse(c)).ok
  return { run, check }
}

describe('reglas ricas de firewalld', () => {
  it('se normalizan como en firewall-cmd y avisan los errores', () => {
    expect(parseRichRule('rule family=ipv4 source address=45.155.205.11 reject')).toMatchObject({ text: 'rule family="ipv4" source address="45.155.205.11" reject' })
    expect(parseRichRule('rule family="ipv4" source address="10.0.0.0/8" service name="ssh" log prefix="ssh-interno " level="info" accept')).toMatchObject({ text: 'rule family="ipv4" source address="10.0.0.0/8" service name="ssh" log prefix="ssh-interno " level="info" accept' })
    expect(parseRichRule('rule source address=1.2.3.4 drop')).toEqual({ error: "INVALID_RULE: 'family' is required for 'source address'" })
    expect(parseRichRule('rule family=ipv4 service name=nada accept')).toEqual({ error: "INVALID_SERVICE: 'nada' not among existing services" })
    expect(parseRichRule('rule family=ipv4 source address=1.2.3.4')).toEqual({ error: 'INVALID_RULE: no action given' })
  })

  it('un rechazo por IP le gana al servicio abierto; aceptar por red abre un puerto solo para esa red', async () => {
    const { run, check } = await session()
    expect(check({ firewall_permite: '22/tcp', desde: '45.155.205.11' })).toBe(true)
    await run(`sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="45.155.205.11" reject'`)
    expect(check({ firewall_permite: '22/tcp', desde: '45.155.205.11' })).toBe(true)
    await run('sudo firewall-cmd --reload')
    expect(check({ firewall_permite: '22/tcp', desde: '45.155.205.11', permite: false })).toBe(true)
    expect(check({ firewall_permite: '22/tcp', desde: '192.168.10.30' })).toBe(true)
    await run(`sudo firewall-cmd --add-rich-rule='rule family="ipv4" source address="192.168.10.0/24" port port="9100" protocol="tcp" accept'`)
    expect(check({ firewall_permite: '9100/tcp', desde: '192.168.10.30' })).toBe(true)
    expect(check({ firewall_permite: '9100/tcp', desde: '203.0.113.10', permite: false })).toBe(true)
    expect((await run('sudo firewall-cmd --list-rich-rules')).out).toBe('rule family="ipv4" source address="45.155.205.11" reject\nrule family="ipv4" source address="192.168.10.0/24" port port="9100" protocol="tcp" accept\n')
    expect((await run(`sudo firewall-cmd --query-rich-rule='rule family=ipv4 source address=45.155.205.11 reject'`)).out).toBe('yes\n')
    await run(`sudo firewall-cmd --permanent --remove-rich-rule='rule family=ipv4 source address=45.155.205.11 reject'`)
    await run('sudo firewall-cmd --reload')
    expect(check({ firewall_permite: '22/tcp', desde: '45.155.205.11' })).toBe(true)
    expect(check({ firewall_permite: '9100/tcp', desde: '192.168.10.30', permite: false })).toBe(true)
  })
})
