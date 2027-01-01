import { TINY_ENGINE_NAMING } from '@tiny-devkit/manifest'
import type { TracePanelSnapshot, WxmlInspectNode } from '../shared/protocol.js'

const NODE_ID_ATTR = TINY_ENGINE_NAMING.nodeIdAttribute

const ENGINE_ATTRS = new Set([
  NODE_ID_ATTR,
  TINY_ENGINE_NAMING.hostAttribute,
  TINY_ENGINE_NAMING.styleScopeAttribute,
  'class',
  'style',
])

const HOST_WRAPPER_TAGS = new Set(['div', 'span', 'section', 'article', 'main', 'body', 'html'])

function cleanClasses(raw: string | string[] | undefined): string[] {
  const tokens = Array.isArray(raw) ? raw : String(raw ?? '').split(/\s+/)
  const out: string[] = []
  for (const token of tokens) {
    if (!token) continue
    if (token === TINY_ENGINE_NAMING.scopeMarkerClass) continue
    if (token.startsWith(TINY_ENGINE_NAMING.tagClassPrefix)) continue
    if (token.startsWith(TINY_ENGINE_NAMING.builtinStyleScopePrefix)) continue
    if (token.startsWith(TINY_ENGINE_NAMING.styleScopePrefix) && token.includes('--')) continue
    if (!out.includes(token)) out.push(token)
  }
  return out
}

function cleanTagName(rawTag: string): string {
  const lower = rawTag.toLowerCase()
  const prefix = TINY_ENGINE_NAMING.hostTagPrefix
  if (lower.startsWith(prefix)) {
    return lower.slice(prefix.length)
  }
  return lower
}

/**
 * Projects either a WebView `InspectNode` tree or a Skyline Rust `inspect_tree`
 * JSON snapshot into a unified mini-program `WxmlInspectNode` hierarchy.
 */
export function projectUnifiedWxmlTree(raw: unknown): WxmlInspectNode | null {
  if (!raw || typeof raw !== 'object') return null
  const nodes = projectNodeList(raw as Record<string, any>)
  if (nodes.length === 0) return null
  if (nodes.length === 1) return nodes[0]!
  return {
    id: 'page-root',
    tag: 'page',
    classes: [],
    attributes: {},
    dataset: {},
    children: nodes,
  }
}

