import { parseArgs } from '../args'
import { metrics } from '../perf'
import { BUILTINS, COMMANDS, register, type CommandContext } from '../shell'
import { commandPackage } from '../packages'
import { ROOT_CRED } from '../vfs'
import { systemAuth } from '../system'

function needRoot(ctx: CommandContext, message: string): boolean {
  if (ctx.sh.user === 'root') return false
  ctx.err(message)
  return true
}

function logAuth(ctx: CommandContext, message: string) {
  ctx.sys.log('sudo', message, 5)
  const file = ctx.sys.distro === 'rocky' ? '/var/log/secure' : '/var/log/auth.log'
  const d = new Date()
  const stamp = `${d.toLocaleString('en', { month: 'short' })} ${String(d.getDate()).padStart(2)} ${d.toTimeString().slice(0, 8)}`
  try {
    ctx.sys.vfs.writeFile(file, `${stamp} ${ctx.sys.hostname} sudo[${ctx.sys.allocPid()}]: ${message}\n`, ROOT_CRED, { append: true })
  } catch {
    // ignorar
  }
}

register('whoami', {
  usage: 'whoami',
  run(ctx) {
    ctx.out(ctx.sh.user + '\n')
    return 0
  },
})

/** Los grupos que tiene la sesión actual (los de cuando entró, no los que figuran ahora en /etc/group). */
function sessionGroups(ctx: CommandContext) {
  const c = ctx.sh.cred
  const u = ctx.sys.users.get(ctx.sh.user)
  if (!u || c.uid === 0) return ctx.sys.groupsOf(ctx.sh.user).map((g) => ctx.sys.groups.get(g)!)
  const ids = [u.gid, ...c.groups.filter((g) => g !== u.gid)]
  return ids.map((gid) => ctx.sys.groupByGid(gid) ?? { name: String(gid), gid, members: [] }).filter((g, i, all) => all.findIndex((x) => x.gid === g.gid) === i)
}

register('newgrp', {
  usage: 'newgrp [-] [GROUP]',
  path: '/usr/bin',
  run(ctx) {
    const grp = ctx.args.filter((a) => a !== '-')[0]
    if (grp) {
      const g = ctx.sys.groups.get(grp)
      if (!g) {
        ctx.err(`newgrp: group '${grp}' does not exist\n`)
        return 1
      }
      const u = ctx.sys.users.get(ctx.sh.user)
      if (ctx.sh.cred.uid !== 0 && u && u.gid !== g.gid && !g.members.includes(ctx.sh.user)) {
        ctx.out('Password: \n')
        ctx.err('newgrp: failed to crypt password with previous salt: Invalid argument\n')
        return 1
      }
    }
    // Abre un shell nuevo con los grupos actualizados; "exit" vuelve al anterior.
    ctx.sh.pushUser(ctx.sh.user, ctx.args.includes('-'))
    return 0
  },
})

register('id', {
  usage: 'id [OPTION]... [USER]',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { u: ['u'], g: ['g'], G: ['G'], n: ['n'] } })
    const name = a.rest[0] ?? ctx.sh.user
    const u = ctx.sys.users.get(name)
    if (!u) {
      ctx.err(`id: '${name}': no such user\n`)
      return 1
    }
    const groups = a.rest[0] ? ctx.sys.groupsOf(name).map((g) => ctx.sys.groups.get(g)!) : sessionGroups(ctx)
    if (a.flags.has('u')) ctx.out((a.flags.has('n') ? u.name : u.uid) + '\n')
    else if (a.flags.has('g')) ctx.out((a.flags.has('n') ? ctx.sys.groupName(u.gid) : u.gid) + '\n')
    else if (a.flags.has('G')) ctx.out(groups.map((g) => (a.flags.has('n') ? g.name : g.gid)).join(' ') + '\n')
    else ctx.out(`uid=${u.uid}(${u.name}) gid=${u.gid}(${ctx.sys.groupName(u.gid)}) groups=${groups.map((g) => `${g.gid}(${g.name})`).join(',')}\n`)
    return 0
  },
})

register('groups', {
  usage: 'groups [USER]...',
  run(ctx) {
    const names = ctx.args.length ? ctx.args : [ctx.sh.user]
    for (const n of names) {
      if (!ctx.sys.users.has(n)) {
        ctx.err(`groups: '${n}': no such user\n`)
        return 1
      }
      ctx.out((ctx.args.length ? `${n} : ` : '') + (ctx.args.length ? ctx.sys.groupsOf(n) : sessionGroups(ctx).map((g) => g.name)).join(' ') + '\n')
    }
    return 0
  },
})

