import test from 'node:test'
import assert from 'node:assert/strict'
import { stripLoneSurrogatePatterns, describeTool, renderMcpResult } from '../src/schema.js'

test('removes only patterns with escaped lone surrogates and leaves input intact', () => {
  const schema = { type: 'object', properties: { bad: { type: 'string', pattern: '^[\\ud800-\\udfff]+$' }, good: { type: 'string', pattern: '^ok$' }, nested: { type: 'array', items: { anyOf: [{ pattern: '\\uD83D\\uDE00' }, { pattern: '\\uD800' }, { pattern: 'normal' }] } } }, pattern: 'top-ok' }
  const before = structuredClone(schema)
  const removed = stripLoneSurrogatePatterns(schema)
  assert.equal(removed, 2)
  assert.deepEqual(schema.properties.bad, { type: 'string' })
  assert.equal(schema.properties.good.pattern, '^ok$')
  assert.equal(schema.properties.nested.items.anyOf[0].pattern, '\\uD83D\\uDE00')
  assert.equal(schema.properties.nested.items.anyOf[1].pattern, undefined)
  assert.equal(schema.properties.nested.items.anyOf[2].pattern, 'normal')
  assert.equal(schema.pattern, 'top-ok')
})

test('describeTool copies schemas, sanitizes public names, and handles missing descriptions', () => {
  const raw = { name: 'echo/odd name', description: '  Hello  ', inputSchema: { properties: { x: { type: 'string' } } } }
  const d = describeTool(raw)
  assert.equal(d.rawName, 'echo/odd name')
  assert.equal(d.publicName, 'mcp__rea__echo_odd_name')
  assert.equal(d.description, 'Hello')
  assert.equal(d.inputSchema.type, 'object')
  d.inputSchema.properties.x.type = 'number'
  assert.equal(raw.inputSchema.properties.x.type, 'string')
  const fallback = describeTool({ name: 'bare' })
  assert.equal(fallback.description, 'REA tool bare')
  assert.equal(fallback.inputSchema.type, 'object')
  assert.throws(() => describeTool({}), /without a name/)
})

test('renderMcpResult handles text, embedded resources, binary summaries, and structured-only results', () => {
  const text = renderMcpResult({ content: [{ type: 'text', text: 'hello' }, { type: 'resource', resource: { text: 'doc' } }, { type: 'resource', resource: { blob: 'aGVsbG8=' } }] })
  assert.equal(text.length, 3)
  assert.equal(text[0].text, 'hello')
  assert.equal(text[1].text, 'doc')
  assert.match(text[2].text, /resource content omitted.*5 bytes/)
  assert.deepEqual(renderMcpResult({ structuredContent: { x: 1 } }), [{ type: 'text', text: '{\n  "x": 1\n}' }])
  assert.equal(renderMcpResult({}).length, 1)
})

test('describeTool strips only the offending nested pattern keyword from a tool copy', () => {
  const raw = { name: 't', inputSchema: { type: 'object', properties: { p: { type: 'string', pattern: '\\ud800' } } } }
  const d = describeTool(raw)
  assert.equal(d.removedPatterns, 1)
  assert.equal(d.inputSchema.properties.p.pattern, undefined)
  assert.equal(raw.inputSchema.properties.p.pattern, '\\ud800')
})