function projectNodeList(node: Record<string, any>): WxmlInspectNode[] {
  // Text leaf
  if (typeof node.text === 'string' && !node.tag && !node.tagName) {
    const trimmed = node.text.trim()
    if (!trimmed) return []
    return [
      {
        id: String(node.id ?? `text-${Math.random().toString(36).slice(2, 7)}`),
        tag: '#text',
        classes: [],
        attributes: {},
        dataset: {},
        text: trimmed,
        children: [],
      },
    ]
  }

  const rawAttrs = (node.attributes && typeof node.attributes === 'object'
    ? node.attributes
    : {}) as Record<string, unknown>
  const rawTag = String(node.tag ?? node.tagName ?? 'view')
  const tag = cleanTagName(rawTag)
  const explicitId = String(
    node.id
    ?? rawAttrs[NODE_ID_ATTR]
    ?? node.nodeId
    ?? '',
  )

  const rawChildren = Array.isArray(node.children) ? node.children : []
  const projectedChildren: WxmlInspectNode[] = []
  for (const child of rawChildren) {
    if (typeof child === 'string') {
      const t = child.trim()
      if (t) {
        projectedChildren.push({
          id: `text-${projectedChildren.length}`,
          tag: '#text',
          classes: [],
          attributes: {},
          dataset: {},
          text: t,
          children: [],
        })
      }
    } else if (child && typeof child === 'object') {
      projectedChildren.push(...projectNodeList(child as Record<string, any>))
    }
  }

  // Flatten pure DOM implementation wrappers on WebView that have no engine nodeId.
  const hasEngineNodeId = Boolean(rawAttrs[NODE_ID_ATTR] || node.id !== undefined)
  if (!hasEngineNodeId && HOST_WRAPPER_TAGS.has(rawTag.toLowerCase()) && rawTag.toLowerCase() === tag) {
    return projectedChildren
  }

  const attributes: Record<string, unknown> = {}
  const dataset: Record<string, unknown> = (
    node.dataset && typeof node.dataset === 'object' ? { ...node.dataset } : {}
  ) as Record<string, unknown>

  for (const [k, v] of Object.entries(rawAttrs)) {
    if (ENGINE_ATTRS.has(k)) continue
    if (k.startsWith('data-')) {
      dataset[k.slice(5)] = v
    } else {
      attributes[k] = v
    }
  }

  const classes = cleanClasses(node.classes ?? node.className ?? (rawAttrs.class as string | undefined))
  const inlineStyle = String(node.inlineStyle ?? node.style ?? rawAttrs.style ?? '').trim() || undefined
  const numericParsed = Number(explicitId)
  const rect = node.rect && typeof node.rect === 'object'
    ? {
        left: Number(node.rect.left ?? 0),
        top: Number(node.rect.top ?? 0),
        width: Number(node.rect.width ?? 0),
        height: Number(node.rect.height ?? 0),
      }
    : undefined

  return [
    {
      id: explicitId || tag,
      ...(Number.isInteger(numericParsed) && numericParsed > 0 ? { numericId: numericParsed } : {}),
      tag,
      ...(typeof node.componentPath === 'string' && node.componentPath
        ? { componentPath: node.componentPath }
        : typeof node.is === 'string' && node.is
          ? { componentPath: node.is }
          : {}),
      ...(typeof node.domId === 'string' && node.domId
        ? { domId: node.domId }
        : typeof attributes.id === 'string' && attributes.id
          ? { domId: attributes.id }
          : {}),
      classes,
      ...(inlineStyle ? { inlineStyle } : {}),
      attributes,
      dataset,
      ...(typeof node.text === 'string' && node.text.trim() ? { text: node.text.trim() } : {}),
      ...(rect ? { rect } : {}),
      children: projectedChildren,
    },
  ]
}

export function findWxmlNodeById(root: WxmlInspectNode | null, nodeId: string): WxmlInspectNode | null {
  if (!root) return null
  if (root.id === nodeId) return root
  for (const child of root.children) {
    const found = findWxmlNodeById(child, nodeId)
    if (found) return found
  }
  return null
}

export function summarizeTraceExport(traceObj: unknown): NonNullable<TracePanelSnapshot['lastSummary']> {
  const events = Array.isArray((traceObj as { traceEvents?: unknown[] } | null)?.traceEvents)
    ? ((traceObj as { traceEvents: Array<Record<string, any>> }).traceEvents)
    : []
  const lanes: Record<string, number> = {}
  const spans: Array<{ name: string; durMs: number; lane: string }> = []

  const tidNames = new Map<string, string>()
  for (const ev of events) {
    if (ev.ph === 'M' && ev.name === 'thread_name' && ev.args?.name) {
      tidNames.set(`${ev.pid}:${ev.tid}`, String(ev.args.name))
    }
  }

  for (const ev of events) {
    if (ev.ph === 'M') continue
    const lane = String(ev.lane ?? tidNames.get(`${ev.pid}:${ev.tid}`) ?? ev.cat ?? 'runtime')
    lanes[lane] = (lanes[lane] ?? 0) + 1
    if (typeof ev.dur === 'number' && ev.dur > 0 && typeof ev.name === 'string') {
      spans.push({
        name: ev.name,
        durMs: Number((ev.dur / 1000).toFixed(2)),
        lane,
      })
    }
  }

  spans.sort((a, b) => b.durMs - a.durMs)
  return {
    totalEvents: events.length,
    lanes,
    topSpans: spans.slice(0, 12),
  }
}