register('useradd', {
  usage: 'useradd [options] LOGIN',
  summary: '  -m  -M  -d HOME  -s SHELL  -u UID  -g GROUP  -G GROUPS  -c COMMENT  -e EXPIRE  -r',
  path: '/usr/sbin',
  run(ctx) {
    if (needRoot(ctx, 'useradd: Permission denied.\nuseradd: cannot lock /etc/passwd; try again later.\n')) return 1
    const a = parseArgs(ctx.args, {
      flags: { m: ['m', 'create-home'], M: ['M', 'no-create-home'], r: ['r', 'system'], N: ['N'], U: ['U'] },
      values: { d: ['d', 'home-dir'], s: ['s', 'shell'], u: ['u', 'uid'], g: ['g', 'gid'], G: ['G', 'groups'], c: ['c', 'comment'], e: ['e', 'expiredate'] },
    })
    const name = a.rest[0]
    if (!name) {
      ctx.err('Usage: useradd [options] LOGIN\n')
      return 2
    }
    if (!/^[a-z_][a-z0-9_-]*\$?$/.test(name)) {
      ctx.err(`useradd: invalid user name '${name}': use --badname to ignore\n`)
      return 3
    }
    if (ctx.sys.users.has(name)) {
      ctx.err(`useradd: user '${name}' already exists\n`)
      return 9
    }
    let gid: number | undefined
    if (a.values.has('g')) {
      const g = ctx.sys.groups.get(a.values.get('g')!) ?? [...ctx.sys.groups.values()].find((x) => String(x.gid) === a.values.get('g'))
      if (!g) {
        ctx.err(`useradd: group '${a.values.get('g')}' does not exist\n`)
        return 6
      }
      gid = g.gid
    }
    const extra = a.values.get('G')?.split(',').filter(Boolean) ?? []
    for (const g of extra) {
      if (!ctx.sys.groups.has(g)) {
        ctx.err(`useradd: group '${g}' does not exist\n`)
        return 6
      }
    }
    let uid = a.values.has('u') ? Number(a.values.get('u')) : undefined
    if (uid === undefined && a.flags.has('r')) {
      // Las cuentas de sistema toman UID por debajo de 1000, de 999 hacia abajo.
      for (let candidate = 999; candidate > 100; candidate--) {
        if (!ctx.sys.userByUid(candidate) && ![...ctx.sys.groups.values()].some((g) => g.gid === candidate)) {
          uid = candidate
          break
        }
      }
    } else if (a.values.has('u') && ctx.sys.userByUid(uid!)) {
      ctx.err(`useradd: UID ${uid} is not unique\n`)
      return 4
    }
    if (uid !== undefined && !a.flags.has('r') && ctx.sys.userByUid(uid)) {
      ctx.err(`useradd: UID ${uid} is not unique\n`)
      return 4
    }
    // En la familia Red Hat useradd crea el home por defecto (CREATE_HOME yes); en Ubuntu, solo con -m.
    const createHome = a.flags.has('m') || (ctx.sys.distro === 'rocky' && !a.flags.has('M') && !a.flags.has('r'))
    const user = ctx.sys.addUser(name, {
      uid,
      gid,
      home: a.values.get('d'),
      shell: a.values.get('s') ?? (ctx.sys.distro === 'ubuntu' ? '/bin/sh' : '/bin/bash'),
      gecos: a.values.get('c'),
      createHome,
    })
    if (a.values.has('e')) user.expire = a.values.get('e')!
    for (const g of extra) ctx.sys.addMember(g, name)
    ctx.sys.syncAccountFiles()
    ctx.sys.log('useradd', `new user: name=${name}, UID=${user.uid}, GID=${user.gid}, home=${user.home}, shell=${user.shell}`, 6)
    return 0
  },
})

/** adduser y addgroup de BusyBox (Alpine): adduser -D -u 10001 -G app app, addgroup -S app. */
function busyboxAccounts(ctx: CommandContext, what: 'user' | 'group'): number {
  const sys = ctx.sys
  if (ctx.sh.cred.uid !== 0) {
    ctx.err(`${what === 'user' ? 'adduser' : 'addgroup'}: permission denied (are you root?)\n`)
    return 1
  }
  const a = parseArgs(ctx.args, { flags: { D: ['D'], S: ['S'], H: ['H'] }, values: { u: ['u'], g: ['g'], G: ['G'], h: ['h'], s: ['s'] } })
  const [name, group] = a.rest
  if (!name) {
    ctx.err(`BusyBox v1.37.0 (2025-10-06 17:52:19 UTC) multi-call binary.\n\nUsage: ${what === 'user' ? 'adduser [OPTIONS] USER [GROUP]' : 'addgroup [-g GID] [-S] [USER] GROUP'}\n`)
    return 1
  }
  if (what === 'group') {
    if (group) {
      sys.addMember(group, name)
    } else {
      if (sys.groups.has(name)) {
        ctx.err(`addgroup: group '${name}' in use\n`)
        return 1
      }
      sys.addGroup(name, a.values.has('g') ? Number(a.values.get('g')) : a.flags.has('S') ? 101 + sys.groups.size : undefined)
    }
    sys.syncAccountFiles()
    return 0
  }
  if (group && !a.flags.has('D') && sys.users.has(name)) {
    sys.addMember(group, name)
    sys.syncAccountFiles()
    return 0
  }
  if (sys.users.has(name)) {
    ctx.err(`adduser: user '${name}' in use\n`)
    return 1
  }
  const g = a.values.get('G')
  if (g && !sys.groups.has(g)) {
    ctx.err(`adduser: unknown group ${g}\n`)
    return 1
  }
  const uid = a.values.has('u') ? Number(a.values.get('u')) : undefined
  const user = sys.addUser(name, { shell: a.values.get('s') ?? (a.flags.has('S') ? '/sbin/nologin' : '/bin/sh'), createHome: !a.flags.has('H'), uid, home: a.values.get('h'), gid: g ? sys.groups.get(g)!.gid : undefined, system: a.flags.has('S') })
  user.hasPassword = !a.flags.has('D') && !a.flags.has('S')
  user.locked = !user.hasPassword
  sys.syncAccountFiles()
  return 0
}

register('addgroup', {
  usage: 'addgroup [-g GID] [-S] GRUPO  |  addgroup USUARIO GRUPO',
  path: '/usr/sbin',
  run(ctx) {
    if (ctx.sys.containerInfo?.os === 'alpine') return busyboxAccounts(ctx, 'group')
    return ctx.sh.invoke(['groupadd', ...ctx.args.filter((x) => x !== '--system')], { stdin: ctx.stdin, out: ctx.out, err: ctx.err, isTTY: ctx.isTTY }) as Promise<number>
  },
})

