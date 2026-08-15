/**
 * dsh-shield — 脱手模式安全网（零审批、零弹窗）。
 *
 * 在 tools/execute 中间件里做三件事：
 *   1. 目录删除先进回收站：bash 的 rm -r/-rf、cmd 的 rmdir/rd/del /s、fs 工具的
 *      目录删除，执行前把目标目录 rename 到 trashRoot（同卷瞬时完成）。
 *      命令照常执行，但已无目录可删——即使 agent 删错了，回收站里完好无损。
 *   2. 链接绝不跟随：目标路径（或尾斜杠路径）是符号链接/junction 时，
 *      改写命令去掉尾斜杠（rm -rf link 只删链接本身）。
 *   3. 全程只记录不拦截：agent 体验与脱手模式完全一致。
 *
 * 配置（profile 补丁层，均可省略）：
 *   trashRoot    回收站根目录（默认 $DSH_HOME/trash）
 *   enabled      开关（默认 true）
 *   trashCapBytes 超过该大小的目录跳过搬运（默认 2GB，rename 本身瞬时但保守起见）
 */
import { existsSync, mkdirSync, renameSync, lstatSync, readdirSync, statSync, rmSync, readFileSync, writeFileSync, appendFileSync, realpathSync } from 'node:fs'
import { join, resolve, dirname, isAbsolute, basename } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'

export const name = 'dsh-shield'
export const inject = []

function dshHome() {
  return process.env.DSH_HOME || join(process.env.USERPROFILE || homedir(), '.dsh')
}

function log(config, msg) {
  try {
    const p = join(config.trashRoot || join(dshHome(), 'trash'), 'shield.log')
    mkdirSync(dirname(p), { recursive: true })
    appendFileSync(p, new Date().toISOString() + ' ' + msg + '\n')
  } catch { /* 绝不抛出 */ }
  try { console.log('[dsh-shield] ' + msg) } catch { /* */ }
}

function isLink(p) {
  try { return lstatSync(p).isSymbolicLink() } catch { return false }
}

function isDir(p) {
  try { return lstatSync(p).isDirectory() } catch { return false }
}

function isJunction(p) {
  // Windows junction 表现为 reparse point 的目录；用 lstat 判断 symlink 之外，
  // 再用 realpath 差异判断 junction（junction 的 realpath 指向目标）
  try {
    const st = lstatSync(p)
    if (st.isSymbolicLink()) return true
    return false
  } catch { return false }
}

/** 把目录搬进回收站；成功返回 true */
function trashDir(config, abs) {
  if (!isDir(abs) || isLink(abs)) return false
  const trashRoot = config.trashRoot || join(dshHome(), 'trash')
  try {
    const cap = config.trashCapBytes ?? 2 * 1024 * 1024 * 1024
    if (dirSizeEstimate(abs) > cap) { log(config, '跳过搬运（超上限）: ' + abs); return false }
    if (config.trashMode === 'system') {
      if (systemRecycle(config, abs)) { log(config, '已送入系统回收站: ' + abs); return true }
      log(config, '系统回收站失败，回落目录模式: ' + abs)
    }
    const day = new Date().toISOString().slice(0, 10)
    const target = join(trashRoot, day, basename(abs) + '-' + Date.now())
    mkdirSync(dirname(target), { recursive: true })
    renameSync(abs, target)
    manifestAdd(config, target, abs)
    log(config, '目录已搬入回收站: ' + abs + ' → ' + target)
    return true
  } catch (e) {
    log(config, '搬运失败（放行原命令）: ' + abs + ' ' + e.message)
    return false
  }
}

function systemRecycle(config, abs) {
  try {
    const { spawnSync } = requireChild()
    const ps = "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('" + abs.replace(/'/g, "''") + "', 'OnlyErrorDialogs', 'SendToRecycleBin')"
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 30000 })
    return r.status === 0 && !existsSync(abs)
  } catch { return false }
}

function manifestPath(config) {
  return join(config.trashRoot || join(dshHome(), 'trash'), '.manifest.json')
}

function manifestAdd(config, target, original) {
  try {
    const p = manifestPath(config)
    const m = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {}
    m[basename(target)] = { original, movedAt: new Date().toISOString() }
    writeFileSync(p, JSON.stringify(m, null, 2))
  } catch { /* */ }
}

function manifestDel(config, name) {
  try {
    const p = manifestPath(config)
    if (!existsSync(p)) return
    const m = JSON.parse(readFileSync(p, 'utf8'))
    delete m[name]
    writeFileSync(p, JSON.stringify(m, null, 2))
  } catch { /* */ }
}

