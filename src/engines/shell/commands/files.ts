import { VIRTUAL_MOUNTS } from '../storage'
import { parseArgs } from '../args'
import { register, type CommandContext } from '../shell'
import { aclUnion, basename, FsError, modeString, normalizePath, octal, type DefaultAcl, type Inode, ROOT_CRED } from '../vfs'
import { applyChmod, COLOR, fsErr, humanSize, lines, lsDate, readInputs, sizeOf, diskSizeOf } from './util'

function colorName(name: string, node: Inode, tty: boolean): string {
  if (!tty) return name
  if (node.type === 'dir') return (node.mode & 0o1002) === 0o1002 ? `${COLOR.sticky}${name}${COLOR.reset}` : `${COLOR.dir}${name}${COLOR.reset}`
  if (node.type === 'symlink') return `${COLOR.link}${name}${COLOR.reset}`
  if (node.mode & 0o111) return `${COLOR.exec}${name}${COLOR.reset}`
  return name
}

register('ls', {
  usage: 'ls [OPTION]... [FILE]...',
  summary: 'List information about the FILEs (the current directory by default).\n  -a, --all  -A  -l  -h  -d  -R  -r  -t  -S  -i  -1  -F',
  run(ctx) {
    const a = parseArgs(ctx.args, {
      flags: { all: ['a', 'all'], almost: ['A', 'almost-all'], long: ['l'], human: ['h', 'human-readable'], dir: ['d', 'directory'], recursive: ['R', 'recursive'], reverse: ['r', 'reverse'], time: ['t'], size: ['S'], inode: ['i', 'inode'], numeric: ['n', 'numeric-uid-gid'], one: ['1'], classify: ['F', 'classify'], color: ['color'], columns: ['C'] },
    })
    if (a.unknown) {
      ctx.err(`ls: invalid option -- '${a.unknown.replace(/^-+/, '')}'\nTry 'ls --help' for more information.\n`)
      return 2
    }
    const { vfs } = ctx.sys
    const cred = ctx.sh.cred
    const f = a.flags
    if (f.has('numeric')) f.add('long')
    const targets = a.rest.length ? a.rest : ['.']
    let code = 0
    const files: { name: string; node: Inode; abs: string }[] = []
    const dirs: { name: string; abs: string }[] = []
    for (const t of targets) {
      const abs = ctx.sh.resolve(t)
      try {
        const own = vfs.stat(abs, cred, false)
        const node = own.type === 'symlink' && f.has('long') ? own : vfs.stat(abs, cred)
        if (node.type === 'dir' && !f.has('dir')) dirs.push({ name: t, abs })
        else files.push({ name: t, node: f.has('long') ? own : node, abs })
      } catch (e) {
        if (e instanceof FsError) {
          ctx.err(`ls: cannot access '${t}': ${e.message}\n`)
          code = 2
        } else throw e
      }
    }

    const sortEntries = (list: { name: string; node: Inode }[]) => {
      list.sort((x, y) => x.name.replace(/^\./, '').localeCompare(y.name.replace(/^\./, ''), 'en', { sensitivity: 'base' }))
      if (f.has('time')) list.sort((x, y) => y.node.mtime - x.node.mtime)
      if (f.has('size')) list.sort((x, y) => sizeOf(y.node) - sizeOf(x.node))
      if (f.has('reverse')) list.reverse()
      return list
    }

    const render = (list: { name: string; node: Inode; abs?: string }[], showTotal: boolean) => {
      if (f.has('long')) {
        if (showTotal) ctx.out(`total ${list.reduce((s, e) => s + Math.ceil(sizeOf(e.node) / 4096) * 4, 0)}\n`)
        const rows = list.map((e) => {
          const size = e.node.blockDev ? `${e.node.blockDev[0]}, ${e.node.blockDev[1]}` : f.has('human') ? humanSize(sizeOf(e.node)) : String(sizeOf(e.node))
          const target = e.node.type === 'symlink' ? ` -> ${e.node.data}` : ''
          return {
            ino: String(e.node.ino),
            perm: modeString(e.node) + (e.node.acl || e.node.defaultAcl ? '+' : ctx.sys.distro === 'rocky' ? '.' : ''),
            links: String(e.node.nlink),
            user: f.has('numeric') ? String(e.node.uid) : ctx.sys.userName(e.node.uid),
            group: f.has('numeric') ? String(e.node.gid) : ctx.sys.groupName(e.node.gid),
            size,
            date: lsDate(e.node.mtime),
            name: colorName(e.name, e.node, ctx.isTTY) + target + (f.has('classify') && e.node.type === 'dir' ? '/' : ''),
          }
        })
        const w = (k: keyof (typeof rows)[number]) => Math.max(...rows.map((r) => r[k].length))
        for (const r of rows) {
          ctx.out(
            `${f.has('inode') ? r.ino.padStart(w('ino')) + ' ' : ''}${r.perm} ${r.links.padStart(w('links'))} ${r.user.padEnd(w('user'))} ${r.group.padEnd(w('group'))} ${r.size.padStart(w('size'))} ${r.date} ${r.name}\n`,
          )
        }
      } else {
        const names = list.map((e) => (f.has('inode') ? `${e.node.ino} ` : '') + colorName(e.name, e.node, ctx.isTTY) + (f.has('classify') ? (e.node.type === 'dir' ? '/' : e.node.mode & 0o111 && e.node.type === 'file' ? '*' : '') : ''))
        if (names.length) ctx.out((f.has('one') || !ctx.isTTY ? names.join('\n') : names.join('  ')) + '\n')
      }
    }

    if (files.length) render(sortEntries(files), false)
    const listDir = (d: { name: string; abs: string }, header: boolean) => {
      let names: string[]
      try {
        names = vfs.readdir(d.abs, cred)
      } catch (e) {
        if (e instanceof FsError) {
          ctx.err(`ls: cannot open directory '${d.name}': ${e.message}\n`)
          code = 2
          return
        }
        throw e
      }
      if (header) ctx.out(`${d.name}:\n`)
      let entries = names
        .filter((n) => f.has('all') || f.has('almost') || !n.startsWith('.'))
        .map((n) => {
          const abs = d.abs === '/' ? `/${n}` : `${d.abs}/${n}`
          let node: Inode
          try {
            node = vfs.stat(abs, cred, false)
          } catch {
            node = vfs.get(vfs.get(vfs.resolve(d.abs, cred)).entries!.get(n)!)
          }
          return { name: n, node, abs }
        })
      if (f.has('all')) {
        const self = vfs.stat(d.abs, cred)
        const parent = vfs.stat(normalizePath(`${d.abs}/..`), cred)
        entries = [{ name: '.', node: self, abs: d.abs }, { name: '..', node: parent, abs: d.abs }, ...entries]
      }
      render(sortEntries(entries), true)
      if (f.has('recursive')) {
        for (const e of entries) {
          if (e.node.type === 'dir' && e.name !== '.' && e.name !== '..') {
            ctx.out('\n')
            listDir({ name: d.name === '.' ? `./${e.name}` : `${d.name.replace(/\/$/, '')}/${e.name}`, abs: e.abs }, true)
          }
        }
      }
    }
    dirs.forEach((d, i) => {
      if (i > 0 || files.length) ctx.out('\n')
      listDir(d, targets.length > 1 || f.has('recursive'))
    })
    return code
  },
})

register('mkdir', {
  usage: 'mkdir [OPTION]... DIRECTORY...',
  summary: '  -p, --parents   no error if existing, make parent directories as needed\n  -m, --mode=MODE set file mode\n  -v, --verbose',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { parents: ['p', 'parents'], verbose: ['v', 'verbose'] }, values: { mode: ['m', 'mode'] } })
    if (!a.rest.length) {
      ctx.err("mkdir: missing operand\nTry 'mkdir --help' for more information.\n")
      return 1
    }
    let code = 0
    const mode = a.values.has('mode') ? applyChmod(a.values.get('mode')!, 0o777 & ~ctx.sh.umask, true) ?? 0o755 : 0o777 & ~ctx.sh.umask
    for (const d of a.rest) {
      const abs = ctx.sh.resolve(d)
      try {
        if (a.flags.has('parents')) ctx.sys.vfs.mkdirp(abs, ctx.sh.cred, 0o777, ctx.sh.umask)
        else if (a.values.has('mode')) ctx.sys.vfs.mkdir(abs, ctx.sh.cred, mode)
        else ctx.sys.vfs.mkdir(abs, ctx.sh.cred, 0o777, ctx.sh.umask)
        if (a.values.has('mode')) ctx.sys.vfs.stat(abs, ctx.sh.cred).mode = mode | (ctx.sys.vfs.stat(abs, ctx.sh.cred).mode & 0o2000)
        if (a.flags.has('verbose')) ctx.out(`mkdir: created directory '${d}'\n`)
      } catch (e) {
        code = fsErr(ctx, e, 'cannot create directory', d)
      }
    }
    return code
  },
})