register('adduser', {
  usage: 'adduser [--disabled-password] USER  |  adduser USER GROUP',
  path: '/usr/sbin',
  run(ctx) {
    if (ctx.sys.containerInfo?.os === 'alpine') return busyboxAccounts(ctx, 'user')
    if (ctx.sys.distro !== 'ubuntu') {
      // En la familia Red Hat, adduser es un enlace a useradd.
      return ctx.sh.invoke(['useradd', ...ctx.args], { stdin: ctx.stdin, out: ctx.out, err: ctx.err, isTTY: ctx.isTTY }) as Promise<number>
    }
    if (needRoot(ctx, 'fatal: Only root may add a user or group to the system.\n')) return 1
    const rest = ctx.args.filter((x) => !x.startsWith('--'))
    if (rest.length === 2) {
      const [user, group] = rest
      if (!ctx.sys.users.has(user) || !ctx.sys.groups.has(group)) {
        ctx.err(`fatal: The user \`${user}' or group \`${group}' does not exist.\n`)
        return 1
      }
      ctx.out(`info: Adding user \`${user}' to group \`${group}' ...\n`)
      ctx.sys.addMember(group, user)
      ctx.sys.syncAccountFiles()
      return 0
    }
    const name = rest[0]
    if (!name) {
      ctx.err('fatal: Only one or two names allowed.\n')
      return 1
    }
    if (ctx.sys.users.has(name)) {
      ctx.err(`fatal: The user \`${name}' already exists.\n`)
      return 1
    }
    const user = ctx.sys.addUser(name, { shell: '/bin/bash', createHome: true })
    user.hasPassword = !ctx.args.includes('--disabled-password')
    user.locked = !user.hasPassword
    ctx.sys.syncAccountFiles()
    ctx.out(
      `info: Adding user \`${name}' ...\ninfo: Selecting UID/GID from range 1000 to 59999 ...\ninfo: Adding new group \`${name}' (${user.gid}) ...\ninfo: Adding new user \`${name}' (${user.uid}) with group \`${name} (${user.gid})' ...\ninfo: Creating home directory \`${user.home}' ...\ninfo: Copying files from \`/etc/skel' ...\n`,
    )
    if (user.hasPassword) ctx.out('[simulador] adduser pide la contraseña y los datos personales; acá se dan por cargados.\n')
    return 0
  },
})

register('usermod', {
  usage: 'usermod [options] LOGIN',
  summary: '  -aG GROUPS  -G GROUPS  -g GROUP  -s SHELL  -d HOME [-m]  -l NEW_LOGIN  -L  -U  -c COMMENT  -e EXPIRE',
  path: '/usr/sbin',
  run(ctx) {
    if (needRoot(ctx, 'usermod: Permission denied.\nusermod: cannot lock /etc/passwd; try again later.\n')) return 1
    const a = parseArgs(ctx.args, {
      flags: { a: ['a', 'append'], L: ['L', 'lock'], U: ['U', 'unlock'], m: ['m', 'move-home'] },
      values: { G: ['G', 'groups'], g: ['g', 'gid'], s: ['s', 'shell'], d: ['d', 'home'], l: ['l', 'login'], c: ['c', 'comment'], e: ['e', 'expiredate'] },
    })
    const name = a.rest[0]
    const user = name ? ctx.sys.users.get(name) : undefined
    if (!user) {
      ctx.err(name ? `usermod: user '${name}' does not exist\n` : 'Usage: usermod [options] LOGIN\n')
      return 6
    }
    if (a.values.has('G')) {
      const groups = a.values.get('G')!.split(',').filter(Boolean)
      for (const g of groups) {
        if (!ctx.sys.groups.has(g)) {
          ctx.err(`usermod: group '${g}' does not exist\n`)
          return 6
        }
      }
      if (!a.flags.has('a')) {
        // Sin -a, -G reemplaza todos los grupos secundarios: un error clásico.
        for (const g of ctx.sys.groups.values()) g.members = g.members.filter((m) => m !== name)
      }
      for (const g of groups) ctx.sys.addMember(g, name)
    } else if (a.flags.has('a')) {
      ctx.err('usermod: -a flag is ONLY allowed with the -G flag\n')
      return 2
    }
    if (a.values.has('g')) {
      const g = ctx.sys.groups.get(a.values.get('g')!)
      if (!g) {
        ctx.err(`usermod: group '${a.values.get('g')}' does not exist\n`)
        return 6
      }
      user.gid = g.gid
    }
    if (a.values.has('s')) user.shell = a.values.get('s')!
    if (a.values.has('c')) user.gecos = a.values.get('c')!
    if (a.values.has('e')) user.expire = a.values.get('e')!
    if (a.flags.has('L')) user.locked = true
    if (a.flags.has('U')) {
      if (!user.hasPassword) {
        ctx.err("usermod: unlocking the user's password would result in a passwordless account.\n")
        return 1
      }
      user.locked = false
    }
    if (a.values.has('d')) {
      const newHome = a.values.get('d')!
      if (a.flags.has('m') && ctx.sys.vfs.exists(user.home)) ctx.sys.vfs.rename(user.home, newHome, ROOT_CRED)
      user.home = newHome
    }
    if (a.values.has('l')) {
      const newName = a.values.get('l')!
      ctx.sys.users.delete(name)
      user.name = newName
      ctx.sys.users.set(newName, user)
      for (const g of ctx.sys.groups.values()) g.members = g.members.map((m) => (m === name ? newName : m))
    }
    ctx.sys.syncAccountFiles()
    return 0
  },
})

