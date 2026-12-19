import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { ReaMcpClient, McpRpcError } from '../src/mcp-stdio.js'

const fixture = fileURLToPath(new URL('./fixtures/fake-rea.mjs', import.meta.url))
function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-client-'))
  const startLog = path.join(dir, 'starts.log')
  const env = { ...process.env, REA_MCP_HOME: dir, REA_MCP_ENTRY: fixture, FAKE_REA_START_LOG: startLog }
  const client = new ReaMcpClient({ env, log: () => {}, ...options })
  return { client, dir, startLog, starts: () => fs.existsSync(startLog) ? fs.readFileSync(startLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length : 0 }
}
async function stop(client) {
  const child = client.child
  if (!child || child.exitCode !== null) return
  const exited = once(child, 'exit')
  client.close()
  await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('fixture did not exit')), 5000).unref())])
}

test('client is lazy, paginates the catalog, calls tools, and reuses its process', async (t) => {
  const s = setup(); t.after(async () => { await stop(s.client); fs.rmSync(s.dir, { recursive: true, force: true }) })
  assert.equal(s.starts(), 0); assert.equal(s.client.running, false); assert.equal(s.client.catalogDirty, true)
  const tools = await s.client.listTools()
  assert.deepEqual(tools.map(x => x.name), ['echo', 'echo/odd name', 'fail', 'slow', 'crash', 'mutate'])
  assert.equal(s.starts(), 1); assert.equal(s.client.running, true); assert.equal(s.client.catalogDirty, false)
  const result = await s.client.callTool('echo', { message: 'hi' })
  assert.equal(result.content[0].text, 'echo:hi'); assert.deepEqual(result.structuredContent, { echoed: 'hi' })
  const odd = await s.client.callTool('echo/odd name', {})
  assert.equal(odd.content[1].resource.text, 'resource body')
  assert.equal((await s.client.listTools()).length, 6); assert.equal(s.starts(), 1)
})

test('protocol errors preserve RPC code, timeouts reject, and aborts send cancellation', async (t) => {
  const s = setup({ callTimeoutMs: 70, controlTimeoutMs: 2000 }); t.after(async () => { await stop(s.client); fs.rmSync(s.dir, { recursive: true, force: true }) })
  await assert.rejects(s.client.callTool('missing', {}), (error) => error instanceof McpRpcError && error.code === -32602 && /unknown fixture tool/.test(error.message))
  assert.equal((await s.client.listTools()).length, 6)
  await assert.rejects(s.client.callTool('slow', {}), /tools\/call timed out after 70 ms/)
  const already = new AbortController(); already.abort()
  await assert.rejects(s.client.callTool('echo', {}, { signal: already.signal }), { name: 'AbortError' })
  const controller = new AbortController(); setTimeout(() => controller.abort(), 15)
  await assert.rejects(s.client.callTool('slow', {}, { signal: controller.signal }), { name: 'AbortError' })
  assert.equal((await s.client.callTool('echo', { message: 'still alive' })).content[0].text, 'echo:still alive')
})

test('server crash rejects in-flight calls and the next request starts a fresh process', async (t) => {
  const s = setup(); t.after(async () => { await stop(s.client); fs.rmSync(s.dir, { recursive: true, force: true }) })
  assert.equal((await s.client.listTools()).length, 6); assert.equal(s.starts(), 1)
  await assert.rejects(s.client.callTool('crash', {}), /REA server exited \(code 3\)/)
  assert.equal(s.client.running, false); assert.equal(s.client.catalogDirty, true)
  assert.equal((await s.client.listTools()).length, 6); assert.equal(s.starts(), 2)
  assert.equal((await s.client.callTool('echo', { message: 'after' })).content[0].text, 'echo:after')
})

test('tools/list_changed marks the cached catalog stale and the next list refreshes descriptions', async (t) => {
  const s = setup(); t.after(async () => { await stop(s.client); fs.rmSync(s.dir, { recursive: true, force: true }) })
  const before = await s.client.listTools()
  assert.equal(before[0].description, 'Echo a message back to the caller.')
  assert.equal((await s.client.callTool('mutate', {})).content[0].text, 'mutated')
  assert.equal(s.client.catalogDirty, true)
  const after = await s.client.listTools()
  assert.equal(after[0].description, 'Updated echo description.'); assert.equal(s.client.catalogDirty, false); assert.equal(s.starts(), 1)
})

test('close rejects pending work, is idempotent, and refuses new work', async (t) => {
  const s = setup({ callTimeoutMs: 5000 }); t.after(() => fs.rmSync(s.dir, { recursive: true, force: true }))
  await s.client.listTools()
  const pending = s.client.callTool('slow', {})
  await new Promise((resolve) => setImmediate(resolve))
  const child = s.client.child; const exited = once(child, 'exit')
  const rejected = assert.rejects(pending, /REA lazy client closed/)
  s.client.close(); s.client.close(); await exited
  await rejected
  await assert.rejects(s.client.ensureReady(), /has been closed/)
  assert.equal(s.client.running, false)
})