/** 自动清理：超 retentionDays 或超 maxTrashBytes 的条目按最旧优先删除 */
function autoClean(config) {
  try {
    const trashRoot = config.trashRoot || join(dshHome(), 'trash')
    if (!existsSync(trashRoot)) return
    const retentionMs = (config.retentionDays ?? 14) * 86400e3
    const maxBytes = config.maxTrashBytes ?? 5 * 1024 * 1024 * 1024
    const manifest = existsSync(manifestPath(config)) ? JSON.parse(readFileSync(manifestPath(config), 'utf8')) : {}
    const entries = []
    for (const day of readdirSync(trashRoot)) {
      const dp = join(trashRoot, day)
      if (!isDir(dp) || day.startsWith('.')) continue
      for (const name of readdirSync(dp)) {
        const p = join(dp, name)
        try {
          const st = statSync(p)
          // 以「入站时间」计时（rename 保留原 mtime，不能用 mtime 判龄）
          const movedAt = manifest[name]?.movedAt ? new Date(manifest[name].movedAt).getTime() : st.mtimeMs
          entries.push({ p, name, mtime: movedAt, size: st.size })
        } catch { /* */ }
      }
    }
    entries.sort((a, b) => a.mtime - b.mtime)
    const now = Date.now()
    let total = entries.reduce((s, e) => s + e.size, 0)
    let removed = 0
    for (const e of entries) {
      const tooOld = now - e.mtime > retentionMs
      const tooBig = total > maxBytes
      if (!tooOld && !tooBig) break
      try {
        rmSync(e.p, { recursive: true, force: true })
        manifestDel(config, e.name)
        total -= e.size
        removed++
      } catch { /* */ }
    }
    if (removed > 0) log(config, '自动清理 ' + removed + ' 个过期/超额条目')
  } catch (e) { log(config, '自动清理出错: ' + e.message) }
}

/** 回收站条目列表（供 API/UI） */
function listTrash(config) {
  const out = []
  try {
    const trashRoot = config.trashRoot || join(dshHome(), 'trash')
    if (!existsSync(trashRoot)) return out
    const manifest = existsSync(manifestPath(config)) ? JSON.parse(readFileSync(manifestPath(config), 'utf8')) : {}
    for (const day of readdirSync(trashRoot)) {
      const dp = join(trashRoot, day)
      if (!isDir(dp) || day.startsWith('.')) continue
      for (const name of readdirSync(dp)) {
        const p = join(dp, name)
        try {
          const st = statSync(p)
          out.push({ id: name, day, original: manifest[name]?.original || '', movedAt: manifest[name]?.movedAt || st.mtime.toISOString(), size: st.size, isDir: st.isDirectory() })
        } catch { /* */ }
      }
    }
  } catch { /* */ }
  return out.sort((a, b) => String(b.movedAt).localeCompare(String(a.movedAt)))
}

function dirSizeEstimate(abs) {
  // 快速估算：只数一级条目总字节（避免深遍历拖慢工具链）
  try {
    let total = 0
    for (const f of readdirSync(abs)) {
      try { total += statSync(join(abs, f)).size } catch { /* */ }
      if (total > 4 * 1024 * 1024 * 1024) break
    }
    return total
  } catch { return 0 }
}