register('userdel', {
  usage: 'userdel [options] LOGIN',
  summary: '  -r, --remove   remove home directory and mail spool',
  path: '/usr/sbin',
  run(ctx) {
    if (needRoot(ctx, 'userdel: Permission denied.\nuserdel: cannot lock /etc/passwd; try again later.\n')) return 1
    const a = parseArgs(ctx.args, { flags: { r: ['r', 'remove'], f: ['f', 'force'] } })
    const name = a.rest[0]
    const user = name ? ctx.sys.users.get(name) : undefined
    if (!user) {
      ctx.err(`userdel: user '${name}' does not exist\n`)
      return 6
    }
    if (name === ctx.sys.users.get(name)?.name && ctx.sys.procs.some((p) => p.user === name) && !a.flags.has('f')) {
      const p = ctx.sys.procs.find((x) => x.user === name)!
      ctx.err(`userdel: user ${name} is currently used by process ${p.pid}\n`)
      return 8
    }
    ctx.sys.users.delete(name)
    for (const g of ctx.sys.groups.values()) g.members = g.members.filter((m) => m !== name)
    const own = ctx.sys.groups.get(name)
    if (own && own.gid === user.gid && ![...ctx.sys.users.values()].some((u) => u.gid === own.gid)) ctx.sys.groups.delete(name)
    if (a.flags.has('r') && ctx.sys.vfs.exists(user.home)) ctx.sys.vfs.removeTree(user.home, ROOT_CRED)
    ctx.sys.syncAccountFiles()
    return 0
  },
})

register('groupadd', {
  usage: 'groupadd [options] GROUP',
  path: '/usr/sbin',
  run(ctx) {
    if (needRoot(ctx, 'groupadd: Permission denied.\ngroupadd: cannot lock /etc/group; try again later.\n')) return 1
    const a = parseArgs(ctx.args, { flags: { r: ['r', 'system'], f: ['f', 'force'] }, values: { g: ['g', 'gid'] } })
    const name = a.rest[0]
    if (!name) {
      ctx.err('Usage: groupadd [options] GROUP\n')
      return 2
    }
    if (ctx.sys.groups.has(name)) {
      if (a.flags.has('f')) return 0
      ctx.err(`groupadd: group '${name}' already exists\n`)
      return 9
    }
    const gid = a.values.has('g') ? Number(a.values.get('g')) : undefined
    if (gid !== undefined && ctx.sys.groupByGid(gid)) {
      ctx.err(`groupadd: GID '${gid}' already exists\n`)
      return 4
    }
    ctx.sys.addGroup(name, gid)
    ctx.sys.syncAccountFiles()
    return 0
  },
})

register('groupdel', {
  usage: 'groupdel GROUP',
  path: '/usr/sbin',
  run(ctx) {
    if (needRoot(ctx, 'groupdel: Permission denied.\n')) return 1
    const name = ctx.args[0]
    const g = name ? ctx.sys.groups.get(name) : undefined
    if (!g) {
      ctx.err(`groupdel: group '${name}' does not exist\n`)
      return 6
    }
    const primaryOf = [...ctx.sys.users.values()].find((u) => u.gid === g.gid)
    if (primaryOf) {
      ctx.err(`groupdel: cannot remove the primary group of user '${primaryOf.name}'\n`)
      return 8
    }
    ctx.sys.groups.delete(name)
    ctx.sys.syncAccountFiles()
    return 0
  },
})

register('gpasswd', {
  usage: 'gpasswd [option] GROUP',
  summary: '  -a USER  add USER to GROUP\n  -d USER  remove USER from GROUP\n  -M USER,...  set the list of members',
  run(ctx) {
    if (needRoot(ctx, 'gpasswd: Permission denied.\n')) return 1
    const a = parseArgs(ctx.args, { values: { a: ['a', 'add'], d: ['d', 'delete'], M: ['M', 'members'] } })
    const group = a.rest[0]
    const g = group ? ctx.sys.groups.get(group) : undefined
    if (!g) {
      ctx.err(`gpasswd: group '${group}' does not exist in /etc/group\n`)
      return 3
    }
    if (a.values.has('a')) {
      const u = a.values.get('a')!
      if (!ctx.sys.users.has(u)) {
        ctx.err(`gpasswd: user '${u}' does not exist\n`)
        return 3
      }
      ctx.sys.addMember(group, u)
      ctx.out(`Adding user ${u} to group ${group}\n`)
    } else if (a.values.has('d')) {
      const u = a.values.get('d')!
      if (!g.members.includes(u)) {
        ctx.err(`gpasswd: user '${u}' is not a member of '${group}'\n`)
        return 3
      }
      g.members = g.members.filter((m) => m !== u)
      ctx.out(`Removing user ${u} from group ${group}\n`)
    } else if (a.values.has('M')) {
      g.members = a.values.get('M')!.split(',').filter(Boolean)
    }
    ctx.sys.syncAccountFiles()
    return 0
  },
})

register('passwd', {
  usage: 'passwd [options] [LOGIN]',
  summary: '  -l  lock  -u  unlock  -S  status  -e  expire (force change at next login)  -d  delete password',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { l: ['l', 'lock'], u: ['u', 'unlock'], S: ['S', 'status'], e: ['e', 'expire'], d: ['d', 'delete'], stdin: ['stdin'] } })
    const name = a.rest[0] ?? ctx.sh.user
    if (name !== ctx.sh.user && ctx.sh.user !== 'root') {
      ctx.err('passwd: Only root can specify a user name.\n')
      return 1
    }
    const user = ctx.sys.users.get(name)
    if (!user) {
      ctx.err(`passwd: user '${name}' does not exist\n`)
      return 1
    }
    if (a.flags.has('S')) {
      const st = user.locked ? 'LK' : user.hasPassword ? 'PS' : 'NP'
      ctx.out(`${name} ${st} ${new Date(user.lastChange * 86_400_000).toISOString().slice(0, 10)} ${user.minDays} ${user.maxDays} ${user.warnDays} -1 (${st === 'LK' ? 'Password locked.' : st === 'PS' ? 'Password set, SHA512 crypt.' : 'Empty password.'})\n`)
      return 0
    }
    if ((a.flags.has('l') || a.flags.has('u') || a.flags.has('e') || a.flags.has('d')) && ctx.sh.user !== 'root') {
      ctx.err('passwd: Only root can do that.\n')
      return 1
    }
    if (a.flags.has('l')) {
      user.locked = true
      ctx.out(`Locking password for user ${name}.\npasswd: Success\n`)
    } else if (a.flags.has('u')) {
      user.locked = false
      ctx.out(`Unlocking password for user ${name}.\npasswd: Success\n`)
    } else if (a.flags.has('e')) {
      user.lastChange = 0
      ctx.out(`Expiring password for user ${name}.\npasswd: Success\n`)
    } else if (a.flags.has('d')) {
      user.hasPassword = false
      user.locked = false
      ctx.out(`Removing password for user ${name}.\npasswd: Success\n`)
    } else {
      user.hasPassword = true
      user.locked = false
      user.lastChange = Math.floor(Date.now() / 86_400_000)
      ctx.out(`Changing password for user ${name}.\nNew password: \nRetype new password: \npasswd: all authentication tokens updated successfully.\n`)
      ctx.err('[simulador] En un servidor real passwd pide escribir la contraseña dos veces (sin mostrarla en pantalla).\n')
    }
    ctx.sys.syncAccountFiles()
    return 0
  },
})

