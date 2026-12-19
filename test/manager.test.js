import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { ReaToolManager, META_TOOL_NAME } from '../src/manager.js'
import { ReaMcpClient } from '../src/mcp-stdio.js'

const tool = (name, description) => ({ name, description, inputSchema: { type: 'object', properties: { message: { type: 'string' }, mode: { type: 'string', pattern: '^[a-z]+$' } } } })
const defaultTools = () => [tool('binary_session', 'Inspect an ELF or PE binary and report analyzer availability.'), tool('apk_decode', 'Decode APK resources and the Android manifest.'), tool('frida_attach', 'Attach Frida to a running process.'), ...Array.from({ length: 25 }, (_, i) => tool('tool_' + String(i).padStart(2, '0'), 'Generic utility number ' + i))]
class FakeHost {
  constructor() { this.rootDefs = new Map(); this.agentDefs = new WeakMap(); this.scopeByAgent = new WeakMap() }
  registerRoot(def) { this.rootDefs.set(def.name, def); let live = true; return () => { if (!live) return; live = false; if (this.rootDefs.get(def.name) === def) this.rootDefs.delete(def.name) } }
  createAgentScope(agent) {
    const defs = new Map(); this.agentDefs.set(agent, defs)
    const scope = { ctx: { tools: { register: (def) => { defs.set(def.name, def); let live = true; return () => { if (!live) return; live = false; if (defs.get(def.name) === def) defs.delete(def.name) } } } }, disposed: false, disposeCount: 0, dispose: () => { scope.disposed = true; scope.disposeCount++; for (const name of [...defs.keys()]) { const d = defs.get(name); const entry = d; void entry } defs.clear() } }
    this.scopeByAgent.set(agent, scope); return scope
  }
  names(agent) { return [...(agent ? this.agentDefs.get(agent)?.keys() ?? [] : this.rootDefs.keys())].sort() }
  get(agent, name) { return (agent ? this.agentDefs.get(agent) : this.rootDefs).get(name) }
}
class FakeClient {
  constructor(tools = defaultTools()) { this.tools = tools; this.running = false; this.catalogDirty = true; this.listCalls = 0; this.calls = []; this.closed = false; this.failList = false }
  async listTools() { this.listCalls++; this.running = true; if (this.failList) throw new Error('fake list failure'); this.catalogDirty = false; return structuredClone(this.tools) }
  async callTool(name, args, options) { this.calls.push({ name, args, options }); if (name === 'fail') return { isError: true, content: [{ type: 'text', text: 'expected tool failure' }] }; return { content: [{ type: 'text', text: 'result:' + name + ':' + JSON.stringify(args) }], structuredContent: { ok: true } } }
  close() { this.closed = true; this.running = false }
}
function setupManager(tools = defaultTools()) {
  const host = new FakeHost(), client = new FakeClient(tools), logs = []
  const manager = new ReaToolManager({ client, createAgentScope: (agent) => host.createAgentScope(agent), register: (scopeCtx, def) => scopeCtx ? scopeCtx.tools.register(def) : host.registerRoot(def), log: (m) => logs.push(m) })
  return { host, client, logs, manager }
}

test('boot registers only the meta-tool and starts neither the client nor a catalog fetch', async () => {
  const { host, client, manager } = setupManager(); manager.start(); manager.start()
  assert.deepEqual(host.names(), [META_TOOL_NAME]); assert.equal(host.rootDefs.size, 1); assert.equal(client.listCalls, 0); assert.equal(client.running, false)
  const meta = host.get(null, META_TOOL_NAME)
  assert.equal(meta.output.schema.type, 'string'); assert.equal(meta.parameters.additionalProperties, false)
  const banned = new Set(['pattern', 'format', 'maxItems', 'minItems', 'minimum', 'maximum'])
  const walk = (v) => { if (!v || typeof v !== 'object') return; for (const [k, x] of Object.entries(v)) { assert.equal(banned.has(k), false, 'unsupported schema keyword ' + k); walk(x) } }; walk(meta.parameters)
  assert.equal(manager.metaTool.description.includes('mcp__rea__<name>'), true)
  await assert.rejects(manager.executeMeta({ action: 'loaded' }, {}), /requires an agent context/)
  assert.equal(client.listCalls, 0)
})