register('install', {
  usage: 'install [-d] [-D] [-m MODO] [-o DUEÑO] [-g GRUPO] ORIGEN... DESTINO',
  summary: '  -d  crea las carpetas  -D  crea las carpetas de arriba del destino  -m  permisos (por defecto 755)  -o/-g  dueño y grupo',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { dir: ['d', 'directory'], parents: ['D'], verbose: ['v', 'verbose'] }, values: { mode: ['m', 'mode'], owner: ['o', 'owner'], group: ['g', 'group'] } })
    const mode = a.values.has('mode') ? (applyChmod(a.values.get('mode')!, 0o755, true) ?? 0o755) : 0o755
    const owner = a.values.get('owner')
    const group = a.values.get('group')
    const v = ctx.sys.vfs
    const meta = (abs: string) => {
      const node = v.stat(abs, ctx.sh.cred)
      node.mode = mode
      if (owner || group) {
        const uid = owner ? (ctx.sys.users.get(owner)?.uid ?? Number(owner)) : node.uid
        const gid = group ? (ctx.sys.groups.get(group)?.gid ?? Number(group)) : node.gid
        v.chown(abs, uid, gid, ctx.sh.cred)
      }
    }
    if (!a.rest.length) {
      ctx.err("install: missing file operand\nTry 'install --help' for more information.\n")
      return 1
    }
    let code = 0
    if (a.flags.has('dir')) {
      for (const d of a.rest) {
        const abs = ctx.sh.resolve(d)
        try {
          v.mkdirp(abs, ctx.sh.cred, 0o755)
          meta(abs)
          if (a.flags.has('verbose')) ctx.out(`install: creating directory '${d}'\n`)
        } catch (e) {
          code = fsErr(ctx, e, 'cannot create directory', d)
        }
      }
      return code
    }
    if (a.rest.length < 2) {
      ctx.err(`install: missing destination file operand after '${a.rest[0]}'\nTry 'install --help' for more information.\n`)
      return 1
    }
    const dest = ctx.sh.resolve(a.rest[a.rest.length - 1])
    const srcs = a.rest.slice(0, -1)
    if (a.flags.has('parents')) v.mkdirp(dest.slice(0, dest.lastIndexOf('/')) || '/', ctx.sh.cred, 0o755)
    const destIsDir = v.exists(dest) && v.stat(dest, ctx.sh.cred).type === 'dir'
    if (srcs.length > 1 && !destIsDir) {
      ctx.err(`install: target '${a.rest[a.rest.length - 1]}' is not a directory\n`)
      return 1
    }
    for (const src of srcs) {
      const from = ctx.sh.resolve(src)
      const to = destIsDir ? `${dest}/${basename(from)}` : dest
      try {
        v.writeFile(to, v.readFile(from, ctx.sh.cred), ctx.sh.cred)
        meta(to)
        if (a.flags.has('verbose')) ctx.out(`'${src}' -> '${to}'\n`)
      } catch (e) {
        code = fsErr(ctx, e, 'cannot install', src)
      }
    }
    return code
  },
})

register('rmdir', {
  usage: 'rmdir [OPTION]... DIRECTORY...',
  run(ctx) {
    let code = 0
    for (const d of ctx.args.filter((x) => !x.startsWith('-'))) {
      try {
        ctx.sys.vfs.rmdir(ctx.sh.resolve(d), ctx.sh.cred)
      } catch (e) {
        code = fsErr(ctx, e, 'failed to remove', d)
      }
    }
    return code
  },
})

/**
 * Pregunta de confirmación (rm -i, cp -i, mv -i). Si no hay respuesta en la entrada, la terminal
 * simulada responde "y" y lo aclara, porque no puede quedarse esperando.
 */
export function askYes(ctx: CommandContext, question: string, noteShown: { v: boolean }): boolean {
  ctx.err(question)
  let answer = ctx.stdin.readLine()
  if (answer === null) {
    answer = 'y'
    ctx.err(noteShown.v ? 'y\n' : 'y\n[simulador] En un servidor real, el comando espera tu respuesta: y para seguir, n (o Enter) para cancelar.\n')
    noteShown.v = true
  } else ctx.err('\n')
  return /^y(es)?$/i.test(answer.trim())
}

/** Ruta final cuando el destino es una carpeta existente (cp y mv). */
function finalTarget(ctx: CommandContext, src: string, dest: string): string {
  const abs = ctx.sh.resolve(dest)
  const isDir = ctx.sys.vfs.exists(abs, ctx.sh.cred) && ctx.sys.vfs.stat(abs, ctx.sh.cred).type === 'dir'
  return isDir ? `${dest.replace(/\/+$/, '')}/${src.replace(/\/+$/, '').split('/').pop()}` : dest
}

/** Fechas de touch -d: "2026-01-15", "2026-01-15 10:30", "3 days ago", "yesterday". */
function parseTouchDate(text: string): number | undefined {
  const rel = /^(\d+)\s+(minute|hour|day|week)s?\s+ago$/i.exec(text.trim())
  if (rel) return Date.now() - Number(rel[1]) * { minute: 60e3, hour: 3600e3, day: 86400e3, week: 604800e3 }[rel[2].toLowerCase() as 'minute']
  if (/^yesterday$/i.test(text.trim())) return Date.now() - 86400e3
  const t = Date.parse(text.trim().replace(' ', 'T'))
  return Number.isNaN(t) ? undefined : t
}

register('touch', {
  usage: 'touch [OPTION]... FILE...',
  summary: '  -d, --date=STRING  use STRING instead of current time',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: {}, values: { date: ['d', 'date'] } })
    let when: number | undefined
    if (a.values.has('date')) {
      when = parseTouchDate(a.values.get('date')!)
      if (when === undefined) {
        ctx.err(`touch: invalid date format '${a.values.get('date')}'\n`)
        return 1
      }
    }
    const files = a.rest
    if (!files.length) {
      ctx.err("touch: missing file operand\nTry 'touch --help' for more information.\n")
      return 1
    }
    let code = 0
    for (const f of files) {
      const abs = ctx.sh.resolve(f)
      try {
        ctx.sys.vfs.touch(abs, ctx.sh.cred, ctx.sh.umask)
        if (when !== undefined) ctx.sys.vfs.stat(abs, ctx.sh.cred).mtime = when
      } catch (e) {
        code = fsErr(ctx, e, 'cannot touch', f)
      }
    }
    return code
  },
})

register('cp', {
  usage: 'cp [OPTION]... SOURCE... DEST',
  summary: '  -r, -R, --recursive  -a, --archive  -p  -v  -i',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { recursive: ['r', 'R', 'recursive'], archive: ['a', 'archive'], preserve: ['p'], verbose: ['v', 'verbose'], interactive: ['i'], force: ['f', 'force'] } })
    if (a.rest.length < 2) {
      ctx.err(a.rest.length ? `cp: missing destination file operand after '${a.rest[0]}'\n` : 'cp: missing file operand\n')
      return 1
    }
    const dest = a.rest[a.rest.length - 1]
    const sources = a.rest.slice(0, -1)
    const vfs = ctx.sys.vfs
    const destAbs = ctx.sh.resolve(dest)
    if (sources.length > 1 && !(vfs.exists(destAbs, ctx.sh.cred) && vfs.stat(destAbs, ctx.sh.cred).type === 'dir')) {
      ctx.err(`cp: target '${dest}': Not a directory\n`)
      return 1
    }
    let code = 0
    const note = { v: false }
    for (const s of sources) {
      const abs = ctx.sh.resolve(s)
      try {
        const node = vfs.stat(abs, ctx.sh.cred)
        const target = finalTarget(ctx, s, dest)
        if (a.flags.has('interactive') && node.type !== 'dir' && vfs.exists(ctx.sh.resolve(target), ctx.sh.cred) && !askYes(ctx, `cp: overwrite '${target}'? `, note)) continue
        if (node.type === 'dir' && !a.flags.has('recursive') && !a.flags.has('archive')) {
          ctx.err(`cp: -r not specified; omitting directory '${s}'\n`)
          code = 1
          continue
        }
        vfs.copy(abs, destAbs, ctx.sh.cred, { recursive: a.flags.has('recursive') || a.flags.has('archive'), preserve: a.flags.has('archive') || a.flags.has('preserve') })
        if (a.flags.has('verbose')) ctx.out(`'${s}' -> '${target}'\n`)
      } catch (e) {
        // El error puede ser del origen (no existe) o del destino (sin permiso para crear).
        if (e instanceof FsError && e.path !== abs && !e.path.startsWith(abs + '/')) {
          ctx.err(`cp: cannot create ${vfs.exists(abs) && vfs.stat(abs, ROOT_CRED).type === 'dir' ? 'directory' : 'regular file'} '${finalTarget(ctx, s, dest)}': ${e.message}\n`)
          code = 1
        } else code = fsErr(ctx, e, 'cannot stat', s)
      }
    }
    return code
  },
})

