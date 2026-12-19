/** Schema preparation for tools that were discovered from REA. */
export const LONE_SURROGATE = /\\u[dD][89aAbB][0-9a-fA-F]{2}(?!\\u[dD][c-fC-F][0-9a-fA-F]{2})|(?<!\\u[dD][89aAbB][0-9a-fA-F]{2})\\u[dD][c-fC-F][0-9a-fA-F]{2}/
export const PUBLIC_PREFIX = 'mcp__rea__'

/** @param {unknown} value @returns {unknown} */
function clone(value) { return value === undefined ? undefined : structuredClone(value) }

/**
 * Delete regex patterns containing lone UTF-16 surrogates, which DSH's schema validator rejects.
 * Only `pattern` keyword values are inspected; everything else is preserved.
 * @param {Record<string, unknown>} schema
 * @returns {number} number removed
 */
export function stripLoneSurrogatePatterns(schema) {
  let removed = 0
  const stack = [schema]
  while (stack.length) {
    const node = stack.pop()
    if (!node || typeof node !== 'object') continue
    if (Array.isArray(node)) { for (const item of node) stack.push(item); continue }
    for (const key of Object.keys(node)) {
      const value = node[key]
      if (key === 'pattern' && typeof value === 'string' && LONE_SURROGATE.test(value)) { delete node[key]; removed++ }
      else if (value && typeof value === 'object') stack.push(value)
    }
  }
  return removed
}

/** Fallback for tools that omit inputSchema. */
export const EMPTY_INPUT_SCHEMA = Object.freeze({ type: 'object', properties: {} })

const DSH_SCALAR_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const DSH_SCALARS = new Set(['string', 'number', 'integer', 'boolean', 'null'])

function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function isFiniteNumber(value) { return typeof value === 'number' && Number.isFinite(value) }
function scalarMatches(type, value) {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'number': return isFiniteNumber(value)
    case 'integer': return isFiniteNumber(value) && Number.isInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'null': return value === null
    default: return false
  }
}

/** Keep the descriptive annotations DSH understands; all other annotations are non-semantic hints. */
function copyAnnotations(source, target) {
  if (typeof source.description === 'string') target.description = source.description
  if (typeof source.title === 'string') target.title = source.title
}

/** Project a raw node whose type is already a single supported type. */
function projectTyped(source, type) {
  const out = { type }
  if (type === 'object') {
    let properties = null
    if (isRecord(source.properties)) {
      const entries = Object.entries(source.properties).map(([key, value]) => [key, projectNode(value)])
      out.properties = Object.fromEntries(entries)
      properties = out.properties
    }
    if (Array.isArray(source.required) && properties) {
      const required = [...new Set(source.required.filter(key => typeof key === 'string' && Object.hasOwn(properties, key)))]
      if (required.length) out.required = required
    }
    if (typeof source.additionalProperties === 'boolean') out.additionalProperties = source.additionalProperties
  } else if (type === 'array') {
    if (isRecord(source.items)) out.items = projectNode(source.items)
  } else if (DSH_SCALARS.has(type)) {
    let enumValid = false
    if (Array.isArray(source.enum) && source.enum.length > 0 && source.enum.every(value => scalarMatches(type, value))) {
      out.enum = [...source.enum]
      enumValid = true
    }
    if (Object.hasOwn(source, 'const') && scalarMatches(type, source.const) && (!enumValid || source.enum.includes(source.const))) out.const = source.const
  }
  return out
}

/**
 * Project one arbitrary JSON Schema node onto the strict subset DSH exposes to model
 * arguments (single scalar `type`, object properties, array items, scalar enum/const, oneOf
 * and descriptive annotations). Unsupported validation hints are dropped, not rejected.
 * Unions become oneOf; DSH has no anyOf/allOf or type arrays.
 */
