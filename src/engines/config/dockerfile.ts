/**
 * Dockerfile: lectura (instrucciones, etapas, continuaciones de línea, heredocs) y validación.
 * Los avisos con nombre (JSONArgsRecommended, FromAsCasing...) son los chequeos de BuildKit; los
 * demás son buenas prácticas de siempre (las que marca hadolint).
 */
import type { Diagnostic } from './types'

export const INSTRUCTIONS = ['FROM', 'RUN', 'CMD', 'LABEL', 'MAINTAINER', 'EXPOSE', 'ENV', 'ADD', 'COPY', 'ENTRYPOINT', 'VOLUME', 'USER', 'WORKDIR', 'ARG', 'ONBUILD', 'STOPSIGNAL', 'HEALTHCHECK', 'SHELL'] as const
export type InstructionName = (typeof INSTRUCTIONS)[number]

export interface Instruction {
  name: InstructionName
  /** El texto después de la instrucción, con las continuaciones ya unidas. */
  raw: string
  /** Opciones --algo=valor (COPY --from, RUN --mount, HEALTHCHECK --interval...). */
  flags: Record<string, string>
  /** El resto, sin las opciones. */
  rest: string
  /** Forma JSON (["a", "b"]) si la tiene. */
  json?: string[]
  /** Heredoc (RUN <<EOF ... EOF): el contenido. */
  heredoc?: { name: string; body: string }[]
  line: number
  /** Cómo está escrita (para el aviso de mayúsculas). */
  written: string
}

export interface Stage {
  /** Imagen base tal como está escrita (puede tener variables). */
  from: string
  name?: string
  platform?: string
  line: number
  index: number
  instructions: Instruction[]
}

export interface ParsedDockerfile {
  /** ARG antes del primer FROM (sirven para el FROM). */
  globalArgs: Instruction[]
  stages: Stage[]
  diagnostics: Diagnostic[]
  /** # syntax=..., # escape=... */
  directives: Record<string, string>
}

/** Cuántas letras hay que cambiar para pasar de una palabra a otra (para sugerir FROM si escribiste FORM). */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? d[i - 2][j - 2] + 1 : Infinity)
  return d[a.length][b.length]
}