register('mv', {
  usage: 'mv [OPTION]... SOURCE... DEST',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { verbose: ['v', 'verbose'], force: ['f', 'force'], interactive: ['i'] } })
    if (a.rest.length < 2) {
      ctx.err(a.rest.length ? `mv: missing destination file operand after '${a.rest[0]}'\n` : 'mv: missing file operand\n')
      return 1
    }
    const dest = a.rest[a.rest.length - 1]
    const destAbs = ctx.sh.resolve(dest)
    const destIsDir = ctx.sys.vfs.exists(destAbs, ctx.sh.cred) && ctx.sys.vfs.stat(destAbs, ctx.sh.cred).type === 'dir'
    if (a.rest.length > 2 && !destIsDir) {
      ctx.err(`mv: target '${dest}': Not a directory\n`)
      return 1
    }
    let code = 0
    const note = { v: false }
    for (const s of a.rest.slice(0, -1)) {
      try {
        const target = finalTarget(ctx, s, dest)
        if (a.flags.has('interactive') && ctx.sys.vfs.exists(ctx.sh.resolve(target), ctx.sh.cred) && !askYes(ctx, `mv: overwrite '${target}'? `, note)) continue
        ctx.sys.vfs.rename(ctx.sh.resolve(s), destAbs, ctx.sh.cred)
        if (a.flags.has('verbose')) ctx.out(`renamed '${s}' -> '${target}'\n`)
      } catch (e) {
        if (e instanceof FsError && e.code === 'ENOENT') {
          ctx.err(`mv: cannot stat '${s}': No such file or directory\n`)
          code = 1
        } else code = fsErr(ctx, e, `cannot move '${s}' to`, dest)
      }
    }
    return code
  },
})

register('rm', {
  usage: 'rm [OPTION]... [FILE]...',
  summary: '  -f, --force  -r, -R, --recursive  -v, --verbose  -d, --dir',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { force: ['f', 'force'], recursive: ['r', 'R', 'recursive'], verbose: ['v', 'verbose'], dir: ['d', 'dir'], interactive: ['i'] } })
    if (!a.rest.length) {
      if (a.flags.has('force')) return 0
      ctx.err("rm: missing operand\nTry 'rm --help' for more information.\n")
      return 1
    }
    let code = 0
    const note = { v: false }
    for (const f of a.rest) {
      const abs = ctx.sh.resolve(f)
      if (abs === '/' ) {
        ctx.err("rm: it is dangerous to operate recursively on '/'\nrm: use --no-preserve-root to override this failsafe\n")
        code = 1
        continue
      }
      try {
        const node = ctx.sys.vfs.stat(abs, ctx.sh.cred, false)
        if (a.flags.has('interactive') && !a.flags.has('force')) {
          const kind = node.type === 'dir' ? 'directory' : node.type === 'symlink' ? 'symbolic link' : node.data.length === 0 ? 'regular empty file' : 'regular file'
          if (!askYes(ctx, `rm: remove ${kind} '${f}'? `, note)) continue
        }
        if (node.type === 'dir') {
          if (a.flags.has('recursive')) ctx.sys.vfs.removeTree(abs, ctx.sh.cred)
          else if (a.flags.has('dir')) ctx.sys.vfs.rmdir(abs, ctx.sh.cred)
          else {
            ctx.err(`rm: cannot remove '${f}': Is a directory\n`)
            code = 1
            continue
          }
        } else ctx.sys.vfs.unlink(abs, ctx.sh.cred)
        if (a.flags.has('verbose')) ctx.out(`removed '${f}'\n`)
      } catch (e) {
        if (e instanceof FsError && e.code === 'ENOENT' && a.flags.has('force')) continue
        code = fsErr(ctx, e, 'cannot remove', f)
      }
    }
    return code
  },
})

register('ln', {
  usage: 'ln [OPTION]... TARGET LINK_NAME',
  summary: '  -s, --symbolic  -f, --force  -v',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { symbolic: ['s', 'symbolic'], force: ['f', 'force'], verbose: ['v'] } })
    if (a.rest.length < 1) {
      ctx.err('ln: missing file operand\n')
      return 1
    }
    const target = a.rest[0]
    let linkName = a.rest[1] ?? basename(target)
    const vfs = ctx.sys.vfs
    let abs = ctx.sh.resolve(linkName)
    if (vfs.exists(abs, ctx.sh.cred) && vfs.stat(abs, ctx.sh.cred).type === 'dir') {
      linkName = `${linkName}/${basename(target)}`
      abs = ctx.sh.resolve(linkName)
    }
    try {
      if (a.flags.has('force') && vfs.exists(abs, ctx.sh.cred, false)) vfs.unlink(abs, ctx.sh.cred)
      if (a.flags.has('symbolic')) vfs.symlink(target, abs, ctx.sh.cred)
      else vfs.link(ctx.sh.resolve(target), abs, ctx.sh.cred)
      return 0
    } catch (e) {
      if (e instanceof FsError && e.code === 'EEXIST') {
        ctx.err(`ln: failed to create ${a.flags.has('symbolic') ? 'symbolic' : 'hard'} link '${linkName}': File exists\n`)
        return 1
      }
      if (e instanceof FsError && e.code === 'EPERM') {
        ctx.err(`ln: ${target}: hard link not allowed for directory\n`)
        return 1
      }
      return fsErr(ctx, e, 'failed to access', target)
    }
  },
})

register('cat', {
  usage: 'cat [OPTION]... [FILE]...',
  summary: '  -n, --number  -A, --show-all',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { number: ['n', 'number'], all: ['A', 'show-all'], ends: ['E'] } })
    let code = 0
    const files = a.rest.length ? a.rest : ['-']
    let n = 1
    for (const f of files) {
      let data: string
      if (f === '-') data = ctx.stdin.readAll()
      else {
        try {
          data = ctx.sys.vfs.readFile(ctx.sh.resolve(f), ctx.sh.cred)
        } catch (e) {
          if (e instanceof FsError) {
            ctx.err(`cat: ${f}: ${e.message}\n`)
            code = 1
            continue
          }
          throw e
        }
      }
      if (a.flags.has('all') || a.flags.has('ends')) data = data.replace(/\r/g, '^M').replace(/\t/g, a.flags.has('all') ? '^I' : '\t').replace(/\n/g, '$\n')
      if (a.flags.has('number')) data = lines(data).map((l) => `${String(n++).padStart(6)}\t${l}\n`).join('')
      ctx.out(data)
    }
    return code
  },
})

function headTail(ctx: CommandContext, tail: boolean) {
  const args = ctx.args.map((x) => (/^-\d+$/.test(x) ? `-n${x.slice(1)}` : x))
  const a = parseArgs(args, { flags: { follow: ['f', 'follow'], F: ['F'], quiet: ['q'] }, values: { lines: ['n', 'lines'], bytes: ['c', 'bytes'] } })
  const n = Number((a.values.get('lines') ?? '10').replace(/^\+/, ''))
  const inputs = readInputs(ctx, a.rest)
  if (typeof inputs === 'number') return inputs
  inputs.forEach((inp, i) => {
    if (inputs.length > 1) ctx.out(`${i ? '\n' : ''}==> ${inp.name} <==\n`)
    if (a.values.has('bytes')) {
      const c = Number(a.values.get('bytes')!.replace(/^\+/, ''))
      ctx.out(tail ? inp.data.slice(Math.max(0, inp.data.length - c)) : inp.data.slice(0, c))
      return
    }
    const ls = lines(inp.data)
    const fromStart = tail && (a.values.get('lines') ?? '').startsWith('+')
    const sel = tail ? (fromStart ? ls.slice(n - 1) : ls.slice(Math.max(0, ls.length - n))) : ls.slice(0, n)
    if (sel.length) ctx.out(sel.join('\n') + '\n')
  })
  if (tail && (a.flags.has('follow') || a.flags.has('F'))) {
    ctx.err('[simulador] tail -f se queda esperando líneas nuevas; acá termina enseguida. En un servidor real se corta con Ctrl+C.\n')
  }
  return 0
}