register('chage', {
  usage: 'chage [options] LOGIN',
  summary: '  -l  list  -M MAX_DAYS  -m MIN_DAYS  -W WARN_DAYS  -E EXPIRE_DATE  -d LAST_DAY',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { l: ['l', 'list'] }, values: { M: ['M', 'maxdays'], m: ['m', 'mindays'], W: ['W', 'warndays'], E: ['E', 'expiredate'], d: ['d', 'lastday'], I: ['I', 'inactive'] } })
    const name = a.rest[0]
    const user = name ? ctx.sys.users.get(name) : undefined
    if (!user) {
      ctx.err(name ? `chage: user '${name}' does not exist in /etc/passwd\n` : 'Usage: chage [options] LOGIN\n')
      return 1
    }
    if (a.flags.has('l')) {
      if (ctx.sh.user !== 'root' && ctx.sh.user !== name) {
        ctx.err('chage: Permission denied.\n')
        return 1
      }
      const fmt = (days: number) => new Date(days * 86_400_000).toLocaleDateString('en', { month: 'short', day: '2-digit', year: 'numeric' })
      ctx.out(
        [
          `Last password change\t\t\t\t\t: ${user.lastChange === 0 ? 'password must be changed' : fmt(user.lastChange)}`,
          `Password expires\t\t\t\t\t: ${user.lastChange === 0 ? 'password must be changed' : user.maxDays >= 99999 ? 'never' : fmt(user.lastChange + user.maxDays)}`,
          `Password inactive\t\t\t\t\t: ${user.lastChange === 0 ? 'password must be changed' : 'never'}`,
          `Account expires\t\t\t\t\t\t: ${user.expire ? new Date(user.expire).toLocaleDateString('en', { month: 'short', day: '2-digit', year: 'numeric' }) : 'never'}`,
          `Minimum number of days between password change\t\t: ${user.minDays}`,
          `Maximum number of days between password change\t\t: ${user.maxDays}`,
          `Number of days of warning before password expires\t: ${user.warnDays}`,
        ].join('\n') + '\n',
      )
      return 0
    }
    if (needRoot(ctx, 'chage: Permission denied.\n')) return 1
    if (a.values.has('M')) user.maxDays = Number(a.values.get('M'))
    if (a.values.has('m')) user.minDays = Number(a.values.get('m'))
    if (a.values.has('W')) user.warnDays = Number(a.values.get('W'))
    if (a.values.has('E')) user.expire = a.values.get('E') === '-1' ? '' : a.values.get('E')!
    if (a.values.has('d')) {
      const v = a.values.get('d')!
      user.lastChange = /^\d{4}-\d{2}-\d{2}$/.test(v) ? Math.floor(Date.parse(v) / 86_400_000) : Number(v)
    }
    ctx.sys.syncAccountFiles()
    return 0
  },
})

/** Reglas de sudo: se leen de /etc/sudoers y /etc/sudoers.d/*. */
export function sudoRules(ctx: CommandContext): string[] {
  const files = ['/etc/sudoers']
  try {
    for (const f of ctx.sys.vfs.readdir('/etc/sudoers.d', ROOT_CRED)) if (!f.includes('.') && !f.endsWith('~')) files.push(`/etc/sudoers.d/${f}`)
  } catch {
    // sin sudoers.d
  }
  const rules: string[] = []
  for (const f of files) {
    try {
      for (const line of ctx.sys.vfs.readFile(f, ROOT_CRED).split('\n')) {
        const l = line.trim()
        if (!l || l.startsWith('#') || l.startsWith('@') || l.startsWith('Defaults') || /_Alias\s/.test(l)) continue
        rules.push(l)
      }
    } catch {
      // archivo ilegible
    }
  }
  return rules
}

/** Verifica la sintaxis de un archivo sudoers. Devuelve null si está bien o el número de línea con error. */
export function checkSudoers(text: string): number | null {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim()
    if (!l || /^#(?!include)/.test(l) || /^[#@]include(dir)?\s+\S+/.test(l) || l.startsWith('Defaults')) continue
    if (/^(User|Runas|Host|Cmnd)_Alias\s+[A-Z][A-Z0-9_]*\s*=\s*.+$/.test(l)) continue
    const rule = /^(%?[\w.$-]+|ALL|[A-Z][A-Z0-9_]*)(\s*,\s*(%?[\w.$-]+))*\s+(ALL|[\w.-]+)\s*=\s*(\([^)]*\)\s*)?((NO)?PASSWD:\s*)?(ALL|\/\S+(\s+[^,]*)?|[A-Z][A-Z0-9_]*)(\s*,\s*(ALL|\/\S+(\s+[^,]*)?|[A-Z][A-Z0-9_]*))*$/
    if (!rule.test(l)) return i + 1
  }
  return null
}

