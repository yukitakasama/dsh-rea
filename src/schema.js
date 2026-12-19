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

/** Turn a raw MCP tool record into an immutable-by-convention descriptor for DSH. */
export function describeTool(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || !raw.name) throw new Error('REA tools/list returned a tool without a name')
  const inputSchema = clone(raw.inputSchema && typeof raw.inputSchema === 'object' ? raw.inputSchema : { type: 'object', properties: {} })
  const removedPatterns = stripLoneSurrogatePatterns(inputSchema)
  if (inputSchema.type === undefined) inputSchema.type = 'object'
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