function projectNode(source) {
  if (!isRecord(source)) return {}
  const out = {}
  copyAnnotations(source, out)
  const branches = Array.isArray(source.oneOf) ? source.oneOf : Array.isArray(source.anyOf) ? source.anyOf : null
  if (branches) {
    const projected = branches.map(projectNode)
    if (projected.length === 1) return Object.assign(out, projected[0])
    if (projected.length >= 2) { out.oneOf = projected; return out }
    return out
  }
  if (Array.isArray(source.type)) {
    const types = [...new Set(source.type.filter(type => DSH_SCALAR_TYPES.has(type)))]
    if (types.length === 1) return Object.assign(out, projectTyped(source, types[0]))
    if (types.length >= 2) { out.oneOf = types.map(type => projectTyped(source, type)); return out }
    return out
  }
  if (typeof source.type === 'string' && DSH_SCALAR_TYPES.has(source.type)) return Object.assign(out, projectTyped(source, source.type))
  // Some MCP servers omit type on otherwise unambiguous object/array schemas; infer it so their properties survive DSH projection.
  if (['properties', 'required', 'additionalProperties'].some(key => Object.hasOwn(source, key))) return Object.assign(out, projectTyped(source, 'object'))
  if (Object.hasOwn(source, 'items')) return Object.assign(out, projectTyped(source, 'array'))
  return out
}

/**
 * Return a fresh parameter schema accepted by DSH's JSON Schema subset. This is a lossy
 * projection for argument typing/validation at the host; the original MCP server remains
 * authoritative for the dropped constraints (ranges, formats, patterns, tuple lengths, etc.).
 * @param {unknown} schema raw MCP inputSchema
 */
export function projectDshSchema(schema) {
  let projected
  try { projected = projectNode(schema) } catch { return { type: 'object', properties: {} } }
  if (projected.type !== undefined || Array.isArray(projected.oneOf)) return projected
  // A root with no type/union is not useful as an argument schema; default to an open object.
  return { ...projected, type: 'object', properties: {} }
}
/** Turn a raw MCP tool record into an immutable-by-convention descriptor for DSH. */
export function describeTool(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || !raw.name) throw new Error('REA tools/list returned a tool without a name')
  const rawSchema = raw.inputSchema && typeof raw.inputSchema === 'object' ? raw.inputSchema : EMPTY_INPUT_SCHEMA
  // Count the legacy special case for callers that report it, while the projection drops all unsupported patterns.
  let probe
  try { probe = clone(rawSchema) } catch { probe = { ...EMPTY_INPUT_SCHEMA } }
  const removedPatterns = stripLoneSurrogatePatterns(probe)
  const inputSchema = projectDshSchema(rawSchema)
  const publicName = PUBLIC_PREFIX + raw.name.replace(/[^A-Za-z0-9_-]/g, '_')
  const description = typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : `REA tool ${raw.name}`
  return { rawName: raw.name, publicName, description, inputSchema, removedPatterns }
}

/** Flatten an MCP CallToolResult into text content blocks understood by every DSH model. */
export function renderMcpResult(result) {
  const blocks = []
  if (result && Array.isArray(result.content)) {
    for (const item of result.content) {
      if (!item || typeof item !== 'object') continue
      if (item.type === 'text' && typeof item.text === 'string') blocks.push({ type: 'text', text: item.text })
      else if (item.type === 'resource' && item.resource && typeof item.resource.text === 'string') blocks.push({ type: 'text', text: item.resource.text })
      else if (item.type === 'resource_link') blocks.push({ type: 'text', text: `[resource] ${item.uri ?? item.name ?? ''}` })
      else if (item.type === 'image' || item.type === 'audio' || item.type === 'resource') {
        const encoded = typeof item.data === 'string' ? item.data : typeof item.blob === 'string' ? item.blob : typeof item.resource?.blob === 'string' ? item.resource.blob : ''
        const size = encoded ? Buffer.byteLength(encoded, 'base64') : 0
        blocks.push({ type: 'text', text: `[${item.type ?? 'binary'} content omitted from text; mime=${item.mimeType ?? item.resource?.mimeType ?? 'unknown'}, ${size} bytes]` })
      } else blocks.push({ type: 'text', text: JSON.stringify(item) })
    }
  }
  if (blocks.length === 0 && result && result.structuredContent !== undefined) blocks.push({ type: 'text', text: JSON.stringify(result.structuredContent, null, 2) })
  return blocks.length ? blocks : [{ type: 'text', text: '(REA returned no content)' }]
}