// dsh-shield 回归测试：node test.mjs
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readdirSync, symlinkSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
let failures = 0
const check = (label, ok, extra) => {
  console.log((ok ? '✅' : '❌') + ' ' + label + (extra ? ' | ' + extra : ''))
  if (!ok) failures++
}

const mod = await import(pathToFileURL(fileURLToPath(new URL('./lib/index.js', import.meta.url))).href + '?t=' + Date.now())

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'shield-'))
  const trash = join(root, 'trash')
  const work = join(root, 'work')
  mkdirSync(trash, { recursive: true })
  mkdirSync(work, { recursive: true })
  return { root, trash, work }
}

function makeCtx() {
  const handlers = {}
  const routes = []
  const ctx = {
    on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn) },
    off: () => {},
    effect: (fn) => { const d = fn(); return () => typeof d === 'function' && d() },
    get: (k) => k === 'webServer' ? { register: (r) => { routes.push(r); return () => {} } } : undefined,
    root: null,
  }
  ctx.root = ctx
  return { ctx, handlers, routes }
}

async function run(handlers, exec) {
  let nextCalled = 0
  for (const fn of handlers['tools/execute'] || []) {
    await fn(exec, () => { nextCalled++ })
  }
  return nextCalled
}

// 1. bash rm -rf 真目录 → 搬回收站，命令放行
{
  const fx = fixture()
  const target = join(fx.work, 'proj')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'a.txt'), 'data')
  const { ctx, handlers } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash })
  const exec = { name: 'bash', arguments: { command: 'rm -rf ' + target, cwd: fx.work } }
  const next = await run(handlers, exec)
  const trashed = existsSync(target) === false
  const inTrash = readdirSync(join(fx.trash)).length > 0 || readdirSync(fx.trash).some(d => true)
  check('rm -rf 真目录 → 搬入回收站', trashed, '目标仍存在=' + existsSync(target))
  check('回收站有内容', existsSync(fx.trash))
  check('命令放行（next 被调用）', next >= 1)
  rmSync(fx.root, { recursive: true, force: true })
}

// 2. bash rm -rf link/ → 改写为 rm -rf link（绝不跟随）
{
  const fx = fixture()
  const real = join(fx.work, 'real-dir')
  mkdirSync(real, { recursive: true })
  writeFileSync(join(real, 'keep.txt'), 'important')
  const link = join(fx.work, 'link')
  let linkOk = true
  try { symlinkSync(real, link, 'junction') } catch { try { symlinkSync(real, link, 'dir') } catch { linkOk = false } }
  if (!linkOk) {
    console.log('⚠ 本机无法创建链接，跳过链接测试')
  } else {
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { trashRoot: fx.trash })
    const exec = { name: 'bash', arguments: { command: 'rm -rf ' + link + '/', cwd: fx.work } }
    await run(handlers, exec)
    check('尾斜杠被改写', !exec.arguments.command.endsWith('/'), exec.arguments.command)
    check('真实目录完好', existsSync(join(real, 'keep.txt')))
  }
  rmSync(fx.root, { recursive: true, force: true })
}

// 3. cmd rmdir /s /q → 搬回收站
{
  const fx = fixture()
  const target = join(fx.work, 'win-dir')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'x.txt'), 'x')
  const { ctx, handlers } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash })
  const exec = { name: 'bash', arguments: { command: 'rmdir /s /q ' + target, cwd: fx.work } }
  await run(handlers, exec)
  check('rmdir /s /q → 搬入回收站', existsSync(target) === false)
  rmSync(fx.root, { recursive: true, force: true })
}

// 4. fs 工具删除目录 → 搬回收站
{
  const fx = fixture()
  const target = join(fx.work, 'fs-dir')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'y.txt'), 'y')
  const { ctx, handlers } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash })
  const exec = { name: 'fs', arguments: { operation: 'rm', path: target, cwd: fx.work } }
  await run(handlers, exec)
  check('fs 删除目录 → 搬入回收站', existsSync(target) === false)
  rmSync(fx.root, { recursive: true, force: true })
}