function sudoAllowed(ctx: CommandContext, user: string, command: string[]): 'ok' | 'noentry' | 'denied' {
  if (user === 'root') return 'ok'
  const groups = ctx.sys.groupsOf(user)
  let hasEntry = false
  for (const rule of sudoRules(ctx)) {
    const m = /^(\S+)\s+\S+\s*=\s*(\([^)]*\)\s*)?((NO)?PASSWD:\s*)?(.+)$/.exec(rule)
    if (!m) continue
    const who = m[1].split(',')
    const applies = who.some((w) => w === user || w === 'ALL' || (w.startsWith('%') && groups.includes(w.slice(1))))
    if (!applies) continue
    hasEntry = true
    const cmds = m[5].split(',').map((c) => c.trim())
    if (cmds.includes('ALL')) return 'ok'
    const def = command[0]
    const full = def.startsWith('/') ? def : `${defPath(def)}/${def}`
    const invoked = [full, ...command.slice(1)].join(' ')
    if (cmds.some((c) => (c.includes(' ') ? invoked === c : invoked === c || invoked.startsWith(c + ' ')))) return 'ok'
  }
  return hasEntry ? 'denied' : 'noentry'
}

const SBIN = new Set(['useradd', 'usermod', 'userdel', 'groupadd', 'groupdel', 'visudo', 'adduser', 'ip', 'ss', 'nft', 'iptables', 'fdisk', 'mkfs', 'lvcreate', 'reboot', 'shutdown'])
function defPath(cmd: string) {
  return SBIN.has(cmd) ? '/usr/sbin' : '/usr/bin'
}

register('sudo', {
  usage: 'sudo [-u user] [-i | -s] [command [arg ...]]',
  summary: '  -i  login shell as root\n  -s  shell as root\n  -u USER  run as USER\n  -l  list allowed commands',
  async run(ctx) {
    const args = [...ctx.args]
    let target = 'root'
    let listUser: string | undefined
    let mode: 'cmd' | 'login' | 'shell' | 'list' = 'cmd'
    while (args.length && args[0].startsWith('-')) {
      const o = args.shift()!
      if (o === '-u') target = args.shift() ?? 'root'
      else if (o === '-U') listUser = args.shift()
      else if (o === '-i') mode = 'login'
      else if (o === '-s') mode = 'shell'
      else if (o === '-l') mode = 'list'
      else if (o === '--') break
    }
    let user = ctx.sh.user
    if (mode === 'list') {
      if (listUser) {
        if (user !== 'root' && sudoAllowed(ctx, user, ['ALL']) !== 'ok') {
          ctx.err(`Sorry, user ${user} is not allowed to list the privileges of ${listUser}.\n`)
          return 1
        }
        if (!ctx.sys.users.has(listUser)) {
          ctx.err(`sudo: unknown user ${listUser}\n`)
          return 1
        }
        user = listUser
      }
      if (sudoAllowed(ctx, user, ['true']) === 'noentry' && user !== 'root') {
        ctx.err(listUser ? `User ${user} is not allowed to run sudo on ${ctx.sys.hostname}.\n` : `Sorry, user ${user} may not run sudo on ${ctx.sys.hostname}.\n`)
        return listUser ? 0 : 1
      }
      const groups = ctx.sys.groupsOf(user)
      ctx.out(`User ${user} may run the following commands on ${ctx.sys.hostname}:\n`)
      for (const r of sudoRules(ctx)) {
        const who = r.split(/\s+/)[0].split(',')
        if (who.some((w) => w === user || w === 'ALL' || (w.startsWith('%') && groups.includes(w.slice(1))))) {
          ctx.out(`    ${r.replace(/^\S+\s+\S+\s*=\s*/, '')}\n`)
        }
      }
      return 0
    }
    if (!ctx.sys.users.has(target)) {
      ctx.err(`sudo: unknown user ${target}\nsudo: error initializing audit plugin sudoers_audit\n`)
      return 1
    }
    const shellLike = mode !== 'cmd' || args[0] === 'bash'
    const command = shellLike ? ['/bin/bash'] : args
    if (!command.length) {
      ctx.err('usage: sudo -h | -K | -k | -V\nusage: sudo [-u user] [-i | -s] [command [arg ...]]\n')
      return 1
    }
    const verdict = sudoAllowed(ctx, user, command)
    if (verdict !== 'ok') {
      if (verdict === 'noentry') {
        ctx.err(`${user} is not in the sudoers file.\n`)
        logAuth(ctx, `${user} : user NOT in sudoers ; TTY=pts/0 ; PWD=${ctx.sh.cwd} ; USER=${target} ; COMMAND=${command.join(' ')}`)
      } else {
        ctx.err(`Sorry, user ${user} is not allowed to execute '${command[0].startsWith('/') ? '' : defPath(command[0]) + '/'}${command.join(' ')}' as ${target} on ${ctx.sys.hostname}.\n`)
        logAuth(ctx, `${user} : command not allowed ; TTY=pts/0 ; PWD=${ctx.sh.cwd} ; USER=${target} ; COMMAND=${command[0].startsWith('/') ? '' : defPath(command[0]) + '/'}${command.join(' ')}`)
      }
      return 1
    }
    logAuth(ctx, `${user} : TTY=pts/0 ; PWD=${ctx.sh.cwd} ; USER=${target} ; COMMAND=${command[0].startsWith('/') ? '' : defPath(command[0]) + '/'}${command.join(' ')}`)
    if (args[0] === 'su' && mode === 'cmd' && !args.includes('-c') && !args.includes('--command')) {
      // sudo su [-] [usuario]: abre una sesión como ese usuario (por defecto root).
      const suArgs = args.slice(1)
      const suTarget = suArgs.find((a) => !a.startsWith('-')) ?? 'root'
      if (!ctx.sys.users.has(suTarget)) {
        ctx.err(`su: user ${suTarget} does not exist or the user entry does not contain all the required fields\n`)
        return 1
      }
      if (/nologin$/.test(ctx.sys.users.get(suTarget)!.shell)) {
        ctx.out('This account is currently not available.\n')
        return 1
      }
      ctx.sh.pushUser(suTarget, suArgs.some((a) => a === '-' || a === '-l' || a === '--login'))
      return 0
    }
    if (shellLike) {
      ctx.sh.pushUser(target, mode === 'login')
      return 0
    }
    // sudo usa la unión de la umask del usuario y 0022: lo que se crea con sudo no queda escribible por el grupo.
    const savedUmask = ctx.sh.umask
    ctx.sh.umask = savedUmask | 0o022
    // sudo busca los comandos en secure_path (de /etc/sudoers), no en el PATH del usuario.
    const savedPath = ctx.sh.vars.get('PATH')
    let securePath: string | undefined
    try {
      securePath = /^\s*Defaults\s+secure_path\s*=\s*"?([^"\n]+)"?/m.exec(ctx.sys.vfs.readFile('/etc/sudoers', ROOT_CRED))?.[1]?.trim()
    } catch {
      // sin sudoers
    }
    try {
      if (securePath) ctx.sh.vars.set('PATH', securePath)
      const name0 = command[0]
      if (!name0.includes('/') && !ctx.sh.findInPath(name0) && !(COMMANDS.has(name0) && ctx.sys.isCommandAvailable(name0, (c) => commandPackage(ctx.sys.distro, c, ctx.sys.installed)))) {
        ctx.err(`sudo: ${name0}: command not found\n`)
        return 1
      }
      return await ctx.sh.asUser(target, () => ctx.sh.invoke(command, { stdin: ctx.stdin, out: ctx.out, err: ctx.err, isTTY: ctx.isTTY }))
    } finally {
      ctx.sh.umask = savedUmask
      if (savedPath !== undefined) ctx.sh.vars.set('PATH', savedPath)
    }
  },
})