test('search starts lazily, returns a bounded shortlist without schemas, and validates arguments first', async () => {
  const { host, client, manager } = setupManager(); manager.start(); const a = {}
  for (const args of [{}, { action: 'nope' }, { action: 'search' }, { action: 'search', query: '  ' }, { action: 'search', query: 'tool', limit: 0 }, { action: 'search', query: 'tool', limit: 21 }, { action: 'search', query: 'tool', limit: 1.5 }, { action: 'search', query: 'tool', limit: '2' }]) await assert.rejects(manager.executeMeta(args, { agent: a }))
  assert.equal(client.listCalls, 0)
  const exact = await manager.executeMeta({ action: 'search', query: 'binary_session' }, { agent: a })
  assert.equal(client.listCalls, 1); assert.match(exact, /^Matching REA tools: showing 1 of 1 matches \(catalog size 28\)/)
  assert.match(exact, /- binary_session: Inspect an ELF/)
  const apk = await manager.executeMeta({ action: 'search', query: 'android' }, { agent: a })
  assert.match(apk, /- apk_decode: Decode APK/); assert.equal(apk.includes('binary_session'), false)
  const many = await manager.executeMeta({ action: 'search', query: 'tool' }, { agent: a })
  assert.match(many, /showing 8 of 25 matches/); assert.equal(many.split('\n').filter(x => x.startsWith('- ')).length, 8)
  assert.match(many, /17 matches are hidden/)
  const twenty = await manager.executeMeta({ action: 'search', query: 'tool', limit: 20 }, { agent: a })
  assert.equal(twenty.split('\n').filter(x => x.startsWith('- ')).length, 20)
  assert.equal(twenty.includes('inputSchema'), false); assert.equal(twenty.includes('properties'), false); assert.equal(twenty.includes('pattern'), false)
  assert.match(await manager.executeMeta({ action: 'search', query: 'quantum banana' }, { agent: a }), /^No REA tools matched/)
  assert.equal(client.listCalls, 1); assert.deepEqual(host.names(), [META_TOOL_NAME])
})

test('load registers definitions only for the calling agent, unload is reversible, and invalid batches are atomic', async () => {
  const { host, client, manager } = setupManager(); manager.start(); const a = {}, b = {}, c = {}
  assert.match(await manager.executeMeta({ action: 'loaded' }, { agent: a }), /No REA tools are loaded/)
  for (const names of [undefined, [], 'echo', [1], ['echo', ' '], Array.from({ length: 21 }, (_, i) => 'tool_' + i)]) await assert.rejects(manager.loadTools(a, names))
  await assert.rejects(manager.loadTools(undefined, ['apk_decode']), /requires an agent context/)
  assert.equal(client.listCalls, 0)
  await assert.rejects(manager.loadTools(a, ['apk_decode', 'missing_tool']), /Unknown REA tool\(s\): missing_tool.*nothing was loaded/s)
  assert.equal(client.listCalls, 1); assert.equal(host.scopeByAgent.has(a), false); assert.deepEqual(host.names(a), [])
  const first = await manager.loadTools(a, ['apk_decode', 'binary_session'])
  assert.match(first, /Loaded 2 REA tool\(s\).*mcp__rea__apk_decode, mcp__rea__binary_session/)
  assert.deepEqual(host.names(), [META_TOOL_NAME]); assert.deepEqual(host.names(a), ['mcp__rea__apk_decode', 'mcp__rea__binary_session']); assert.deepEqual(host.names(b), [])
  const again = await manager.loadTools(a, ['apk_decode', 'frida_attach'])
  assert.match(again, /Loaded 1 REA tool\(s\).*mcp__rea__frida_attach/); assert.match(again, /Already loaded: mcp__rea__apk_decode/)
  await assert.rejects(manager.loadTools(c, ['frida_attach', 'missing_tool']), /Unknown REA tool/)
  assert.equal(host.scopeByAgent.has(c), false)
  assert.match(manager.listLoaded(a), /mcp__rea__apk_decode, mcp__rea__binary_session, mcp__rea__frida_attach/); assert.match(manager.listLoaded(b), /No REA tools/)
  const signal = new AbortController().signal
  const output = await host.get(a, 'mcp__rea__apk_decode').execute({ message: 'x' }, { agent: a, signal })
  assert.deepEqual(output.structuredContent, { ok: true }); assert.equal(client.calls.at(-1).name, 'apk_decode'); assert.equal(client.calls.at(-1).options.signal, signal)
  assert.match(await manager.loadTools(a, ['apk_decode', 'apk_decode']), /Already loaded: mcp__rea__apk_decode/); assert.equal(host.names(a).length, 3)
  assert.match(await manager.unloadTools(a, ['apk_decode', 'not_loaded']), /Unloaded: mcp__rea__apk_decode.*Not loaded: not_loaded/s)
  assert.equal(host.scopeByAgent.get(a).disposed, false)
  await manager.unloadTools(a, ['binary_session', 'frida_attach']); assert.equal(host.scopeByAgent.get(a).disposed, true); assert.deepEqual(host.names(a), [])
  assert.equal(manager.agents.has(a), false)
  await manager.loadTools(a, ['apk_decode']); await manager.disposeAgent(a); assert.deepEqual(host.names(a), []); assert.equal(manager.agents.has(a), false)
})