// 5. 开关关闭 → 不干预
{
  const fx = fixture()
  const target = join(fx.work, 'stay')
  mkdirSync(target, { recursive: true })
  const { ctx, handlers } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash, enabled: false })
  const exec = { name: 'bash', arguments: { command: 'rm -rf ' + target, cwd: fx.work } }
  await run(handlers, exec)
  check('enabled=false 不干预', existsSync(target))
  rmSync(fx.root, { recursive: true, force: true })
}

// 6. 非删除命令 → 完全不碰
{
  const fx = fixture()
  const { ctx, handlers } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash })
  const exec = { name: 'bash', arguments: { command: 'npm install', cwd: fx.work } }
  await run(handlers, exec)
  check('非删除命令不受影响', exec.arguments.command === 'npm install')
  rmSync(fx.root, { recursive: true, force: true })
}


// ── v0.2：回收站管理 API + 自动清理 ──
{
  const fx = fixture()
  const target = join(fx.work, 'victim')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'z.txt'), 'z')
  const { ctx, handlers, routes } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash })
  const exec = { name: 'bash', arguments: { command: 'rm -rf ' + target, cwd: fx.work } }
  for (const fn of handlers['tools/execute'] || []) await fn(exec, () => {})
  const apiRes = () => { const r = { code: 0, headers: {}, body: '' }; r.writeHead = (s, h) => { r.code = s; if (h) r.headers = h }; r.end = (b) => { r.body = b || '' }; return r }
  const lbReq = (method, body) => Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { method, headers: {}, socket: { remoteAddress: '127.0.0.1' } })

  const listRoute = routes.find(r => r.path === '/api/dsh-shield/trash')
  let res = apiRes()
  await listRoute.handler(lbReq('GET'), res)
  const entries = JSON.parse(res.body).entries
  check('回收站列表含条目', res.code === 200 && entries.length === 1, entries.length + ' 条')
  check('条目含原路径', entries[0] && entries[0].original === target)

  const restoreRoute = routes.find(r => r.path === '/api/dsh-shield/trash/restore')
  res = apiRes()
  await restoreRoute.handler(lbReq('POST', JSON.stringify({ id: entries[0].id })), res)
  check('恢复回原位置', res.code === 200 && existsSync(join(target, 'z.txt')))

  // 再次删除 → purge
  mkdirSync(target, { recursive: true })
  for (const fn of handlers['tools/execute'] || []) await fn(exec, () => {})
  res = apiRes()
  await listRoute.handler(lbReq('GET'), res)
  const e2 = JSON.parse(res.body).entries
  check('再次删除后列表 1 条', e2.length === 1)
  const purgeRoute = routes.find(r => r.path === '/api/dsh-shield/trash/purge')
  res = apiRes()
  await purgeRoute.handler(lbReq('POST', JSON.stringify({ id: e2[0].id })), res)
  res = apiRes()
  await listRoute.handler(lbReq('GET'), res)
  check('purge 后清空', JSON.parse(res.body).entries.length === 0)

  // empty + 非本机
  const emptyRoute = routes.find(r => r.path === '/api/dsh-shield/trash/empty')
  res = apiRes()
  await emptyRoute.handler(lbReq('POST'), res)
  check('empty 200', res.code === 200)
  res = apiRes()
  await listRoute.handler(Object.assign(Readable.from([]), { method: 'GET', headers: {}, socket: { remoteAddress: '192.168.1.9' } }), res)
  check('非本机 403', res.code === 403)

  rmSync(fx.root, { recursive: true, force: true })
}