register('su', {
  usage: 'su [options] [-] [USER [argument...]]',
  async run(ctx) {
    const args = [...ctx.args]
    let login = false
    let cmd: string | undefined
    let shell: string | undefined
    // Las opciones pueden ir antes o después del usuario: su - marta -c 'comando'.
    const positional: string[] = []
    while (args.length) {
      const o = args.shift()!
      if (o === '-' || o === '-l' || o === '--login') login = true
      else if (o === '-c' || o === '--command') cmd = args.shift()
      else if (o === '-s' || o === '--shell') shell = args.shift()
      else positional.push(o)
    }
    const target = positional[0] ?? 'root'
    if (!ctx.sys.users.has(target)) {
      ctx.err(`su: user ${target} does not exist or the user entry does not contain all the required fields\n`)
      return 1
    }
    if (ctx.sh.user !== 'root') {
      ctx.out('Password: \n')
      ctx.err(`[simulador] su pide la contraseña de ${target}. En este simulador se usa sudo: sudo -i (root) o sudo su - ${target}.\n`)
      return 1
    }
    // Las cuentas de servicio tienen nologin como shell: no se puede iniciar sesión con ellas.
    if (/nologin$/.test(shell ?? ctx.sys.users.get(target)!.shell)) {
      ctx.out('This account is currently not available.\n')
      return 1
    }
    if (cmd) {
      // su - abre una sesión de inicio: la umask es la de esa cuenta (002 para usuarios, 022 para root).
      const savedUmask = ctx.sh.umask
      if (login) ctx.sh.umask = target === 'root' ? 0o022 : 0o002
      try {
        return await ctx.sh.asUser(target, async () => {
          const res = await ctx.sh.captureCommand(cmd!)
          ctx.out(res)
          return ctx.sh.lastExit
        })
      } finally {
        ctx.sh.umask = savedUmask
      }
    }
    ctx.sh.pushUser(target, login)
    return 0
  },
})

register('visudo', {
  usage: 'visudo [-c] [-f sudoers]',
  path: '/usr/sbin',
  run(ctx) {
    if (needRoot(ctx, 'visudo: /etc/sudoers: Permission denied\n')) return 1
    const a = parseArgs(ctx.args, { flags: { c: ['c', 'check'] }, values: { f: ['f', 'file'] } })
    const file = a.values.get('f') ?? '/etc/sudoers'
    if (a.flags.has('c')) {
      const files = a.values.has('f') ? [file] : ['/etc/sudoers', ...ctx.sys.vfs.readdir('/etc/sudoers.d', ROOT_CRED).map((f) => `/etc/sudoers.d/${f}`)]
      let code = 0
      for (const f of files) {
        try {
          const bad = checkSudoers(ctx.sys.vfs.readFile(ctx.sh.resolve(f), ROOT_CRED))
          if (bad) {
            ctx.err(`${f}:${bad}:1: syntax error\n`)
            code = 1
          } else ctx.out(`${f}: parsed OK\n`)
        } catch {
          ctx.err(`visudo: unable to open ${f}: No such file or directory\n`)
          code = 1
        }
      }
      return code
    }
    const abs = ctx.sh.resolve(file)
    const content = ctx.sys.vfs.exists(abs) ? ctx.sys.vfs.readFile(abs, ROOT_CRED) : ''
    ctx.sh.pendingEditor = { path: abs, content, editor: 'visudo' }
    return 0
  },
})