register('head', { usage: 'head [OPTION]... [FILE]...', summary: '  -n, --lines=NUM  -c, --bytes=NUM', run: (ctx) => headTail(ctx, false) })
register('tail', { usage: 'tail [OPTION]... [FILE]...', summary: '  -n, --lines=NUM  -f, --follow', run: (ctx) => headTail(ctx, true) })

register(['less', 'more'], {
  usage: 'less [FILE]',
  run(ctx) {
    const inputs = readInputs(ctx, ctx.args.filter((a) => !a.startsWith('-') && !a.startsWith('+')))
    if (typeof inputs === 'number') return inputs
    for (const i of inputs) ctx.out(i.data)
    if (ctx.isTTY) ctx.err('[simulador] less muestra el archivo completo. En un servidor real se avanza con espacio, se busca con / y se sale con q.\n')
    return 0
  },
})

/** Tipo de archivo según sus primeros bytes ("número mágico"), como hace file en un sistema real. */
function magicType(data: string): string | undefined {
  if (data.startsWith('\x7fELF')) return 'ELF 64-bit LSB pie executable, x86-64, version 1 (SYSV), dynamically linked, interpreter /lib64/ld-linux-x86-64.so.2, stripped'
  if (data.startsWith('MZ')) return 'PE32+ executable (GUI) x86-64, for MS Windows'
  if (data.startsWith('%PDF-')) return `PDF document, version ${data.slice(5, 8)}`
  if (data.startsWith('\x89PNG\r\n\x1a\n')) return 'PNG image data, 1920 x 1080, 8-bit/color RGBA, non-interlaced'
  if (data.startsWith('\xff\xd8\xff')) return 'JPEG image data, JFIF standard 1.01'
  if (data.startsWith('PK\x03\x04')) return data.includes('word/') ? 'Microsoft Word 2007+' : data.includes('xl/') ? 'Microsoft Excel 2007+' : 'Zip archive data, at least v2.0 to extract'
  if (data.startsWith('\x1f\x8b')) return 'gzip compressed data, from Unix'
  return undefined
}

register('file', {
  usage: 'file FILE...',
  run(ctx) {
    let code = 0
    for (const f of ctx.args.filter((x) => !x.startsWith('-'))) {
      try {
        const node = ctx.sys.vfs.stat(ctx.sh.resolve(f), ctx.sh.cred, false)
        let kind: string
        if (node.type === 'dir') kind = 'directory'
        else if (node.type === 'symlink') kind = `symbolic link to ${node.data}`
        else if (!node.data) kind = 'empty'
        else if (magicType(node.data)) kind = magicType(node.data)!
        else if (node.data.startsWith('#!/bin/bash') || node.data.startsWith('#!/usr/bin/env bash')) kind = `Bourne-Again shell script, ASCII text executable${node.data.includes('\r\n') ? ', with CRLF line terminators' : ''}`
        else if (node.data.startsWith('#!/usr/bin/python3') || node.data.startsWith('#!/usr/bin/env python3')) kind = 'Python script, ASCII text executable'
        else if (node.data.startsWith('#!/bin/sh')) kind = 'POSIX shell script, ASCII text executable'
        else if (/^\s*<(!DOCTYPE )?html/i.test(node.data)) kind = 'HTML document, ASCII text'
        else if (node.data.startsWith('SIMDER1:')) kind = 'Certificate, Version=3'
        else if (node.data.startsWith('SIMP12_1:') || node.data.startsWith('SIMSIG1:') || node.data.startsWith('Salted__')) kind = node.data.startsWith('Salted__') ? "openssl enc'd data with salted password" : 'data'
        else if (/^-----BEGIN CERTIFICATE-----/.test(node.data)) kind = 'PEM certificate'
        else if (/^-----BEGIN CERTIFICATE REQUEST-----/.test(node.data)) kind = 'PEM certificate request'
        // eslint-disable-next-line no-control-regex
        else if (/[^\x00-\x7f]/.test(node.data)) kind = `Unicode text, UTF-8 text${node.data.includes('\r\n') ? ', with CRLF line terminators' : ''}`
        else kind = `ASCII text${node.data.includes('\r\n') ? ', with CRLF line terminators' : ''}`
        ctx.out(`${f}: ${kind}\n`)
      } catch (e) {
        if (e instanceof FsError) {
          ctx.out(`${f}: cannot open \`${f}' (${e.message})\n`)
          code = 1
        } else throw e
      }
    }
    return code
  },
})

register('stat', {
  usage: 'stat [OPTION]... FILE...',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { L: ['L'] }, values: { format: ['c', 'format'] } })
    let code = 0
    for (const f of a.rest) {
      try {
        const node = ctx.sys.vfs.stat(ctx.sh.resolve(f), ctx.sh.cred, a.flags.has('L'))
        const fmt = a.values.get('format')
        if (fmt) {
          ctx.out(
            fmt
              .replace(/%a/g, (node.mode & 0o7777).toString(8))
              .replace(/%A/g, modeString(node))
              .replace(/%U/g, ctx.sys.userName(node.uid))
              .replace(/%G/g, ctx.sys.groupName(node.gid))
              .replace(/%s/g, String(sizeOf(node)))
              .replace(/%n/g, f)
              .replace(/%i/g, String(node.ino))
              .replace(/%h/g, String(node.nlink))
              .replace(/%F/g, node.type === 'dir' ? 'directory' : node.type === 'symlink' ? 'symbolic link' : sizeOf(node) ? 'regular file' : 'regular empty file')
              .replace(/%y/g, new Date(node.mtime).toISOString().replace('T', ' ').replace('Z', '000000 +0000')) + '\n',
          )
          continue
        }
        const type = node.type === 'dir' ? 'directory' : node.type === 'symlink' ? 'symbolic link' : sizeOf(node) ? 'regular file' : 'regular empty file'
        const d = new Date(node.mtime).toISOString().replace('T', ' ').replace('Z', '000000 +0000')
        ctx.out(
          `  File: ${f}${node.type === 'symlink' ? ` -> ${node.data}` : ''}\n  Size: ${sizeOf(node)}\t\tBlocks: ${Math.ceil(sizeOf(node) / 512)}\tIO Block: 4096   ${type}\nDevice: 253,0\tInode: ${node.ino}\tLinks: ${node.nlink}\nAccess: (${octal(node.mode)}/${modeString(node)})  Uid: (${String(node.uid).padStart(5)}/${ctx.sys.userName(node.uid).padStart(8)})   Gid: (${String(node.gid).padStart(5)}/${ctx.sys.groupName(node.gid).padStart(8)})\nModify: ${d}\n`,
        )
      } catch (e) {
        code = fsErr(ctx, e, 'cannot stat', f)
      }
    }
    return code
  },
})