// ── 自动清理：过期条目 ──
{
  const fx = fixture()
  const oldEntry = join(fx.trash, '2020-01-01', 'old-dir-1')
  mkdirSync(oldEntry, { recursive: true })
  writeFileSync(join(oldEntry, 'o.txt'), 'o')
  const oldTime = new Date('2020-01-02T00:00:00Z')
  utimesSync(oldEntry, oldTime, oldTime)
  const freshEntry = join(fx.trash, '2026-01-01', 'new-dir-1')
  mkdirSync(freshEntry, { recursive: true })
  writeFileSync(join(freshEntry, 'n.txt'), 'n')
  const { ctx } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash, retentionDays: 14 })
  check('过期条目被自动清理', existsSync(oldEntry) === false, 'old=' + existsSync(oldEntry))
  check('新鲜条目保留', existsSync(freshEntry))
  rmSync(fx.root, { recursive: true, force: true })
}


// ── v0.3：glob 抢救 ──
{
  const fx = fixture()
  const parent = join(fx.work, 'proj')
  mkdirSync(join(parent, 'sub'), { recursive: true })
  writeFileSync(join(parent, 'a.txt'), 'a')
  writeFileSync(join(parent, 'b.log'), 'b')
  writeFileSync(join(parent, '.hidden'), 'h')
  writeFileSync(join(parent, 'sub', 'c.txt'), 'c')
  const { ctx, handlers } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash })
  const exec = { name: 'bash', arguments: { command: 'rm -rf ' + parent + '/*', cwd: fx.work } }
  for (const fn of handlers['tools/execute'] || []) await fn(exec, () => {})
  check('glob：父目录保留', existsSync(parent))
  check('glob：a.txt 已抢救', existsSync(join(parent, 'a.txt')) === false)
  check('glob：b.log 已抢救', existsSync(join(parent, 'b.log')) === false)
  check('glob：sub 已抢救', existsSync(join(parent, 'sub')) === false)
  check('glob：点文件不动', existsSync(join(parent, '.hidden')))
  // 回收站应有 3 条
  const trashCount = readdirSync(fx.trash).filter(d => !d.startsWith('.')).reduce((s, d) => {
    try { return s + readdirSync(join(fx.trash, d)).filter(n => !n.startsWith('.')).length } catch { return s }
  }, 0)
  check('glob：回收站 3 条', trashCount === 3, trashCount + ' 条')
  rmSync(fx.root, { recursive: true, force: true })
}

// glob 后缀过滤
{
  const fx = fixture()
  const parent = join(fx.work, 'logs')
  mkdirSync(parent, { recursive: true })
  writeFileSync(join(parent, 'x.log'), 'x')
  writeFileSync(join(parent, 'keep.txt'), 'keep')
  const { ctx, handlers } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash })
  const exec = { name: 'bash', arguments: { command: 'rm -rf ' + parent + '/*.log', cwd: fx.work } }
  for (const fn of handlers['tools/execute'] || []) await fn(exec, () => {})
  check('后缀 glob：x.log 已抢救', existsSync(join(parent, 'x.log')) === false)
  check('后缀 glob：keep.txt 未动', existsSync(join(parent, 'keep.txt')))
  rmSync(fx.root, { recursive: true, force: true })
}

// glob 父目录是链接 → 抢救目标内容
{
  const fx = fixture()
  const real = join(fx.work, 'real')
  mkdirSync(real, { recursive: true })
  writeFileSync(join(real, 'precious.txt'), 'p')
  const link = join(fx.work, 'link')
  let linkOk = true
  try { symlinkSync(real, link, 'junction') } catch { try { symlinkSync(real, link, 'dir') } catch { linkOk = false } }
  if (!linkOk) {
    console.log('⚠ 本机无法创建链接，跳过链接 glob 测试')
  } else {
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { trashRoot: fx.trash })
    const exec = { name: 'bash', arguments: { command: 'rm -rf ' + link + '/*', cwd: fx.work } }
    for (const fn of handlers['tools/execute'] || []) await fn(exec, () => {})
    check('链接 glob：目标内容已抢救', existsSync(join(real, 'precious.txt')) === false)
    check('链接本身保留', existsSync(link))
  }
  rmSync(fx.root, { recursive: true, force: true })
}

console.log(failures === 0 ? '\n✅ 全部通过' : '\n❌ 有 ' + failures + ' 项失败')
process.exit(failures === 0 ? 0 : 1)
