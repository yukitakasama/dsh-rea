// Deterministic local MCP stdio fixture for tests; no external dependencies.
import fs from 'node:fs'
import readline from 'node:readline'

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
if (process.env.FAKE_REA_START_LOG) fs.appendFileSync(process.env.FAKE_REA_START_LOG, 'start\n')
let echoDescription = 'Echo a message back to the caller.'
let listCalls = 0
const tool = (name, description, properties = {}) => ({ name, description, inputSchema: { type: 'object', properties } })
const lines = readline.createInterface({ input: process.stdin })
lines.on('line', (line) => {
  let request; try { request = JSON.parse(line) } catch { return }
  if (request.id === undefined || request.id === null) return
  const { id, method, params = {} } = request
  const reply = (result) => send({ id, result })
  if (method === 'initialize') return reply({ protocolVersion: '2025-06-18', serverInfo: { name: 'fake-rea', version: '1.0.0' }, capabilities: { tools: { listChanged: true } } })
  if (method === 'tools/list') {
    listCalls++
    if (!params.cursor) return reply({ tools: [tool('echo', echoDescription, { message: { type: 'string' } }), tool('echo/odd name', 'Odd public name.')], nextCursor: 'page-2' })
    return reply({ tools: [tool('fail', 'Always returns an MCP tool error.'), tool('slow', 'Wait for the timeout/abort tests.'), tool('crash', 'Exit uncleanly to test recovery.'), tool('mutate', 'Change the catalog and notify.')] })
  }
  if (method === 'tools/call') {
    const name = params.name, args = params.arguments ?? {}
    if (name === 'echo') return reply({ content: [{ type: 'text', text: `echo:${args.message ?? ''}` }], structuredContent: { echoed: args.message ?? '' } })
    if (name === 'echo/odd name') return reply({ content: [{ type: 'text', text: 'odd' }, { type: 'resource', resource: { uri: 'memory://doc', text: 'resource body' } }] })
    if (name === 'fail') return reply({ content: [{ type: 'text', text: 'expected tool failure' }], isError: true })
    if (name === 'slow') return void setTimeout(() => { try { reply({ content: [{ type: 'text', text: 'late' }] }) } catch {} }, 300)
    if (name === 'crash') return process.exit(3)
    if (name === 'mutate') { echoDescription = 'Updated echo description.'; send({ method: 'notifications/tools/list_changed' }); return reply({ content: [{ type: 'text', text: 'mutated' }] }) }
    return send({ id, error: { code: -32602, message: 'unknown fixture tool ' + String(name) } })
  }
  if (method === 'ping') return reply({})
  return send({ id, error: { code: -32601, message: 'method not found: ' + method } })
})
