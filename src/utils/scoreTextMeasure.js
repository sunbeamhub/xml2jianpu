import { SCORE_FONT_FAMILY } from './scoreFont.js'

const widthCache = new Map()
const glyphCache = new Map()

/** @type {SVGTextElement | null} */
let probeText = null

function ensureProbe() {
  if (probeText) return probeText
  if (typeof document === 'undefined') return null
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('width', '8')
  svg.setAttribute('height', '8')
  Object.assign(svg.style, {
    position: 'fixed',
    left: '-10000px',
    top: '0',
    overflow: 'visible',
    pointerEvents: 'none',
    opacity: '0',
  })
  const text = document.createElementNS('http://www.w3.org/2000/svg', 'text')
  text.setAttribute('font-family', SCORE_FONT_FAMILY)
  svg.appendChild(text)
  document.body.appendChild(svg)
  probeText = text
  return probeText
}

function cacheKey(text, attrs) {
  return [
    attrs.fontSize ?? '',
    attrs.fontWeight ?? '',
    attrs.fontStyle ?? '',
    text,
  ].join('|')
}

function applyProbe(node, text, attrs, textAnchor) {
  node.setAttribute('font-family', SCORE_FONT_FAMILY)
  if (attrs.fontSize != null && attrs.fontSize !== '') {
    node.setAttribute('font-size', String(attrs.fontSize))
  } else {
    node.removeAttribute('font-size')
  }
  if (attrs.fontWeight) node.setAttribute('font-weight', String(attrs.fontWeight))
  else node.removeAttribute('font-weight')
  if (attrs.fontStyle) node.setAttribute('font-style', String(attrs.fontStyle))
  else node.removeAttribute('font-style')
  node.setAttribute('text-anchor', textAnchor)
  node.textContent = text
}

/**
 * 用页面上唯一的隐藏 SVG text 量宽度。结果按字号、字重、字形和字符串缓存。
 * @param {string} text
 * @param {{ fontSize?: number | string, fontWeight?: string, fontStyle?: string }} [attrs]
 */
export function measureScoreTextWidth(text, attrs = {}) {
  const value = text == null ? '' : String(text)
  if (!value) return 0
  const key = cacheKey(value, attrs)
  const cached = widthCache.get(key)
  if (cached != null) return cached
  const node = ensureProbe()
  if (!node) {
    const fallback = value.length * 8
    widthCache.set(key, fallback)
    return fallback
  }
  applyProbe(node, value, attrs, 'start')
  const width = node.getComputedTextLength?.() || value.length * 8
  widthCache.set(key, width)
  return width
}

/**
 * 居中锚点的字框，相对基线原点。每个字号和字符串只量一次。
 * @param {string} text
 * @param {number | string} fontSize
 * @param {{ x: number, y: number, width: number, height: number }} fallback
 */
export function measureCenteredGlyphBox(text, fontSize, fallback) {
  const value = text == null ? '' : String(text)
  const size = Number(fontSize) || 0
  const key = `${size}|${value}`
  const cached = glyphCache.get(key)
  if (cached) return cached
  const node = ensureProbe()
  if (!node || !value) {
    glyphCache.set(key, fallback)
    return fallback
  }
  applyProbe(node, value, { fontSize: size }, 'middle')
  let box = fallback
  try {
    const measured = node.getBBox()
    if (measured && measured.width > 0 && measured.height > 0) {
      box = {
        x: measured.x,
        y: measured.y,
        width: measured.width,
        height: measured.height,
      }
    }
  } catch {
    try {
      const count = Math.max(1, node.getNumberOfChars?.() || 1)
      const first = node.getExtentOfChar(0)
      const last = node.getExtentOfChar(count - 1)
      const x = first.x
      const y = Math.min(first.y, last.y)
      const right = last.x + last.width
      const bottom = Math.max(first.y + first.height, last.y + last.height)
      if (right > x && bottom > y) {
        box = { x, y, width: right - x, height: bottom - y }
      }
    } catch {
      /* 保持退路字框 */
    }
  }
  glyphCache.set(key, box)
  return box
}