register('find', {
  usage: 'find [PATH...] [EXPRESSION]',
  summary: '  -name PATTERN  -iname  -type f|d|l  -user NAME  -group NAME  -perm MODE  -size [+-]N[kMG]  -mtime [+-]N  -maxdepth N  -empty  -exec CMD {} \\;',
  async run(ctx) {
    const paths: string[] = []
    let i = 0
    while (i < ctx.args.length && !ctx.args[i].startsWith('-') && ctx.args[i] !== '!' && ctx.args[i] !== '(') paths.push(ctx.args[i++])
    if (!paths.length) paths.push('.')
    type Test = (abs: string, node: import('../vfs').Inode, depth: number) => boolean
    const tests: Test[] = []
    let maxdepth = Infinity
    let xdev = false
    let mindepth = 0
    let negateNext = false
    let execCmd: string[] | null = null
    let explicitPrint = false
    let execBatch = false
    const add = (t: Test) => {
      const neg = negateNext
      negateNext = false
      tests.push(neg ? (a, n, d) => !t(a, n, d) : t)
    }
    const toRegex = (p: string, flags = '') =>
      new RegExp('^' + p.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', flags)
    while (i < ctx.args.length) {
      const opt = ctx.args[i++]
      const val = ctx.args[i]
      switch (opt) {
        case '!':
        case '-not':
          negateNext = true
          break
        case '-name':
        case '-iname': {
          const re = toRegex(val, opt === '-iname' ? 'i' : '')
          add((abs) => re.test(abs.slice(abs.lastIndexOf('/') + 1)))
          i++
          break
        }
        case '-path': {
          const re = toRegex(val)
          add((abs) => re.test(abs))
          i++
          break
        }
        case '-type': {
          const t = val
          add((_a, n) => (t === 'f' ? n.type === 'file' : t === 'd' ? n.type === 'dir' : t === 'l' ? n.type === 'symlink' : false))
          i++
          break
        }
        case '-user': {
          const uid = ctx.sys.users.get(val)?.uid ?? Number(val)
          add((_a, n) => n.uid === uid)
          i++
          break
        }
        case '-group': {
          const gid = ctx.sys.groups.get(val)?.gid ?? Number(val)
          add((_a, n) => n.gid === gid)
          i++
          break
        }
        case '-nouser':
          add((_a, n) => !ctx.sys.userByUid(n.uid))
          break
        case '-perm': {
          const mode = val
          if (mode.startsWith('-')) {
            const m = parseInt(mode.slice(1), 8)
            add((_a, n) => (n.mode & m) === m)
          } else if (mode.startsWith('/')) {
            const m = parseInt(mode.slice(1), 8)
            add((_a, n) => (n.mode & m) !== 0)
          } else {
            const m = parseInt(mode, 8)
            add((_a, n) => (n.mode & 0o7777) === m)
          }
          i++
          break
        }
        case '-size': {
          const m = /^([+-]?)(\d+)([ckMG]?)$/.exec(val ?? '')
          if (m) {
            const unit = m[3] === 'c' ? 1 : m[3] === 'k' ? 1024 : m[3] === 'M' ? 1024 ** 2 : m[3] === 'G' ? 1024 ** 3 : 512
            const n = Number(m[2]) * unit
            add((_a, node) => {
              const s = sizeOf(node)
              return m[1] === '+' ? s > n : m[1] === '-' ? s < n : Math.ceil(s / unit) === Number(m[2])
            })
          }
          i++
          break
        }
        case '-mtime':
        case '-mmin': {
          const m = /^([+-]?)(\d+)$/.exec(val ?? '')
          if (m) {
            const unit = opt === '-mtime' ? 86_400_000 : 60_000
            const n = Number(m[2])
            add((_a, node) => {
              const age = Math.floor((Date.now() - node.mtime) / unit)
              return m[1] === '+' ? age > n : m[1] === '-' ? age < n : age === n
            })
          }
          i++
          break
        }
        case '-newer': {
          let ref = 0
          try {
            ref = ctx.sys.vfs.stat(ctx.sh.resolve(val), ctx.sh.cred).mtime
          } catch {
            ctx.err(`find: '${val}': No such file or directory\n`)
            return 1
          }
          add((_a, node) => node.mtime > ref)
          i++
          break
        }
        case '-empty':
          add((_a, n) => (n.type === 'dir' ? n.entries!.size === 0 : n.data.length === 0))
          break
        case '-maxdepth':
          maxdepth = Number(val)
          i++
          break
        case '-xdev':
        case '-mount':
          xdev = true
          break
        case '-mindepth':
          mindepth = Number(val)
          i++
          break
        case '-print':
          explicitPrint = true
          break
        case '-exec': {
          const end = ctx.args.indexOf(';', i)
          const end2 = ctx.args.indexOf('+', i)
          const stop = end >= 0 ? end : end2
          execCmd = ctx.args.slice(i, stop < 0 ? undefined : stop)
          execBatch = end < 0 && end2 >= 0
          i = stop < 0 ? ctx.args.length : stop + 1
          break
        }
        case '-delete':
          execCmd = ['rm', '-rf', '{}']
          break
        default:
          ctx.err(`find: unknown predicate \`${opt}'\n`)
          return 1
      }
    }
    let code = 0
    const found: string[] = []
    const mountTargets = new Set([...ctx.sys.storage.mounts.map((m) => m.target), ...VIRTUAL_MOUNTS.map((m) => m.target)])
    for (const p of paths) {
      const start = ctx.sh.resolve(p)
      try {
        ctx.sys.vfs.walk(
          start,
          ctx.sh.cred,
          (abs, node, depth) => {
            if (depth > maxdepth) return false
            // -xdev: no entra en otros sistemas de archivos montados debajo.
            if (xdev && depth > 0 && mountTargets.has(abs)) return false
            if (depth >= mindepth && tests.every((t) => t(abs, node, depth))) {
              const shown = p === '.' ? (abs === start ? '.' : '.' + abs.slice(start === '/' ? 0 : start.length)) : start === '/' ? abs : p.replace(/\/$/, '') + abs.slice(start.length)
              found.push(shown || '/')
            }
            return depth < maxdepth
          },
          (abs) => {
            const shown = p === '.' ? '.' + abs.slice(start.length) : start === '/' ? abs : p.replace(/\/$/, '') + abs.slice(start.length)
            ctx.err(`find: '${shown}': Permission denied\n`)
            code = 1
          },
        )
      } catch (e) {
        if (e instanceof FsError) {
          ctx.err(`find: '${p}': ${e.message}\n`)
          code = 1
        } else throw e
      }
    }
    if (execCmd && execBatch) {
      const idx = execCmd.indexOf('{}')
      const argv = idx >= 0 ? [...execCmd.slice(0, idx), ...found, ...execCmd.slice(idx + 1)] : [...execCmd, ...found]
      if (found.length) await ctx.sh.invoke(argv, { stdin: ctx.stdin, out: ctx.out, err: ctx.err, isTTY: ctx.isTTY })
    } else if (execCmd) {
      for (const f of found) {
        if (explicitPrint) ctx.out(f + '\n')
        const argv = execCmd.map((x) => (x === '{}' ? f : x))
        await ctx.sh.invoke(argv, { stdin: ctx.stdin, out: ctx.out, err: ctx.err, isTTY: ctx.isTTY })
      }
    } else if (found.length) ctx.out(found.join('\n') + '\n')
    return code
  },
})

register('du', {
  usage: 'du [OPTION]... [FILE]...',
  summary: '  -s, --summarize  -h, --human-readable  -a  -c  --max-depth=N',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { summarize: ['s', 'summarize'], human: ['h', 'human-readable'], all: ['a', 'all'], total: ['c', 'total'], x: ['x', 'one-file-system'] }, values: { depth: ['d', 'max-depth'] } })
    const mountTargets = new Set([...ctx.sys.storage.mounts.map((m) => m.target), ...VIRTUAL_MOUNTS.map((m) => m.target)])
    const targets = a.rest.length ? a.rest : ['.']
    const fmt = (bytes: number) => (a.flags.has('human') ? humanSize(Math.max(4096, Math.ceil(bytes / 4096) * 4096)) : String(Math.max(4, Math.ceil(bytes / 4096) * 4)))
    let code = 0
    let grand = 0
    const maxDepth = a.flags.has('summarize') ? 0 : a.values.has('depth') ? Number(a.values.get('depth')) : Infinity
    for (const t of targets) {
      const abs = ctx.sh.resolve(t)
      const sizes = new Map<string, number>()
      const order: { abs: string; depth: number; dir: boolean }[] = []
      try {
        ctx.sys.vfs.walk(
          abs,
          ctx.sh.cred,
          (p, node, depth) => {
            if (a.flags.has('x') && depth > 0 && mountTargets.has(p)) return false
            order.push({ abs: p, depth, dir: node.type === 'dir' })
            sizes.set(p, node.type === 'dir' ? 4096 : diskSizeOf(node))
          },
          (p) => {
            ctx.err(`du: cannot read directory '${t}${p.slice(abs.length)}': Permission denied\n`)
            code = 1
          },
        )
      } catch (e) {
        code = fsErr(ctx, e, 'cannot access', t)
        continue
      }
      // Acumular de hojas a raíz.
      for (const e of [...order].reverse()) {
        if (e.abs === abs) continue
        const parent = e.abs.slice(0, e.abs.lastIndexOf('/')) || '/'
        sizes.set(parent, (sizes.get(parent) ?? 0) + (sizes.get(e.abs) ?? 0))
      }
      for (const e of order.reverse()) {
        if (e.depth > maxDepth) continue
        if (!e.dir && !a.flags.has('all') && e.abs !== abs) continue
        const shown = abs === '/' ? e.abs : t.replace(/\/$/, '') + e.abs.slice(abs.length)
        ctx.out(`${fmt(sizes.get(e.abs) ?? 0)}\t${shown}\n`)
      }
      grand += sizes.get(abs) ?? 0
    }
    if (a.flags.has('total')) ctx.out(`${fmt(grand)}\ttotal\n`)
    return code
  },
})