/** Separa las opciones --x=y del principio. */
function splitFlags(text: string): { flags: Record<string, string>; rest: string } {
  const flags: Record<string, string> = {}
  let rest = text
  for (;;) {
    const m = /^--([a-z][a-z-]*)(?:=("[^"]*"|\S*))?\s*/.exec(rest)
    if (!m) break
    flags[m[1]] = (m[2] ?? 'true').replace(/^"(.*)"$/, '$1')
    rest = rest.slice(m[0].length)
  }
  return { flags, rest }
}

function parseJson(text: string): string[] | undefined {
  const t = text.trim()
  if (!t.startsWith('[')) return undefined
  try {
    const v = JSON.parse(t)
    return Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : undefined
  } catch {
    return undefined
  }
}

export function parseDockerfile(text: string): ParsedDockerfile {
  const diagnostics: Diagnostic[] = []
  const directives: Record<string, string> = {}
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const out: Instruction[] = []
  let i = 0
  // Directivas: solo al principio, antes de cualquier instrucción o comentario común.
  while (i < lines.length) {
    const m = /^#\s*(syntax|escape|check)\s*=\s*(.+?)\s*$/i.exec(lines[i])
    if (!m) break
    directives[m[1].toLowerCase()] = m[2]
    i++
  }
  const esc = directives.escape === '`' ? '`' : '\\'
  for (; i < lines.length; i++) {
    const startLine = i + 1
    let line = lines[i]
    if (!line.trim() || /^\s*#/.test(line)) continue
    // Continuaciones: la línea termina en \ (los comentarios del medio se saltean).
    let joined = ''
    while (line.replace(/\s+$/, '').endsWith(esc) && i + 1 < lines.length) {
      joined += line.replace(/\s+$/, '').slice(0, -1) + ' '
      i++
      line = lines[i]
      while (/^\s*#/.test(line) && i + 1 < lines.length) {
        i++
        line = lines[i]
      }
      if (!line.trim() && i + 1 < lines.length) diagnostics.push({ line: i + 1, severity: 'warning', message: 'Línea vacía en medio de una instrucción que sigue con \\: es fácil romperla sin querer (Docker la ignora, pero conviene quitarla).' })
    }
    joined += line
    const m = /^\s*([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(joined)
    if (!m) {
      diagnostics.push({ line: startLine, severity: 'error', message: `No se entiende la línea: "${joined.trim().slice(0, 60)}".` })
      continue
    }
    const upper = m[1].toUpperCase()
    if (!(INSTRUCTIONS as readonly string[]).includes(upper)) {
      const near = INSTRUCTIONS.find((x) => distance(x, upper) <= 2)
      diagnostics.push({ line: startLine, severity: 'error', message: `"${m[1]}" no es una instrucción de Dockerfile (unknown instruction: ${m[1]})${near ? `. ¿Quisiste poner ${near}?` : '.'}` })
      continue
    }
    const raw = (m[2] ?? '').trim()
    const { flags, rest } = upper === 'HEALTHCHECK' || upper === 'COPY' || upper === 'ADD' || upper === 'RUN' || upper === 'FROM' ? splitFlags(raw) : { flags: {}, rest: raw }
    const ins: Instruction = { name: upper as InstructionName, raw, flags, rest, line: startLine, written: m[1] }
    ins.json = parseJson(upper === 'HEALTHCHECK' ? rest.replace(/^CMD\s+/i, '') : rest)
    // Heredocs: RUN <<EOF (o COPY <<EOF archivo).
    const hd = [...rest.matchAll(/<<-?(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/g)]
    if (hd.length && (upper === 'RUN' || upper === 'COPY')) {
      ins.heredoc = []
      for (const h of hd) {
        const body: string[] = []
        let closed = false
        while (i + 1 < lines.length) {
          i++
          if (lines[i].replace(/^\t+/, '') === h[2]) {
            closed = true
            break
          }
          body.push(lines[i])
        }
        if (!closed) diagnostics.push({ line: startLine, severity: 'error', message: `El heredoc <<${h[2]} no se cierra: falta una línea que diga solo ${h[2]}.` })
        ins.heredoc.push({ name: h[2], body: body.join('\n') + '\n' })
      }
    }
    out.push(ins)
  }

  const globalArgs: Instruction[] = []
  const stages: Stage[] = []
  for (const ins of out) {
    if (ins.name === 'FROM') {
      const fm = /^(\S+)(?:\s+(AS|as|As|aS)\s+(\S+))?\s*$/.exec(ins.rest)
      if (!fm) {
        diagnostics.push({ line: ins.line, severity: 'error', message: 'FROM necesita una imagen: FROM imagen[:etiqueta] [AS nombre].' })
        continue
      }
      stages.push({ from: fm[1], name: fm[3]?.toLowerCase(), platform: ins.flags.platform, line: ins.line, index: stages.length, instructions: [] })
      if (fm[2] && (fm[2] === 'as') !== (ins.written === ins.written.toLowerCase())) diagnostics.push({ line: ins.line, severity: 'warning', message: `FromAsCasing: "${ins.written}" y "${fm[2]}" están en distinta mayúscula/minúscula; conviene escribir las dos igual (FROM ... AS ...).` })
      if (fm[3] && fm[3] !== fm[3].toLowerCase()) diagnostics.push({ line: ins.line, severity: 'warning', message: `StageNameCasing: el nombre de etapa "${fm[3]}" debería ir en minúsculas.` })
      continue
    }
    if (!stages.length) {
      if (ins.name === 'ARG') globalArgs.push(ins)
      else diagnostics.push({ line: ins.line, severity: 'error', message: `${ins.name} antes de FROM: un Dockerfile tiene que empezar con FROM (antes solo puede haber ARG).` })
      continue
    }
    stages[stages.length - 1].instructions.push(ins)
  }
  if (!stages.length && !diagnostics.some((d) => d.severity === 'error')) diagnostics.push({ line: 1, severity: 'error', message: 'Falta FROM: todo Dockerfile empieza diciendo de qué imagen parte.' })
  return { globalArgs, stages, diagnostics, directives }
}

/** Una referencia de imagen sin etiqueta fija (o con latest). */
function floatingTag(ref: string): 'none' | 'latest' | undefined {
  if (ref.includes('@sha256:') || ref === 'scratch' || ref.includes('$')) return undefined
  const last = ref.split('/').pop() ?? ref
  if (!last.includes(':')) return 'none'
  if (last.endsWith(':latest')) return 'latest'
  return undefined
}

const SECRET_NAME = /(PASS(WORD)?|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|CREDENTIALS?)$/i

/** Validación completa: errores que frenan el build y avisos de buenas prácticas. */
export function validateDockerfile(text: string): { diagnostics: Diagnostic[]; data: ParsedDockerfile } {
  const p = parseDockerfile(text)
  const d = p.diagnostics
  const warn = (line: number, message: string) => d.push({ line, severity: 'warning', message })
  const error = (line: number, message: string) => d.push({ line, severity: 'error', message })
  const names = new Set<string>()
  p.stages.forEach((st, si) => {
    if (st.name) {
      if (names.has(st.name)) error(st.line, `Hay dos etapas que se llaman "${st.name}": cada nombre de etapa tiene que ser único.`)
      names.add(st.name)
    }
    const fromRef = st.from.toLowerCase()
    if (!names.has(fromRef) || fromRef === st.name) {
      const ft = floatingTag(st.from)
      if (ft === 'none') warn(st.line, `La imagen "${st.from}" no tiene etiqueta: Docker usa latest, que cambia sin aviso. Fijá una versión (${st.from}:VERSIÓN, por ejemplo nginx:1.31 o python:3.14-slim).`)
      if (ft === 'latest') warn(st.line, `"${st.from}" usa la etiqueta latest, que cambia sin aviso: fijá una versión para que el build sea repetible.`)
    }
    const counts: Record<string, number> = {}
    let lastUser: { value: string; line: number } | undefined
    let hasApt = false
    for (const ins of st.instructions) {
      counts[ins.name] = (counts[ins.name] ?? 0) + 1
      const needsArgs = !['HEALTHCHECK'].includes(ins.name)
      if (needsArgs && !ins.rest && !ins.heredoc) {
        error(ins.line, `${ins.name} necesita argumentos.`)
        continue
      }
      if (ins.written !== ins.written.toUpperCase() && ins.written !== ins.written.toLowerCase()) warn(ins.line, `ConsistentInstructionCasing: "${ins.written}" mezcla mayúsculas y minúsculas; lo habitual es ${ins.name}.`)
      switch (ins.name) {
        case 'CMD':
        case 'ENTRYPOINT':
          if (!ins.json) {
            if (ins.rest.startsWith('[')) error(ins.line, `${ins.name} parece forma JSON pero no lo es (¿comillas simples o una coma de más?). Docker lo tomaría como texto para /bin/sh: usá comillas dobles, como ["gunicorn", "app:app"].`)
            else warn(ins.line, `JSONArgsRecommended: conviene la forma JSON en ${ins.name} (["programa", "arg"]). Con la forma de texto el proceso corre adentro de /bin/sh y no recibe las señales: docker stop tarda 10 segundos y lo termina a la fuerza.`)
          }
          break
        case 'MAINTAINER':
          warn(ins.line, 'MaintainerDeprecated: MAINTAINER está obsoleto; usá LABEL org.opencontainers.image.authors="nombre <correo>".')
          break
        case 'ENV':
        case 'LABEL':
        case 'ARG': {
          if (ins.name !== 'ARG' && !/=/.test(ins.rest.split(/\s+/)[0] ?? '')) warn(ins.line, `LegacyKeyValueFormat: "${ins.name} clave valor" es la forma vieja; usá ${ins.name} clave=valor.`)
          const keys = ins.rest.match(/(?:^|\s)([A-Za-z_][A-Za-z0-9_.-]*)(?==|\s|$)/g)?.map((k) => k.trim()) ?? []
          for (const k of ins.name === 'LABEL' ? [] : keys.slice(0, ins.rest.includes('=') ? undefined : 1)) {
            if (SECRET_NAME.test(k) && /=\S/.test(ins.rest)) warn(ins.line, `SecretsUsedInArgOrEnv: ${k} parece una contraseña o un token. Lo que va en ${ins.name} queda guardado en la imagen (docker history e inspect lo muestran): pasalo al correr el contenedor o con un secret de build.`)
          }
          break
        }
        case 'WORKDIR':
          if (!ins.rest.startsWith('/') && !ins.rest.startsWith('$')) warn(ins.line, `WorkdirRelativePath: WORKDIR "${ins.rest}" es relativo; conviene una ruta absoluta (/app).`)
          break
        case 'EXPOSE':
          for (const port of ins.rest.split(/\s+/)) if (!/^(\d+(-\d+)?|\$\{?\w+\}?)(\/(tcp|udp|sctp))?$/i.test(port)) error(ins.line, `EXPOSE "${port}" no es un puerto válido (por ejemplo 8000 o 53/udp). EXPOSE no publica nada: solo documenta.`)
          else if (/^\d+$/.test(port.split('/')[0]) && (Number(port.split('/')[0]) < 1 || Number(port.split('/')[0]) > 65535)) error(ins.line, `El puerto ${port} está fuera de rango (1 a 65535).`)
          break
        case 'USER':
          lastUser = { value: ins.rest, line: ins.line }
          break
        case 'ADD':
          if (!/^(https?:|git@)/.test(ins.rest) && !/\.(tar(\.(gz|xz|bz2))?|tgz)\b/.test(ins.rest)) warn(ins.line, 'Para copiar archivos de la carpeta del build usá COPY: ADD además descomprime y baja URLs, y eso sorprende.')
          break
        case 'COPY':
          if (ins.flags.from && /^\d+$/.test(ins.flags.from)) warn(ins.line, `COPY --from=${ins.flags.from} usa el número de etapa: si agregás otra, se corre. Poné nombre a la etapa (FROM ... AS build) y usá --from=build.`)
          else if (ins.flags.from && !names.has(ins.flags.from.toLowerCase()) && !ins.flags.from.includes(':') && !ins.flags.from.includes('/')) {
            const later = p.stages.slice(si + 1).some((x) => x.name === ins.flags.from.toLowerCase())
            if (later) error(ins.line, `COPY --from=${ins.flags.from}: esa etapa está más abajo; solo se puede copiar de una etapa anterior.`)
          }
          if (ins.rest.split(/\s+/).length < 2 && !ins.heredoc) error(ins.line, 'COPY necesita origen y destino: COPY origen destino.')
          break
        case 'RUN': {
          const cmd = ins.heredoc ? ins.heredoc.map((h) => h.body).join('\n') : ins.json ? ins.json.join(' ') : ins.rest
          if (/(^|[;&|]\s*)cd\s+\S+\s*(&&|;)/.test(cmd) || /^cd\s/.test(cmd)) warn(ins.line, 'Para cambiar de carpeta usá WORKDIR: el cd vale solo dentro de este RUN.')
          if (/\bsudo\b/.test(cmd)) warn(ins.line, 'No hace falta sudo en un Dockerfile: RUN corre como el usuario de USER (root si no pusiste ninguno).')
          if (/\bapt-get\s+(-\S+\s+)*install\b/.test(cmd) || /\bapt\s+(-\S+\s+)*install\b/.test(cmd)) {
            hasApt = true
            if (/\bapt\s+/.test(cmd) && !/\bapt-get\b/.test(cmd)) warn(ins.line, 'En scripts y Dockerfiles se usa apt-get: apt está pensado para usarlo a mano y avisa que su salida puede cambiar.')
            if (!/(\s|^)(-y|--yes|-qq|--assume-yes)\b/.test(cmd)) error(ins.line, 'apt-get install sin -y: en el build nadie puede contestar la pregunta y falla.')
            if (!/\bapt-get\s+update\b/.test(cmd)) warn(ins.line, 'apt-get install sin apt-get update en el mismo RUN: la imagen no trae la lista de paquetes, y si el update está en otro RUN la caché lo deja viejo.')
            if (!/--no-install-recommends/.test(cmd)) warn(ins.line, 'Agregá --no-install-recommends: sin eso apt-get instala paquetes "recomendados" que agrandan la imagen.')
            if (!/rm\s+-rf?\s+\/var\/lib\/apt\/lists/.test(cmd)) warn(ins.line, 'Borrá la lista de paquetes en el mismo RUN (&& rm -rf /var/lib/apt/lists/*): si no, queda en la capa y suma decenas de MB.')
          } else if (/\bapt-get\s+update\b/.test(cmd) && !/install/.test(cmd)) warn(ins.line, 'apt-get update solo en un RUN: queda en caché y los install de más abajo pueden usar una lista vieja. Ponelo en el mismo RUN que el install.')
          if (/\bapk\s+(-\S+\s+)*add\b/.test(cmd) && !/--no-cache/.test(cmd)) warn(ins.line, 'apk add sin --no-cache deja el índice de paquetes en la imagen: usá apk add --no-cache.')
          if (/\bpip3?\s+install\b/.test(cmd) && !/--no-cache-dir/.test(cmd)) warn(ins.line, 'pip install sin --no-cache-dir guarda la caché de descargas en la imagen: agregá --no-cache-dir.')
          if (/\bcurl\b[^|]*\|\s*(ba)?sh\b/.test(cmd)) warn(ins.line, 'Bajar un script y pasarlo directo a sh ejecuta lo que venga: mejor bajarlo, verificarlo (checksum) y después correrlo.')
          if (/\bchmod\s+(-R\s+)?777\b/.test(cmd)) warn(ins.line, 'chmod 777 deja todo escribible por cualquiera: dale permisos solo al usuario que corre la aplicación.')
          break
        }
        case 'HEALTHCHECK':
          if (!/^(CMD\s|NONE$)/i.test(ins.rest)) error(ins.line, 'HEALTHCHECK va con CMD (HEALTHCHECK --interval=30s CMD comando) o NONE.')
          for (const f of Object.keys(ins.flags)) if (!['interval', 'timeout', 'start-period', 'start-interval', 'retries'].includes(f)) error(ins.line, `HEALTHCHECK no tiene la opción --${f} (son --interval, --timeout, --start-period, --start-interval y --retries).`)
          break
        case 'SHELL':
          if (!ins.json) error(ins.line, 'SHELL va en forma JSON: SHELL ["/bin/bash", "-o", "pipefail", "-c"].')
          break
        case 'ONBUILD':
          warn(ins.line, 'ONBUILD deja instrucciones escondidas para quien use esta imagen de base; casi nunca hace falta.')
          break
      }
    }
    for (const n of ['CMD', 'ENTRYPOINT', 'HEALTHCHECK'] as const) {
      if ((counts[n] ?? 0) > 1) warn(st.instructions.filter((x) => x.name === n)[1].line, `MultipleInstructionsDisallowed: hay más de un ${n} en la etapa; solo vale el último.`)
    }
    const isLast = si === p.stages.length - 1
    if (isLast && st.from !== 'scratch' && !/distroless.*nonroot|:nonroot/.test(st.from)) {
      if (!lastUser) warn(st.line, 'La imagen final corre como root: creá un usuario y poné USER (por ejemplo USER app) antes del CMD.')
      else if (/^(root|0)(:|$)/.test(lastUser.value)) warn(lastUser.line, 'El último USER es root: la aplicación correría con todos los permisos. Terminá con un usuario sin privilegios.')
    }
    void hasApt
  })
  return { diagnostics: d.sort((a, b) => a.line - b.line), data: p }
}

/** Sustituye $VAR, ${VAR}, ${VAR:-def} y ${VAR:+alt} con los valores de ARG y ENV. */
export function expandVars(text: string, vars: Record<string, string>): string {
  // \$ queda como $ literal.
  return text.replace(/\\\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?([-+])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, a, op, word, b) => {
    if (all === '\\$') return '$'
    const name = a ?? b
    const v = vars[name]
    if (op === '-') return v ? v : word
    if (op === '+') return v ? word : ''
    return v ?? ''
  })
}

/** Lee pares clave=valor (ENV, LABEL, ARG) respetando comillas. */
export function keyValues(text: string): [string, string][] {
  const out: [string, string][] = []
  const re = /([A-Za-z_][A-Za-z0-9_.-]*)=("(?:[^"\\]|\\.)*"|'[^']*'|(?:[^\s\\]|\\.)*)/g
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*=/.test(text.trim())) {
    // Forma vieja: ENV clave valor con espacios.
    const m = /^(\S+)\s+([\s\S]*)$/.exec(text.trim())
    if (m) out.push([m[1], m[2]])
    else if (text.trim()) out.push([text.trim(), ''])
    return out
  }
  for (const m of text.matchAll(re)) out.push([m[1], m[2].replace(/^"([\s\S]*)"$/, '$1').replace(/^'([\s\S]*)'$/, '$1').replace(/\\(.)/g, '$1')])
  return out
}