test('a tools/list refresh reconciles loaded definitions in place and removes tools dropped by the server', async () => {
  const tools = defaultTools(); const { host, client, manager } = setupManager(tools); manager.start(); const a = {}, b = {}
  await manager.loadTools(a, ['apk_decode', 'binary_session']); await manager.loadTools(b, ['apk_decode'])
  const oldEcho = host.get(a, 'mcp__rea__binary_session'), oldApk = host.get(a, 'mcp__rea__apk_decode'), other = host.get(b, 'mcp__rea__apk_decode')
  tools[0] = { ...tools[0], description: 'Updated binary description.' }; client.catalogDirty = true
  const found = await manager.search('binary', 8); assert.match(found, /Matching REA tools[\s\S]*binary_session/); assert.equal(client.listCalls, 2)
  const refreshed = host.get(a, 'mcp__rea__binary_session'); assert.notEqual(refreshed, oldEcho); assert.equal(refreshed.description, 'Updated binary description.')
  assert.equal(host.get(a, 'mcp__rea__apk_decode'), oldApk); assert.equal(host.get(b, 'mcp__rea__apk_decode'), other)
  tools.splice(1, 1); client.catalogDirty = true; await manager.search('binary', 8)
  assert.equal(host.get(a, 'mcp__rea__apk_decode'), undefined); assert.equal(host.get(b, 'mcp__rea__apk_decode'), undefined); assert.equal(host.scopeByAgent.get(b).disposed, true)
  assert.equal(host.scopeByAgent.get(a).disposed, false); assert.deepEqual(manager.listLoaded(a), 'Loaded REA tools for this agent (1): mcp__rea__binary_session')
})

test('failed catalog refresh leaves the cache dirty and a later shortlist can recover', async () => {
  const { client, manager } = setupManager(); manager.start(); await manager.search('binary', 8)
  client.catalogDirty = true; client.failList = true; await assert.rejects(manager.search('binary', 8), /fake list failure/); assert.equal(client.catalogDirty, true)
  client.failList = false; assert.match(await manager.search('binary', 8), /binary_session/); assert.equal(client.listCalls, 3); assert.equal(client.catalogDirty, false)
})

test('disposal removes the meta-tool, disposes every loaded scope, closes the client, and is idempotent', async () => {
  const { host, client, manager } = setupManager(); manager.start(); const a = {}, b = {}
  await manager.loadTools(a, ['apk_decode']); await manager.loadTools(b, ['binary_session']); manager.dispose(); manager.dispose()
  assert.equal(client.closed, true); assert.equal(host.rootDefs.size, 0); assert.equal(host.scopeByAgent.get(a).disposed, true); assert.equal(host.scopeByAgent.get(b).disposed, true); assert.equal(manager.agents.size, 0)
  await assert.rejects(manager.executeMeta({ action: 'search', query: 'x' }, { agent: a }), /disposed/)
})

test('end-to-end manager on a real child: lazy start, loaded execution, error propagation, live refresh, cleanup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-e2e-')); const fixture = fileURLToPath(new URL('./fixtures/fake-rea.mjs', import.meta.url)); const startLog = path.join(dir, 'starts.log')
  const client = new ReaMcpClient({ env: { ...process.env, REA_MCP_HOME: dir, REA_MCP_ENTRY: fixture, FAKE_REA_START_LOG: startLog }, log: () => {}, callTimeoutMs: 2000 })
  const host = new FakeHost(); const manager = new ReaToolManager({ client, createAgentScope: (agent) => host.createAgentScope(agent), register: (scopeCtx, def) => scopeCtx ? scopeCtx.tools.register(def) : host.registerRoot(def) }); const agent = {}
  let child; t.after(async () => { if (child && child.exitCode === null) { const exited = once(child, 'exit'); client.close(); await exited } fs.rmSync(dir, { recursive: true, force: true }) })
  manager.start(); assert.equal(client.running, false); assert.equal(fs.existsSync(startLog), false); assert.deepEqual(host.names(), [META_TOOL_NAME])
  assert.match(await manager.executeMeta({ action: 'search', query: 'echo' }, { agent }), /echo\/odd name/)
  child = client.child; assert.equal(client.running, true); assert.equal(fs.readFileSync(startLog, 'utf8').trim().split(/\r?\n/).length, 1)
  await manager.loadTools(agent, ['echo', 'echo/odd name']); assert.deepEqual(host.names(agent), ['mcp__rea__echo', 'mcp__rea__echo_odd_name'])
  const echo = host.get(agent, 'mcp__rea__echo'); assert.equal(echo.description, 'Echo a message back to the caller.')
  assert.equal((await echo.execute({ message: 'lazy' }, { agent })).content[0].text, 'echo:lazy')
  await assert.rejects(echo.execute({ message: 'x' }, { agent, signal: { aborted: true } }), /aborted/i)
  await manager.loadTools(agent, ['fail']); await assert.rejects(host.get(agent, 'mcp__rea__fail').execute({}, { agent }), /expected tool failure/)
  assert.equal((await client.callTool('mutate', {})).content[0].text, 'mutated'); assert.equal(client.catalogDirty, true)
  assert.match(await manager.executeMeta({ action: 'search', query: 'echo' }, { agent }), /Updated echo description/)
  const refreshed = host.get(agent, 'mcp__rea__echo'); assert.notEqual(refreshed, echo); assert.equal(refreshed.description, 'Updated echo description.')
  assert.equal((await refreshed.execute({ message: 'fresh' }, { agent })).content[0].text, 'echo:fresh')
  const exited = once(child, 'exit'); manager.dispose(); await exited; assert.equal(client.running, false); assert.deepEqual(host.names(), []); assert.deepEqual(host.names(agent), [])
})