register('tree', {
  usage: 'tree [-a] [-L level] [directory]',
  run(ctx) {
    const a = parseArgs(ctx.args, { flags: { all: ['a'], dirs: ['d'] }, values: { level: ['L'] } })
    const root = a.rest[0] ?? '.'
    const max = a.values.has('level') ? Number(a.values.get('level')) : Infinity
    let dirs = 0
    let files = 0
    const walk = (abs: string, prefix: string, depth: number) => {
      if (depth >= max) return
      let names: string[]
      try {
        names = ctx.sys.vfs.readdir(abs, ctx.sh.cred).filter((n) => a.flags.has('all') || !n.startsWith('.'))
      } catch {
        return
      }
      names.forEach((n, i) => {
        const p = abs === '/' ? `/${n}` : `${abs}/${n}`
        const node = ctx.sys.vfs.stat(p, ctx.sh.cred, false)
        if (a.flags.has('dirs') && node.type !== 'dir') return
        const last = i === names.length - 1
        ctx.out(`${prefix}${last ? '└── ' : '├── '}${colorName(n, node, ctx.isTTY)}${node.type === 'symlink' ? ` -> ${node.data}` : ''}\n`)
        if (node.type === 'dir') {
          dirs++
          walk(p, prefix + (last ? '    ' : '│   '), depth + 1)
        } else files++
      })
    }
    ctx.out(`${root}\n`)
    walk(ctx.sh.resolve(root), '', 0)
    ctx.out(`\n${dirs} director${dirs === 1 ? 'y' : 'ies'}${a.flags.has('dirs') ? '' : `, ${files} file${files === 1 ? '' : 's'}`}\n`)
    return 0
  },
})

register('chmod', {
  usage: 'chmod [OPTION]... MODE[,MODE]... FILE...',
  summary: '  -R, --recursive  -v, --verbose  -c, --changes',
  run(ctx) {
    const a = parseArgs(
      ctx.args.map((x) => (/^-[rwxXst]+$/.test(x) ? `\u0000${x}` : x)),
      { flags: { recursive: ['R', 'recursive'], verbose: ['v', 'verbose'], changes: ['c', 'changes'] } },
    )
    // eslint-disable-next-line no-control-regex
    const rest = a.rest.map((x) => x.replace(/^\u0000/, ''))
    if (rest.length < 2) {
      ctx.err(rest.length ? `chmod: missing operand after '${rest[0]}'\n` : 'chmod: missing operand\n')
      return 1
    }
    const [spec, ...files] = rest
    let code = 0
    const vfs = ctx.sys.vfs
    const apply = (abs: string, shown: string) => {
      const node = vfs.stat(abs, ctx.sh.cred)
      const mode = applyChmod(spec, node.mode, node.type === 'dir', ctx.sh.umask)
      if (mode === null) {
        ctx.err(`chmod: invalid mode: '${spec}'\n`)
        code = 1
        return false
      }
      const before = node.mode & 0o7777
      vfs.chmod(abs, mode, ctx.sh.cred)
      if (a.flags.has('verbose') || (a.flags.has('changes') && before !== mode)) {
        ctx.out(`mode of '${shown}' changed from ${octal(before)} (${modeString({ type: 'file', mode: before }).slice(1)}) to ${octal(mode)} (${modeString({ type: 'file', mode }).slice(1)})\n`)
      }
      return true
    }
    for (const f of files) {
      const abs = ctx.sh.resolve(f)
      try {
        if (!apply(abs, f)) return 1
        if (a.flags.has('recursive') && vfs.stat(abs, ctx.sh.cred).type === 'dir') {
          vfs.walk(abs, ctx.sh.cred, (p) => {
            if (p !== abs) apply(p, f + p.slice(abs.length))
          })
        }
      } catch (e) {
        if (e instanceof FsError && e.code === 'EPERM') {
          ctx.err(`chmod: changing permissions of '${f}': Operation not permitted\n`)
          code = 1
        } else code = fsErr(ctx, e, 'cannot access', f)
      }
    }
    return code
  },
})

function chownLike(ctx: CommandContext, groupOnly: boolean) {
  const a = parseArgs(ctx.args, { flags: { recursive: ['R', 'recursive'], verbose: ['v', 'verbose'], h: ['h'] } })
  if (a.rest.length < 2) {
    ctx.err(a.rest.length ? `${ctx.name}: missing operand after '${a.rest[0]}'\n` : `${ctx.name}: missing operand\n`)
    return 1
  }
  const [spec, ...files] = a.rest
  let uid: number | undefined
  let gid: number | undefined
  if (groupOnly) {
    const g = ctx.sys.groups.get(spec)
    if (!g) {
      ctx.err(`chgrp: invalid group: '${spec}'\n`)
      return 1
    }
    gid = g.gid
  } else {
    const [u, g] = spec.split(/[:.]/)
    if (u) {
      const user = ctx.sys.users.get(u)
      if (!user) {
        ctx.err(`chown: invalid user: '${spec}'\n`)
        return 1
      }
      uid = user.uid
    }
    if (g !== undefined) {
      if (g === '') gid = uid !== undefined ? ctx.sys.userByUid(uid)!.gid : undefined
      else {
        const group = ctx.sys.groups.get(g)
        if (!group) {
          ctx.err(`chown: invalid group: '${spec}'\n`)
          return 1
        }
        gid = group.gid
      }
    }
  }
  let code = 0
  for (const f of files) {
    const abs = ctx.sh.resolve(f)
    try {
      ctx.sys.vfs.chown(abs, uid, gid, ctx.sh.cred)
      if (a.flags.has('recursive') && ctx.sys.vfs.stat(abs, ctx.sh.cred).type === 'dir') {
        ctx.sys.vfs.walk(abs, ctx.sh.cred, (p) => {
          if (p !== abs) ctx.sys.vfs.chown(p, uid, gid, ctx.sh.cred, false)
        })
      }
      if (a.flags.has('verbose')) ctx.out(`changed ownership of '${f}' to ${spec}\n`)
    } catch (e) {
      if (e instanceof FsError && e.code === 'EPERM') {
        ctx.err(`${ctx.name}: changing ${groupOnly || uid === undefined ? 'group' : 'ownership'} of '${f}': Operation not permitted\n`)
        code = 1
      } else code = fsErr(ctx, e, 'cannot access', f)
    }
  }
  return code
}

register('chown', { usage: 'chown [OPTION]... [OWNER][:[GROUP]] FILE...', run: (ctx) => chownLike(ctx, false) })
register('chgrp', { usage: 'chgrp [OPTION]... GROUP FILE...', run: (ctx) => chownLike(ctx, true) })

register(['basename'], {
  usage: 'basename NAME [SUFFIX]',
  run(ctx) {
    if (!ctx.args[0]) {
      ctx.err('basename: missing operand\n')
      return 1
    }
    let b = ctx.args[0].replace(/\/+$/, '')
    b = b.slice(b.lastIndexOf('/') + 1) || '/'
    if (ctx.args[1] && b.endsWith(ctx.args[1]) && b !== ctx.args[1]) b = b.slice(0, -ctx.args[1].length)
    ctx.out(b + '\n')
    return 0
  },
})

register('dirname', {
  usage: 'dirname NAME...',
  run(ctx) {
    for (const p of ctx.args) {
      const t = p.replace(/\/+$/, '')
      const i = t.lastIndexOf('/')
      ctx.out((i < 0 ? '.' : i === 0 ? '/' : t.slice(0, i)) + '\n')
    }
    return 0
  },
})

register(['realpath', 'readlink'], {
  usage: 'realpath FILE...',
  run(ctx) {
    let code = 0
    for (const p of ctx.args.filter((x) => !x.startsWith('-'))) {
      const abs = ctx.sh.resolve(p)
      try {
        if (ctx.name === 'readlink' && !ctx.args.includes('-f')) {
          const node = ctx.sys.vfs.stat(abs, ctx.sh.cred, false)
          if (node.type !== 'symlink') {
            code = 1
            continue
          }
          ctx.out(node.data + '\n')
          continue
        }
        // Seguir enlaces para obtener la ruta real.
        let current = abs
        for (let i = 0; i < 20; i++) {
          const node = ctx.sys.vfs.stat(current, ctx.sh.cred, false)
          if (node.type !== 'symlink') break
          current = normalizePath(node.data, current.slice(0, current.lastIndexOf('/')) || '/')
        }
        ctx.out(current + '\n')
      } catch (e) {
        code = fsErr(ctx, e, '', p)
      }
    }
    return code
  },
})