register('getent', {
  usage: 'getent database [key ...]',
  run(ctx) {
    const [db, key] = ctx.args
    const file = db === 'passwd' ? '/etc/passwd' : db === 'group' ? '/etc/group' : db === 'hosts' ? '/etc/hosts' : db === 'shadow' ? '/etc/shadow' : null
    if (!file) {
      ctx.err(`Unknown database: ${db}\n`)
      return 1
    }
    // Sin permiso para leer /etc/shadow, getent no muestra nada (como en Linux).
    if (db === 'shadow' && ctx.sh.cred.uid !== 0) return 2
    const ls = ctx.sys.vfs.readFile(file, ROOT_CRED).split('\n').filter(Boolean)
    const sel = key ? ls.filter((l) => (db === 'hosts' ? l.split(/\s+/).includes(key) : l.split(':')[0] === key)) : ls
    // hosts: primero /etc/hosts y después el DNS (lo que dice /etc/nsswitch.conf).
    if (db === 'hosts' && key && !sel.length) {
      // En un contenedor, el DNS interno de Docker (127.0.0.11) conoce a los demás contenedores.
      const inner = ctx.sys.containerDns?.(key)
      if (inner) {
        ctx.out(`${inner.padEnd(15)} ${key}\n`)
        return 0
      }
      const ip = ctx.sys.dns.length ? ctx.sys.dnsRecords[key] : undefined
      if (ip && ctx.sys.isReachable(ctx.sys.dns[0])) {
        ctx.out(`${ip.padEnd(15)} ${key}\n`)
        return 0
      }
    }
    if (!sel.length) return 2
    ctx.out(sel.join('\n') + '\n')
    return 0
  },
})

register(['who', 'w'], {
  usage: 'who',
  run(ctx) {
    const login = new Date(Date.now() - 25 * 60_000)
    const t = `${login.toISOString().slice(0, 10)} ${login.toTimeString().slice(0, 5)}`
    if (ctx.name === 'w') {
      ctx.out(` ${new Date().toTimeString().slice(0, 8)} up 3 days,  4:02,  1 user,  load average: ${metrics(ctx.sys).load.map((x) => x.toFixed(2)).join(', ')}\nUSER     TTY      FROM             LOGIN@   IDLE   JCPU   PCPU WHAT\n${ctx.sh.user.padEnd(8)} pts/0    192.168.1.50     ${login.toTimeString().slice(0, 5)}    0.00s  0.04s  0.00s w\n`)
    } else ctx.out(`${ctx.sh.user.padEnd(8)} pts/0        ${t} (192.168.1.50)\n`)
    return 0
  },
})

// "test" también existe como comando externo en /usr/bin.
register('test', { usage: 'test EXPRESSION', run: (ctx) => BUILTINS.test(ctx.sh, ctx.args, { stdin: ctx.stdin, out: ctx.out, err: ctx.err, isTTY: ctx.isTTY }) })

register('faillock', {
  usage: 'faillock [--user username] [--reset]',
  path: '/usr/sbin',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { reset: ['reset'] }, values: { user: ['user'], dir: ['dir'] } })
    const target = a.values.get('user')
    if (a.flags.has('reset')) {
      if (ctx.sh.cred.uid !== 0) {
        ctx.err(`faillock: Error resetting the tally for ${target ?? ctx.sh.user}: Permission denied\n`)
        return 3
      }
      if (target) ctx.sys.faillock.delete(target)
      else ctx.sys.faillock.clear()
      return 0
    }
    const users = target ? [target] : ctx.sh.cred.uid === 0 ? [...ctx.sys.users.keys()] : [ctx.sh.user]
    for (const u of users) {
      if (!ctx.sys.users.has(u)) continue
      const records = ctx.sys.faillock.get(u) ?? []
      if (!target && !records.length && ctx.sh.cred.uid === 0) continue
      ctx.out(`${u}:\nWhen                Type  Source                                           Valid\n`)
      for (const r of records) {
        const d = new Date(r.when)
        const when = `${d.toISOString().slice(0, 10)} ${d.toTimeString().slice(0, 8)}`
        ctx.out(`${when} RHOST ${r.source.padEnd(48)} V\n`)
      }
    }
    return 0
  },
})

register('authselect', {
  usage: 'authselect COMMAND [ARGS]',
  path: '/usr/bin',
  run(ctx) {
    if (ctx.sys.distro !== 'rocky') {
      ctx.err('bash: authselect: command not found\n')
      return 127
    }
    const [cmd, feature] = ctx.args
    const features = ctx.sys.authselectFeatures
    if (cmd === 'current') {
      ctx.out(`Profile ID: local\nEnabled features:${features.size ? '\n' + [...features].map((f) => `- ${f}`).join('\n') : ' None'}\n`)
      return 0
    }
    if (cmd === 'enable-feature' || cmd === 'disable-feature') {
      if (ctx.sh.cred.uid !== 0) {
        ctx.err('[error] Unable to write configuration [13]: Permission denied\n')
        return 1
      }
      if (feature !== 'with-faillock' && feature !== 'with-mkhomedir' && feature !== 'with-pamaccess') {
        ctx.err(`[error] Unknown profile feature [${feature}]\n`)
        return 1
      }
      if (cmd === 'enable-feature') features.add(feature)
      else features.delete(feature)
      const content = systemAuth(features.has('with-faillock'))
      for (const f of ['system-auth', 'password-auth']) ctx.sys.vfs.writeFile(`/etc/authselect/${f}`, content, ROOT_CRED)
      return 0
    }
    if (cmd === 'list-features') {
      ctx.out('with-faillock\nwith-mkhomedir\nwith-pamaccess\nwith-silent-lastlog\nwith-sudo\n')
      return 0
    }
    ctx.err(`Usage: authselect [COMMAND] [OPTIONS]\nCommands: current, enable-feature, disable-feature, list-features\n`)
    return 1
  },
})