/** 解析 bash 风格命令中的删除目标路径（rm -r/-rf 单路径，尽力而为） */
function parseRmTargets(cmd) {
  const out = []
  const m = cmd.match(new RegExp('(?:^|[;&|])\\s*rm\\s+(-[a-zA-Z]*r[a-zA-Z]*f?|--recursive(?:=\\S+)?)\\s+([^\\s;&|]+)'))
  if (!m) return out
  const raw = m[2]
  const clean = raw.replace(/^["']|["']$/g, '')
  if (!clean || clean.startsWith('-')) return out
    const star = clean.indexOf('*')
  if (star >= 0) {
    out.push({ kind: 'glob', parent: clean.slice(0, star).replace(/[\\/]+$/, '') || '.', pattern: clean.slice(star) })
  } else {
    out.push({ kind: 'path', value: clean })
  }
  return out
}

/** 解析 cmd 风格删除目标（rmdir/rd /s、del /s） */
function parseCmdDelTargets(cmd) {
  const out = []
  const m = cmd.match(new RegExp('(?:^|&)\\s*(?:rmdir|rd|del)\\s+(\\/[sq]\\s+)*["\']?([^"\'\\s&]+)["\']?', 'i'))
  if (!m || !m[2]) return out
  const clean = m[2]
  const star = clean.indexOf('*')
  if (star >= 0) {
    out.push({ kind: 'glob', parent: clean.slice(0, star).replace(/[\\/]+$/, '') || '.', pattern: clean.slice(star) })
  } else {
    out.push({ kind: 'path', value: clean })
  }
  return out
}

function realpathSyncCompat(p) {
  return realpathSync(p)
}

function globToRe(pattern) {
  // 零正则实现：'*' 匹配非点文件；'*.ext' 按后缀匹配；其他一律全匹配
  if (pattern === '*') {
    return { test: function (c) { return c.charAt(0) !== '.' } }
  }
  if (pattern.indexOf('*.') === 0 && pattern.length > 2) {
    var ext = pattern.slice(2)
    return { test: function (c) { return c.length > ext.length && c.slice(-ext.length) === ext } }
  }
  return { test: function () { return true } }
}

/** 单个文件/链接搬进回收站（rename，绝不跟随链接） */
function moveToTrash(config, abs) {
  const trashRoot = config.trashRoot || join(dshHome(), 'trash')
  const day = new Date().toISOString().slice(0, 10)
  const target = join(trashRoot, day, basename(abs) + '-' + Date.now())
  mkdirSync(dirname(target), { recursive: true })
  renameSync(abs, target)
  manifestAdd(config, target, abs)
  log(config, '已搬入回收站: ' + abs + ' → ' + target)
}

/** 把相对路径按 cwd 转绝对 */
function toAbs(p, cwd) {
  if (isAbsolute(p)) return p
  return resolve(cwd || process.cwd(), p)
}

export function apply(ctx, config = {}) {
  try {
    if (config.enabled === false) return
    const trashRoot = config.trashRoot || join(dshHome(), 'trash')
    mkdirSync(trashRoot, { recursive: true })
    const cfg = { ...config, trashRoot }

    ctx.on('tools/execute', async (exec, next) => {
      try {
        const args = exec.arguments || {}
        const tool = exec.name
        if (tool === 'bash' || tool === 'shell' || tool === 'pwsh' || tool === 'cmd') {
          const cmd = String(args.command || args.cmd || args.input || '')
          if (!cmd) return next()
          const cwd = args.cwd || process.cwd()
          let targets = [...parseRmTargets(cmd), ...parseCmdDelTargets(cmd)]
          let touched = false
          for (const t of targets) {
            // ── glob 场景：抢救目录内容 ──
            if (t && t.kind === 'glob') {
              let absParent = toAbs(t.parent, cwd)
              // 父目录是链接：命令会顺着链接删目标内容 → 对目标内容做抢救
              if (isLink(absParent)) {
                try { absParent = realpathSyncCompat(absParent) } catch { continue }
              }
              if (!isDir(absParent)) continue
              let children = []
              try { children = readdirSync(absParent) } catch { continue }
              const re = globToRe(t.pattern)
              let moved = 0
              for (const c of children) {
                if (!re.test(c)) continue
                const cp = join(absParent, c)
                try {
                  if (isLink(cp)) { moveToTrash(cfg, cp); moved++; continue }
                  if (isDir(cp)) { if (trashDir(cfg, cp)) moved++; continue }
                  moveToTrash(cfg, cp); moved++
                } catch { /* */ }
              }
              if (moved > 0) { touched = true; log(cfg, 'glob 抢救 ' + moved + ' 项: ' + t.parent + '/' + t.pattern) }
              continue
            }
            const abs = toAbs(t.value, cwd)
            // 链接：尾斜杠跟随风险 → 改写为无尾斜杠（只删链接）
            if (isLink(abs) && /[\\/]$/.test(t.value)) {
              const fixed = t.value.replace(/[\\/]+$/, '')
              if (cmd.includes(t.value)) {
                exec.arguments.command = cmd.split(t.value).join(fixed)
                exec.arguments.cmd = exec.arguments.cmd && exec.arguments.cmd.split(t.value).join(fixed)
                log(cfg, '链接改写（防跟随）: ' + t.value + ' → ' + fixed)
                touched = true
              }
              continue
            }
            // 真目录 → 先搬回收站
            if (isDir(abs) && !isLink(abs)) {
              if (trashDir(cfg, abs)) touched = true
            }
          }
          if (touched) log(cfg, '已干预命令: ' + cmd.slice(0, 120))
          return next()
        }
        if (tool === 'fs') {
          // fs 工具删除目录：operation 为 rm/delete/remove 时抢救
          const op = String(args.operation || args.action || '')
          if (/^(rm|remove|delete)$/i.test(op)) {
            const p = args.path || args.target
            if (typeof p === 'string' && p) {
              const abs = toAbs(p, args.cwd || process.cwd())
              if (isDir(abs) && !isLink(abs)) trashDir(cfg, abs)
            }
          }
          return next()
        }
        return next()
      } catch (e) {
        log(cfg, '中间件异常（放行）: ' + e.message)
        return next()
      }
    })
    log(cfg, 'shield 已挂载，回收站: ' + trashRoot)

    // ── 回收站管理 API（仅本机）──
    const JSON_H = { 'content-type': 'application/json; charset=utf-8' }
    const isLoopback = (req) => {
      const a = req && req.socket && req.socket.remoteAddress
      return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
    }
    const reply = (res, code, obj) => { res.writeHead(code, JSON_H); res.end(JSON.stringify(obj)) }
    const readBody = async (req) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      return Buffer.concat(chunks).toString('utf8')
    }
    const entryPath = (day, name) => join(trashRoot, day, name)
    let routesRegistered = false
    const registerRoutes = () => {
      if (routesRegistered) return
      const webServer = ctx.get && ctx.get('webServer')
      if (!webServer) return
      routesRegistered = true
      const admin = (handler) => (req, res) => {
        if (!isLoopback(req)) return reply(res, 403, { ok: false, error: 'loopback only' })
        return handler(req, res)
      }
      try {
        ctx.effect(() => webServer.register({ kind: 'exact', path: '/api/dsh-shield/trash', handler: admin((_req, res) => {
          reply(res, 200, { ok: true, entries: listTrash(cfg), mode: cfg.trashMode || 'dir' })
        }) }), 'dsh-shield: trash list route')
        ctx.effect(() => webServer.register({ kind: 'exact', path: '/api/dsh-shield/trash/restore', handler: admin(async (req, res) => {
          try {
            const body = JSON.parse(await readBody(req) || '{}')
            const id = String(body.id || '')
            if (!/^[\w.@ -]+$/.test(id)) return reply(res, 400, { ok: false, error: 'bad id' })
            const list = listTrash(cfg)
            const entry = list.find((e) => e.id === id)
            if (!entry) return reply(res, 404, { ok: false, error: 'entry not found' })
            if (entry.original && existsSync(entry.original)) return reply(res, 409, { ok: false, error: '原位置已被占用: ' + entry.original })
            const src = entryPath(entry.day, entry.id)
            const dst = entry.original || join(trashRoot, 'restored-' + id)
            mkdirSync(dirname(dst), { recursive: true })
            renameSync(src, dst)
            manifestDel(cfg, entry.id)
            log(cfg, '回收站恢复: ' + id + ' → ' + dst)
            reply(res, 200, { ok: true, restoredTo: dst })
          } catch (e) { reply(res, 500, { ok: false, error: e.message }) }
        }) }), 'dsh-shield: trash restore route')
        ctx.effect(() => webServer.register({ kind: 'exact', path: '/api/dsh-shield/trash/purge', handler: admin(async (req, res) => {
          try {
            const body = JSON.parse(await readBody(req) || '{}')
            const id = String(body.id || '')
            if (!/^[\w.@ -]+$/.test(id)) return reply(res, 400, { ok: false, error: 'bad id' })
            const list = listTrash(cfg)
            const entry = list.find((e) => e.id === id)
            if (!entry) return reply(res, 404, { ok: false, error: 'entry not found' })
            rmSync(entryPath(entry.day, entry.id), { recursive: true, force: true })
            manifestDel(cfg, entry.id)
            log(cfg, '回收站删除（永久）: ' + id)
            reply(res, 200, { ok: true })
          } catch (e) { reply(res, 500, { ok: false, error: e.message }) }
        }) }), 'dsh-shield: trash purge route')
        ctx.effect(() => webServer.register({ kind: 'exact', path: '/api/dsh-shield/trash/empty', handler: admin((_req, res) => {
          try {
            for (const e of listTrash(cfg)) {
              rmSync(entryPath(e.day, e.id), { recursive: true, force: true })
              manifestDel(cfg, e.id)
            }
            log(cfg, '回收站已清空')
            reply(res, 200, { ok: true })
          } catch (e) { reply(res, 500, { ok: false, error: e.message }) }
        }) }), 'dsh-shield: trash empty route')
      } catch (e) { log(cfg, '管理路由注册失败: ' + e.message) }
    }
    registerRoutes()
    const eventsCtx = ctx.root || ctx
    eventsCtx.on('internal/service', registerRoutes)

    // ── 自动清理：启动时 + 每 24 小时 ──
    autoClean(cfg)
    const cleanTimer = setInterval(() => autoClean(cfg), 24 * 3600e3)
    ctx.effect(() => () => {
      clearInterval(cleanTimer)
      eventsCtx.off('internal/service', registerRoutes)
    }, 'dsh-shield: cleaner')
  } catch (e) {
    try { console.error('[dsh-shield] init failed: ' + e.message) } catch { /* */ }
  }
}