/** MD5 (RFC 1321). WebCrypto no lo incluye porque ya no es seguro, pero md5sum sigue existiendo. */
function md5(bytes: Uint8Array): string {
  const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0)
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21]
  const len = bytes.length
  const padded = new Uint8Array(((len + 8) >>> 6) * 64 + 64)
  padded.set(bytes)
  padded[len] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, (len * 8) >>> 0, true)
  view.setUint32(padded.length - 4, Math.floor((len * 8) / 2 ** 32), true)
  let a0 = 0x67452301
  let b0 = 0xefcdab89
  let c0 = 0x98badcfe
  let d0 = 0x10325476
  for (let off = 0; off < padded.length; off += 64) {
    const M = Array.from({ length: 16 }, (_, i) => view.getUint32(off + i * 4, true))
    let [A, B, C, D] = [a0, b0, c0, d0]
    for (let i = 0; i < 64; i++) {
      let F: number
      let g: number
      if (i < 16) [F, g] = [(B & C) | (~B & D), i]
      else if (i < 32) [F, g] = [(D & B) | (~D & C), (5 * i + 1) % 16]
      else if (i < 48) [F, g] = [B ^ C ^ D, (3 * i + 5) % 16]
      else [F, g] = [C ^ (B | ~D), (7 * i) % 16]
      F = (F + A + K[i] + M[g]) >>> 0
      A = D
      D = C
      C = B
      const sh = S[(i >> 4) * 4 + (i % 4)]
      B = (B + ((F << sh) | (F >>> (32 - sh)))) >>> 0
    }
    a0 = (a0 + A) >>> 0
    b0 = (b0 + B) >>> 0
    c0 = (c0 + C) >>> 0
    d0 = (d0 + D) >>> 0
  }
  return [a0, b0, c0, d0].map((w) => [0, 8, 16, 24].map((s2) => ((w >>> s2) & 0xff).toString(16).padStart(2, '0')).join('')).join('')
}

const HASHES = { md5sum: { algo: 'MD5', hex: 32 }, sha1sum: { algo: 'SHA-1', hex: 40 }, sha256sum: { algo: 'SHA-256', hex: 64 }, sha384sum: { algo: 'SHA-384', hex: 96 }, sha512sum: { algo: 'SHA-512', hex: 128 } } as const

/** Hash real (SHA con WebCrypto, MD5 propio): sha256sum y openssl dgst dan lo mismo. */
export async function digest(algo: string, text: string): Promise<string> {
  const data = new TextEncoder().encode(text)
  if (algo === 'MD5') return md5(data)
  const hash = await crypto.subtle.digest(algo, data)
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

register(Object.keys(HASHES), {
  usage: 'sha256sum [-c] [FILE]...',
  summary: '  -c, --check  lee las sumas de un archivo y las verifica',
  async run(ctx) {
    const { algo, hex } = HASHES[ctx.name as keyof typeof HASHES]
    const check = ctx.args.includes('-c') || ctx.args.includes('--check')
    const inputs = readInputs(ctx, ctx.args.filter((a) => !a.startsWith('-')))
    if (typeof inputs === 'number') return inputs
    if (check) {
      let failed = 0
      let checked = 0
      const re = new RegExp(`^([0-9a-fA-F]{${hex}})\\s+\\*?(.+)$`)
      for (const inp of inputs) {
        for (const line of lines(inp.data)) {
          const m = re.exec(line)
          if (!m) continue
          checked++
          try {
            const data = ctx.sys.vfs.readFile(ctx.sh.resolve(m[2]), ctx.sh.cred)
            const ok = (await digest(algo, data)) === m[1].toLowerCase()
            if (!ok) failed++
            ctx.out(`${m[2]}: ${ok ? 'OK' : 'FAILED'}\n`)
          } catch {
            ctx.err(`${ctx.name}: ${m[2]}: No such file or directory\n`)
            ctx.out(`${m[2]}: FAILED open or read\n`)
            failed++
          }
        }
      }
      if (!checked) {
        ctx.err(`${ctx.name}: ${inputs[0]?.name ?? '-'}: no properly formatted checksum lines found\n`)
        return 1
      }
      if (failed) ctx.err(`${ctx.name}: WARNING: ${failed} computed checksum${failed > 1 ? 's' : ''} did NOT match\n`)
      return failed ? 1 : 0
    }
    for (const inp of inputs) ctx.out(`${await digest(algo, inp.data)}  ${inp.name}\n`)
    return 0
  },
})

register('base64', {
  usage: 'base64 [-d] [FILE]',
  summary: '  -d, --decode  decodifica',
  run(ctx) {
    const decode = ctx.args.some((a) => a === '-d' || a === '--decode')
    const inputs = readInputs(ctx, ctx.args.filter((a) => !a.startsWith('-')))
    if (typeof inputs === 'number') return inputs
    for (const inp of inputs) {
      if (decode) {
        try {
          const bin = atob(inp.data.replace(/\s+/g, ''))
          ctx.out(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))))
        } catch {
          ctx.err('base64: invalid input\n')
          return 1
        }
      } else {
        const bytes = new TextEncoder().encode(inp.data)
        const b64 = btoa(String.fromCharCode(...bytes))
        ctx.out((b64.match(/.{1,76}/g) ?? ['']).join('\n') + '\n')
      }
    }
    return 0
  },
})

register(['nano', 'vim', 'vi'], {
  usage: 'nano [FILE]',
  run(ctx) {
    const file = ctx.args.find((a) => !a.startsWith('-') && !a.startsWith('+'))
    if (!file) {
      ctx.err(`[simulador] Indicar el archivo a editar, por ejemplo: ${ctx.name} notas.txt\n`)
      return 1
    }
    const abs = ctx.sh.resolve(file)
    const vfs = ctx.sys.vfs
    let content = ''
    let error: string | undefined
    try {
      if (vfs.exists(abs, ctx.sh.cred)) content = vfs.readFile(abs, ctx.sh.cred)
    } catch (e) {
      if (e instanceof FsError) error = e.code === 'EISDIR' ? `"${file}" is a directory` : `Error reading ${file}: ${e.message}`
      else throw e
    }
    ctx.sh.pendingEditor = { path: abs, content, error, editor: ctx.name }
    return 0
  },
})

register('tee', {
  usage: 'tee [OPTION]... [FILE]...',
  run(ctx) {
    const append = ctx.args.includes('-a') || ctx.args.includes('--append')
    const data = ctx.stdin.readAll()
    let code = 0
    for (const f of ctx.args.filter((x) => !x.startsWith('-'))) {
      try {
        ctx.sys.vfs.writeFile(ctx.sh.resolve(f), data, ctx.sh.cred, { append, mode: 0o666, umask: ctx.sh.umask })
      } catch (e) {
        code = fsErr(ctx, e, '', f)
      }
    }
    ctx.out(data)
    return code
  },
})

// ---------------------------------------------------------------------------------------
// Listas de control de acceso (ACL)
// ---------------------------------------------------------------------------------------

const permText = (p: number) => (p & 4 ? 'r' : '-') + (p & 2 ? 'w' : '-') + (p & 1 ? 'x' : '-')

function parsePerm(text: string): number | null {
  if (/^[0-7]$/.test(text)) return Number(text)
  if (!/^[rwxX-]{1,3}$/.test(text)) return null
  return (text.includes('r') ? 4 : 0) | (text.includes('w') ? 2 : 0) | (/[xX]/.test(text) ? 1 : 0)
}

register('getfacl', {
  usage: 'getfacl [-dR] FILE...',
  run(ctx) {
    const files = ctx.args.filter((a) => !a.startsWith('-'))
    let code = 0
    let warned = false
    for (const f of files) {
      try {
        const node = ctx.sys.vfs.stat(ctx.sh.resolve(f), ctx.sh.cred)
        const name = ctx.sh.resolve(f) === f ? f.replace(/^\/+/, '') : f
        if (f.startsWith('/') && !warned) {
          ctx.err("getfacl: Removing leading '/' from absolute path names\n")
          warned = true
        }
        const lines = [`# file: ${name}`, `# owner: ${ctx.sys.userName(node.uid)}`, `# group: ${ctx.sys.groupName(node.gid)}`]
        if (node.mode & 0o7000) lines.push(`# flags: ${node.mode & 0o4000 ? 's' : '-'}${node.mode & 0o2000 ? 's' : '-'}${node.mode & 0o1000 ? 't' : '-'}`)
        const entry = (text: string, perms: number, mask?: number) => {
          if (mask === undefined || (perms & mask) === perms) return text
          const pad = '\t'.repeat(Math.max(1, Math.ceil((40 - text.length) / 8)))
          return `${text}${pad}#effective:${permText(perms & mask)}`
        }
        const acl = node.acl
        lines.push(`user::${permText((node.mode >> 6) & 7)}`)
        if (acl) {
          for (const [uid, p] of acl.users) lines.push(entry(`user:${ctx.sys.userName(uid)}:${permText(p)}`, p, acl.mask))
          lines.push(entry(`group::${permText(acl.groupObj)}`, acl.groupObj, acl.mask))
          for (const [gid, p] of acl.groups) lines.push(entry(`group:${ctx.sys.groupName(gid)}:${permText(p)}`, p, acl.mask))
          lines.push(`mask::${permText(acl.mask)}`)
        } else lines.push(`group::${permText((node.mode >> 3) & 7)}`)
        lines.push(`other::${permText(node.mode & 7)}`)
        const d = node.defaultAcl
        if (d) {
          lines.push(`default:user::${permText(d.user)}`)
          for (const [uid, p] of d.users) lines.push(`default:user:${ctx.sys.userName(uid)}:${permText(p)}`)
          lines.push(`default:group::${permText(d.group)}`)
          for (const [gid, p] of d.groups) lines.push(`default:group:${ctx.sys.groupName(gid)}:${permText(p)}`)
          if (d.users.size || d.groups.size || d.mask !== undefined) lines.push(`default:mask::${permText(d.mask ?? aclUnion(d.group, d.users, d.groups))}`)
          lines.push(`default:other::${permText(d.other)}`)
        }
        ctx.out(lines.join('\n') + '\n\n')
      } catch (e) {
        if (e instanceof FsError) {
          ctx.err(`getfacl: ${f}: ${e.message}\n`)
          code = 1
        } else throw e
      }
    }
    return code
  },
})

