import test from 'node:test'
import assert from 'node:assert/strict'
import { stripLoneSurrogatePatterns, projectDshSchema, describeTool, renderMcpResult } from '../src/schema.js'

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

const ALLOWED_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const ALLOWED_KEYS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title'])
function assertDshSubset(schema) {
  assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema), 'schema node must be an object')
  for (const key of Object.keys(schema)) assert.ok(ALLOWED_KEYS.has(key), `unexpected keyword ${key}`)
  if (schema.description !== undefined) assert.equal(typeof schema.description, 'string')
  if (schema.title !== undefined) assert.equal(typeof schema.title, 'string')
  if (schema.oneOf !== undefined) {
    assert.ok(!Object.hasOwn(schema, 'type'))
    for (const forbidden of ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const']) assert.ok(!Object.hasOwn(schema, forbidden))
    assert.ok(Array.isArray(schema.oneOf) && schema.oneOf.length >= 2)
    for (const branch of schema.oneOf) assertDshSubset(branch)
    return
  }
  if (schema.type === undefined) { assert.ok(Object.keys(schema).every(key => key === 'description' || key === 'title')); return }
  assert.ok(ALLOWED_TYPES.has(schema.type))
  if (schema.type === 'object') {
    if (schema.properties !== undefined) { assert.ok(schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)); for (const child of Object.values(schema.properties)) assertDshSubset(child) }
    if (schema.required !== undefined) { assert.ok(Array.isArray(schema.required)); for (const key of schema.required) assert.ok(Object.hasOwn(schema.properties ?? {}, key)) }
    if (schema.additionalProperties !== undefined) assert.equal(typeof schema.additionalProperties, 'boolean')
  } else if (schema.type === 'array') {
    if (schema.items !== undefined) assertDshSubset(schema.items)
  } else {
    if (schema.enum !== undefined) assert.ok(Array.isArray(schema.enum) && schema.enum.length > 0)
    if (schema.const !== undefined && schema.enum !== undefined) assert.ok(schema.enum.includes(schema.const))
  }
}

test('projectDshSchema converts unions and nullable types, infers omitted object type, and keeps supported scalar constraints', () => {
  const raw = {
    $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false, required: ['operation', 'ghost', 'protocol'],
    properties: {
      operation: { description: 'op', anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'string', const: 'disassemble' }, { type: 'string', const: 'architectures' }] },
      protocol: { anyOf: [{ type: 'string', minLength: 1, maxLength: 8192 }, { type: 'null' }] },
      nullableObject: { type: ['object', 'null'], properties: { x: { type: 'boolean' } }, required: ['x'] },
      validOnly: { type: 'string', pattern: '^ok$', format: 'email', description: 'keep me', title: 'Keep' },
      badBounds: { type: 'integer', enum: [1, 2], const: 3, minimum: 0, maximum: 9, exclusiveMinimum: -1 },
      inferred: { properties: { enabled: { type: 'boolean', default: true } }, required: ['enabled'], additionalProperties: true },
    },
  }
  const before = structuredClone(raw)
  const out = projectDshSchema(raw)
  assert.deepEqual(raw, before, 'the raw catalog schema must not be mutated')
  assert.deepEqual(out, {
    type: 'object', additionalProperties: false, required: ['operation', 'protocol'],
    properties: {
      operation: { description: 'op', oneOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'string', const: 'disassemble' }, { type: 'string', const: 'architectures' }] },
      protocol: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      nullableObject: { oneOf: [{ type: 'object', properties: { x: { type: 'boolean' } }, required: ['x'] }, { type: 'null' }] },
      validOnly: { type: 'string', description: 'keep me', title: 'Keep' },
      badBounds: { type: 'integer', enum: [1, 2] },
      inferred: { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'], additionalProperties: true },
    },
  })
  assertDshSubset(out)
})

test('projectDshSchema drops unsupported patterns and intersections, projects tuple hints, and flattens oneOf branches', () => {
  const raw = {
    type: 'object', pattern: '^[a-z]+$',
    properties: {
      path: { type: 'string', minLength: 1, allOf: [{ pattern: '^[^\\x00]*$' }, { pattern: '^[^\\uD800-\\uDFFF]*$' }] },
      region: { type: 'array', prefixItems: [{ type: 'number' }, { type: 'number' }], items: { type: 'number' }, minItems: 2, maxItems: 2 },
      events: { type: 'array', items: { type: 'object', additionalProperties: false, oneOf: [
        { type: 'object', properties: { type: { type: 'string', const: 'input' }, data: { type: 'string', minLength: 1 } }, required: ['type', 'data'] },
        { type: 'object', properties: { type: { type: 'string', enum: ['resize', 'signal'] } }, required: ['type'] },
      ] } },
    },
  }
  const out = projectDshSchema(raw)
  assert.deepEqual(out, {
    type: 'object',
    properties: {
      path: { type: 'string' },
      region: { type: 'array', items: { type: 'number' } },
      events: { type: 'array', items: { oneOf: [
        { type: 'object', properties: { type: { type: 'string', const: 'input' }, data: { type: 'string' } }, required: ['type', 'data'] },
        { type: 'object', properties: { type: { type: 'string', enum: ['resize', 'signal'] } }, required: ['type'] },
      ] } },
    },
  })
  assertDshSubset(out)
})

test('projectDshSchema handles absent, malformed, and output-only keyword schemas without throwing', () => {
  const open = { type: 'object', properties: {} }
  assert.deepEqual(projectDshSchema(undefined), open)
  assert.deepEqual(projectDshSchema(null), open)
  assert.deepEqual(projectDshSchema({ description: 'unconstrained' }), { ...open, description: 'unconstrained' })
  assert.deepEqual(projectDshSchema({ type: ['unsupported', 'string'], enum: ['x'] }), { type: 'string', enum: ['x'] })
  assert.deepEqual(projectDshSchema({ type: 'string', enum: [1], const: 'x' }), { type: 'string', const: 'x' })
  const int = projectDshSchema({ type: 'integer', enum: [1, 2.5], const: 1.5 }); assert.deepEqual(int, { type: 'integer' }); assertDshSubset(int)
  const circular = {}; circular.properties = { self: circular }
  assert.deepEqual(projectDshSchema(circular), open)
  const d = describeTool({ name: 'nested', inputSchema: { type: 'object', properties: { path: { type: 'string', pattern: '^[^\\uD800-\\uDFFF]*$' }, other: { type: 'string', pattern: '^ok$' } } } })
  assert.equal(d.removedPatterns, 1)
  assert.equal(d.inputSchema.properties.path.pattern, undefined)
  assert.equal(d.inputSchema.properties.other.pattern, undefined)
  assertDshSubset(d.inputSchema)
})