register('setfacl', {
  usage: 'setfacl [-bkndRLP] { -m|-M|-x|-X ... } file ...',
  summary: '  -m, --modify=acl  -x, --remove=acl  -b, --remove-all  -k, --remove-default  -d, --default  -R, --recursive',
  run(ctx) {
    let modify: string | undefined
    let remove: string | undefined
    let removeAll = false
    let removeDefault = false
    let defaults = false
    let recursive = false
    const files: string[] = []
    for (let i = 0; i < ctx.args.length; i++) {
      const a = ctx.args[i]
      if (a === '-m' || a === '--modify') modify = ctx.args[++i]
      else if (a.startsWith('--modify=')) modify = a.slice(9)
      else if (a === '-x' || a === '--remove') remove = ctx.args[++i]
      else if (a.startsWith('--remove=')) remove = a.slice(9)
      else if (/^-[bkdRn]+$/.test(a)) {
        if (a.includes('b')) removeAll = true
        if (a.includes('k')) removeDefault = true
        if (a.includes('d')) defaults = true
        if (a.includes('R')) recursive = true
        if (a.endsWith('m')) modify = ctx.args[++i]
      } else if (/^-[bkdR]*m$/.test(a)) {
        if (a.includes('R')) recursive = true
        if (a.includes('d')) defaults = true
        modify = ctx.args[++i]
      } else if (/^-[bkdR]*x$/.test(a)) {
        if (a.includes('R')) recursive = true
        if (a.includes('d')) defaults = true
        remove = ctx.args[++i]
      } else files.push(a)
    }
    if (!files.length || (modify === undefined && remove === undefined && !removeAll && !removeDefault)) {
      ctx.err('Usage: setfacl [-bkndRLP] { -m|-M|-x|-X ... } file ...\nTry `setfacl --help\' for more information.\n')
      return 2
    }
    interface Spec {
      def: boolean
      kind: 'u' | 'g' | 'm' | 'o'
      id?: number
      perms: number
    }
    const parse = (list: string, needPerms: boolean): Spec[] | string => {
      const out: Spec[] = []
      for (const raw of list.split(',')) {
        let parts = raw.split(':')
        let def = defaults
        if (parts[0] === 'd' || parts[0] === 'default') {
          def = true
          parts = parts.slice(1)
        }
        const k = parts[0]
        const kind = (k === 'user' ? 'u' : k === 'group' ? 'g' : k === 'mask' ? 'm' : k === 'other' ? 'o' : k) as Spec['kind']
        if (!['u', 'g', 'm', 'o'].includes(kind)) return raw
        let qualifier = parts[1] ?? ''
        let permStr = parts[2]
        if ((kind === 'm' || kind === 'o') && parts.length === 2) {
          permStr = parts[1]
          qualifier = ''
        }
        let id: number | undefined
        if (qualifier) {
          id = kind === 'u' ? (ctx.sys.users.get(qualifier)?.uid ?? (/^\d+$/.test(qualifier) ? Number(qualifier) : undefined)) : kind === 'g' ? (ctx.sys.groups.get(qualifier)?.gid ?? (/^\d+$/.test(qualifier) ? Number(qualifier) : undefined)) : undefined
          if (id === undefined) return raw
        }
        let perms = 0
        if (needPerms) {
          const p = parsePerm(permStr ?? '')
          if (p === null) return raw
          perms = p
        }
        out.push({ def, kind, id, perms })
      }
      return out
    }
    const mods = modify !== undefined ? parse(modify, true) : []
    const rems = remove !== undefined ? parse(remove, false) : []
    for (const r of [mods, rems]) {
      if (typeof r === 'string') {
        ctx.err(`setfacl: Option -${r === mods ? 'm' : 'x'}: Invalid argument near character 1\n`)
        return 2
      }
    }
    const apply = (abs: string, shown: string): number => {
      const node = ctx.sys.vfs.stat(abs, ctx.sh.cred)
      if (ctx.sh.cred.uid !== 0 && ctx.sh.cred.uid !== node.uid) {
        ctx.err(`setfacl: ${shown}: Operation not permitted\n`)
        return 1
      }
      if (removeAll) {
        if (node.acl) node.mode = (node.mode & ~0o070) | (node.acl.groupObj << 3)
        node.acl = undefined
        node.defaultAcl = undefined
      }
      if (removeDefault) node.defaultAcl = undefined
      let explicitMask: number | undefined
      for (const sp of [...(mods as Spec[]), ...(rems as Spec[]).map((r) => ({ ...r, remove: true }))] as (Spec & { remove?: boolean })[]) {
        if (sp.def) {
          if (node.type !== 'dir') continue
          const d: DefaultAcl = (node.defaultAcl ??= { user: (node.mode >> 6) & 7, group: node.acl ? node.acl.groupObj : (node.mode >> 3) & 7, other: node.mode & 7, users: new Map<number, number>(), groups: new Map<number, number>() })
          if (sp.kind === 'u' && sp.id !== undefined) {
            if (sp.remove) d.users.delete(sp.id)
            else d.users.set(sp.id, sp.perms)
          } else if (sp.kind === 'g' && sp.id !== undefined) {
            if (sp.remove) d.groups.delete(sp.id)
            else d.groups.set(sp.id, sp.perms)
          }
          else if (sp.kind === 'u' && !sp.remove) d.user = sp.perms
          else if (sp.kind === 'g' && !sp.remove) d.group = sp.perms
          else if (sp.kind === 'o' && !sp.remove) d.other = sp.perms
          else if (sp.kind === 'm') d.mask = sp.remove ? undefined : sp.perms
          continue
        }
        const acl = (node.acl ??= { users: new Map(), groups: new Map(), groupObj: (node.mode >> 3) & 7, mask: (node.mode >> 3) & 7 })
        if (sp.kind === 'u' && sp.id !== undefined) {
          if (sp.remove) acl.users.delete(sp.id)
          else acl.users.set(sp.id, sp.perms)
        } else if (sp.kind === 'g' && sp.id !== undefined) {
          if (sp.remove) acl.groups.delete(sp.id)
          else acl.groups.set(sp.id, sp.perms)
        }
        else if (sp.kind === 'u' && !sp.remove) node.mode = (node.mode & ~0o700) | (sp.perms << 6)
        else if (sp.kind === 'g' && !sp.remove) acl.groupObj = sp.perms
        else if (sp.kind === 'o' && !sp.remove) node.mode = (node.mode & ~0o007) | sp.perms
        else if (sp.kind === 'm' && !sp.remove) explicitMask = sp.perms
      }
      const acl = node.acl
      if (acl) {
        acl.mask = explicitMask ?? aclUnion(acl.groupObj, acl.users, acl.groups)
        if (!acl.users.size && !acl.groups.size && explicitMask === undefined) {
          node.mode = (node.mode & ~0o070) | (acl.groupObj << 3)
          node.acl = undefined
        } else node.mode = (node.mode & ~0o070) | (acl.mask << 3)
      }
      return 0
    }
    let code = 0
    for (const f of files) {
      const abs = ctx.sh.resolve(f)
      try {
        if (recursive) {
          ctx.sys.vfs.walk(abs, ctx.sh.cred, (p) => {
            code |= apply(p, p)
          })
        } else code |= apply(abs, f)
      } catch (e) {
        if (e instanceof FsError) {
          ctx.err(`setfacl: ${f}: ${e.message}\n`)
          code = 1
        } else throw e
      }
    }
    return code
  },
})
