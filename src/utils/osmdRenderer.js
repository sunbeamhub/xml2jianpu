import {
  SCORE_TITLE_EDGE_PAD,
  fitScoreTitle,
} from './fitScoreTitle.js'
import { SCORE_FONT_FAMILY } from './scoreFont.js'
import { clampScoreFontSize } from './scoreMetrics.js'
import { buildMusicXmlSchedule } from './musicXmlSchedule.js'
import { measureScoreTextWidth } from './scoreTextMeasure.js'
import { clampPixelScale, tileTallCanvases } from '../jianpu/canvasLines.js'
import {
  formatInstrumentCredit,
  formatRhythmCredit,
} from '../jianpu/meta.js'

/** OSMD：1 单位 = 五线间距 = zoom 1 时 10px */
const OSMD_UNIT_PX_AT_ZOOM_1 = 10
/** EngravingRules.LyricsHeight 默认 2.0 */
const OSMD_LYRICS_HEIGHT = 2
/** EngravingRules.PageLeftMargin / PageRightMargin 默认 5.0 */
const OSMD_PAGE_MARGIN = 5
/** 短于版心超过该值（OSMD 单位）才补边距居中，避免满宽谱被微调 */
const OSMD_CENTER_EPS = 4

export const NOTATION_JIANPU = 'jianpu'
export const NOTATION_STAFF = 'staff'
export const NOTATION_MODES = [NOTATION_JIANPU, NOTATION_STAFF]

/** iOS 12 / Chrome 61 无 Element.replaceChildren */
export function clearElement(el) {
  if (!el) return
  if (typeof el.replaceChildren === 'function') {
    el.replaceChildren()
    return
  }
  while (el.firstChild) el.removeChild(el.firstChild)
}

/** @type {null | { OpenSheetMusicDisplay: Function, TransposeCalculator?: Function }} */
let osmdApi = null
/** @type {null | object} */
let previewOsmd = null
/** @type {null | HTMLElement} */
let previewContainer = null
/** @type {string} */
let previewXml = ''
/** @type {'canvas' | 'svg'} */
let previewBackend = 'canvas'
/** @type {Promise<void> | null} */
let osmdScriptPromise = null
/** OSMD 光标每一步的秒数（与简谱 onset 同一套变速） */
/** @type {number[]} */
let cursorSteps = []
/** OSMD 光标每一步的几何与小节信息 */
/** @type {Array<{ seconds: number, key: string, measureIndex: number, left: number, top: number, width: number, height: number }>} */
let cursorStepMeta = []
/** 五线谱每一拍的水平区间与纵向范围 */
/** @type {Array<{ measureIndex: number, startSec: number, endSec: number, x0: number, x1: number, top: number, height: number, systemIndex: number }>} */
let staffBeatSegments = []

function readWindowOsmd() {
  if (typeof window === 'undefined') return null
  const lib = window.opensheetmusicdisplay
  if (!lib || typeof lib.OpenSheetMusicDisplay !== 'function') return null
  return {
    OpenSheetMusicDisplay: lib.OpenSheetMusicDisplay,
    TransposeCalculator: lib.TransposeCalculator,
  }
}

function loadOsmdScript(url) {
  if (osmdScriptPromise) return osmdScriptPromise
  osmdScriptPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-osmd="true"]')
    if (existing) {
      if (window.opensheetmusicdisplay?.OpenSheetMusicDisplay) {
        resolve()
        return
      }
      existing.addEventListener('load', () => resolve())
      existing.addEventListener('error', () =>
        reject(new Error('无法加载 OpenSheetMusicDisplay'))
      )
      return
    }
    const el = document.createElement('script')
    el.src = url
    el.async = true
    el.dataset.osmd = 'true'
    el.onload = () => resolve()
    el.onerror = () => {
      osmdScriptPromise = null
      reject(new Error('无法加载 OpenSheetMusicDisplay'))
    }
    document.head.appendChild(el)
  })
  return osmdScriptPromise
}

async function loadOsmdApi() {
  if (osmdApi) return osmdApi
  const fromWindow = readWindowOsmd()
  if (fromWindow) {
    osmdApi = fromWindow
    return osmdApi
  }
  // webpack UMD 在 ESM import 里 this 为 undefined；按经典脚本挂到 window
  const urlMod = await import(
    'opensheetmusicdisplay/build/opensheetmusicdisplay.min.js?url'
  )
  await loadOsmdScript(urlMod.default)
  const loaded = readWindowOsmd()
  if (!loaded) {
    throw new Error('无法加载 OpenSheetMusicDisplay')
  }
  osmdApi = loaded
  return osmdApi
}

export function fontSizeToOsmdZoom(fontSize) {
  const px = clampScoreFontSize(fontSize)
  return px / (OSMD_LYRICS_HEIGHT * OSMD_UNIT_PX_AT_ZOOM_1)
}

export function osmdPageFormat(paperSize) {
  return paperSize === 'a3' ? 'A3_P' : 'A4_P'
}

function measuresPerLine(lineBreak) {
  if (lineBreak === 'auto' || lineBreak === 'musicxml' || !lineBreak) return 0
  const n = Number(lineBreak)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** 与简谱 scoreInk 相同：--color-text-primary */
function scoreInk(fallback = '#1C1C1E') {
  if (typeof document === 'undefined') return fallback
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue('--color-text-primary')
    .trim()
  return value || fallback
}

function baseOptions(options) {
  const ink = options.inkColor || scoreInk()
  return {
    autoResize: false,
    backend: options.backend || 'svg',
    disableCursor: options.disableCursor !== false,
    followCursor: false,
    drawTitle: options.drawTitle !== false,
    drawSubtitle: false,
    drawComposer: options.drawComposer !== false,
    drawLyricist: options.drawLyricist !== false,
    drawPartNames: false,
    drawPartAbbreviations: false,
    // 不用 OSMD darkMode（纯白符+纯黑纸）；墨色对齐简谱 token
    darkMode: false,
    defaultColorMusic: ink,
    defaultColorLabel: ink,
    defaultColorTitle: ink,
    newSystemFromXML: options.lineBreak === 'musicxml',
    pageFormat: options.pageFormat || 'Endless',
    defaultFontFamily: SCORE_FONT_FAMILY,
  }
}

function applyEngraving(osmd, options) {
  const rules = osmd.EngravingRules
  if (!rules) return
  rules.RenderXMeasuresPerLineAkaSystem = measuresPerLine(options.lineBreak)
  if ('DisableWebGLInSafariAndIOS' in rules) {
    rules.DisableWebGLInSafariAndIOS = true
  }
  rules.PageBackgroundColor = undefined
  // 播放时间线按小节顺序线性展开，光标也不能跟着反复记号/房子回跳
  rules.CursorIgnoreRepetitions = true
  if ('InstantaneousTempoTextHeight' in rules) {
    rules.InstantaneousTempoTextHeight = OSMD_LYRICS_HEIGHT
  }
  rules.PageLeftMargin = OSMD_PAGE_MARGIN
  rules.PageRightMargin = OSMD_PAGE_MARGIN
  if ('pageLeftMargin' in rules) rules.pageLeftMargin = OSMD_PAGE_MARGIN
  if ('pageRightMargin' in rules) rules.pageRightMargin = OSMD_PAGE_MARGIN
  osmd.zoom = fontSizeToOsmdZoom(options.fontSize)
}

function graphicPages(osmd) {
  const sheet = osmd?.graphic || osmd?.GraphicSheet
  return sheet?.MusicPages || sheet?.musicPages || []
}

function pageSystems(page) {
  return page?.MusicSystems || page?.musicSystems || []
}

function systemWidth(system) {
  const ps = system?.PositionAndShape || system?.positionAndShape
  if (!ps) return 0
  const size = ps.Size || ps.size
  const w = Number(size?.width) || Number(size?.Width) || 0
  if (w > 0) return w
  const borderLeft = Number(ps.BorderLeft) || 0
  const borderRight = Number(ps.BorderRight) || 0
  return Math.max(0, borderRight - borderLeft)
}

function systemMeasureCount(system) {
  const gm = system?.GraphicalMeasures || system?.graphicalMeasures || []
  return gm.length
}

function collectSystems(osmd) {
  const list = []
  for (const page of graphicPages(osmd)) {
    for (const sys of pageSystems(page)) list.push(sys)
  }
  return list
}

/**
 * 短谱：用末行自然宽估算正文宽并左右补边距。
 * 末行明显更短则视为长谱余行，保持满宽、末行左对齐。
 */
function readRule(rules, ...names) {
  for (const name of names) {
    const value = rules?.[name]
    if (value != null && value !== '') return value
  }
  return undefined
}

function writeRule(rules, value, ...names) {
  for (const name of names) {
    if (name in rules || rules[name] != null) rules[name] = value
  }
  if (!(names[0] in rules) && rules[names[0]] == null) {
    rules[names[0]] = value
  }
}

function readPageWidthUnits(osmd, rules, host) {
  const fromRules = Number(readRule(rules, 'PageWidth', 'pageWidth'))
  if (Number.isFinite(fromRules) && fromRules > 0) return fromRules
  const root = host || osmd?.container
  const svg = root?.querySelector?.('svg')
  if (svg) {
    const vb = String(svg.getAttribute('viewBox') || '')
      .trim()
      .split(/[\s,]+/)
      .map(Number)
    if (vb.length === 4 && vb[2] > 0) return vb[2] / OSMD_UNIT_PX_AT_ZOOM_1
    const w = Number(svg.getAttribute('width'))
    const zoom = Number(osmd.zoom) || 1
    if (w > 0 && zoom > 0) return w / (zoom * OSMD_UNIT_PX_AT_ZOOM_1)
  }
  const hostW = Number(root?.clientWidth) || 0
  const zoom = Number(osmd.zoom) || 1
  const canvas = root?.querySelector?.('canvas')
  const canvasW = Number(parseFloat(canvas?.style?.width)) || canvas?.width || 0
  if (canvasW > 0 && zoom > 0) return canvasW / (zoom * OSMD_UNIT_PX_AT_ZOOM_1)
  if (hostW > 0 && zoom > 0) return hostW / (zoom * OSMD_UNIT_PX_AT_ZOOM_1)
  return 0
}

function centerShortStaffSystems(osmd, host) {
  const rules = osmd?.EngravingRules
  if (!rules) return false
  const pageWidth = readPageWidthUnits(osmd, rules, host)
  const left = Number(readRule(rules, 'PageLeftMargin', 'pageLeftMargin'))
  const right = Number(readRule(rules, 'PageRightMargin', 'pageRightMargin'))
  if (!Number.isFinite(pageWidth) || pageWidth <= 0) return false
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false
  const innerW = pageWidth - left - right
  if (innerW <= 0) return false

  const systems = collectSystems(osmd)
  if (!systems.length) return false

  let maxN = 0
  for (const sys of systems) {
    maxN = Math.max(maxN, systemMeasureCount(sys))
  }
  const last = systems[systems.length - 1]
  const lastW = systemWidth(last)
  const lastN = Math.max(1, systemMeasureCount(last))
  const firstN = Math.max(1, systemMeasureCount(systems[0]))
  if (lastW <= 0) return false
  if (systems.length > 1 && lastN < firstN * 0.75) return false

  const naturalLineW = lastW * (maxN / lastN)
  const leftover = innerW - naturalLineW
  if (leftover < OSMD_CENTER_EPS) return false
  const shift = leftover / 2
  writeRule(rules, left + shift, 'PageLeftMargin', 'pageLeftMargin')
  writeRule(rules, right + shift, 'PageRightMargin', 'pageRightMargin')
  return true
}

function renderOsmdCentered(osmd, host, xmlString) {
  openBassLyricGap(osmd, xmlString)
  osmd.render()
  if (centerShortStaffSystems(osmd, host)) osmd.render()
  for (let pass = 0; pass < 2; pass++) {
    if (!fitStaffCredits(osmd, host, xmlString)) break
    osmd.render()
  }
  fitOsmdSheetTitle(osmd, host)
  if (alignGrandStaffLyrics(osmd)) redrawOsmdSheet(osmd)
  paintBassClefHint(osmd, host, xmlString)
}

let defaultMinStaffLineDistance = null

/**
 * 低音有歌词时加大两行谱表的间距。
 * 歌词要和高音歌词同一行，又要离开低音谱号和第 5 线。
 * 实际间距由 MinimumStaffLineDistance 决定，BetweenStaffDistance 只是初值。
 */
function openBassLyricGap(osmd, xmlString) {
  const rules = osmd?.EngravingRules
  if (!rules) return
  if (defaultMinStaffLineDistance == null) {
    const current = Number(rules.MinimumStaffLineDistance)
    defaultMinStaffLineDistance = Number.isFinite(current) && current > 0 ? current : 4
  }
  const hasBassLyrics = xmlStaffHasLyrics(xmlString, 2)
  const next = hasBassLyrics ? defaultMinStaffLineDistance + 3 : defaultMinStaffLineDistance
  rules.MinimumStaffLineDistance = next
  const between = Number(rules.BetweenStaffDistance)
  if (hasBassLyrics && Number.isFinite(between)) {
    rules.BetweenStaffDistance = Math.max(between, next + 1)
  }
}

/** 作词侧的音色和右侧署名叠在一起时，按页宽缩小这两行字 */
function fitStaffCredits(osmd, host, xmlString) {
  const rules = osmd?.EngravingRules
  const svg = scoreSvg(host)
  if (!rules || !svg) return false
  const leftText = [
    formatInstrumentCredit(readXmlCreator(xmlString, 'instrument')),
    formatRhythmCredit(readXmlCreator(xmlString, 'rhythm')),
  ]
    .filter(Boolean)
    .join('  ')
  const composerLines = readXmlCreator(xmlString, 'composer')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  const texts = [...svg.querySelectorAll('text')]
  const norm = (el) => el.textContent.replace(/\s+/g, ' ').trim()
  const leftNorm = leftText.replace(/\s+/g, ' ').trim()
  const leftEl = leftNorm ? texts.find((el) => norm(el) === leftNorm) : null
  const rightEls = composerLines
    .map((line) => texts.find((el) => norm(el) === line))
    .filter(Boolean)
  if (!rightEls.length && composerLines.length) {
    const flat = composerLines.join(' ')
    const joined = texts.find((el) => norm(el) === flat)
    if (joined) rightEls.push(joined)
  }
  if (!rightEls.length) return false
  const page = svg.getBoundingClientRect()
  const leftBox = leftEl ? leftEl.getBoundingClientRect() : null
  const rightBoxes = rightEls.map((el) => el.getBoundingClientRect())
  const collides =
    (leftBox &&
      rightBoxes.some(
        (box) =>
          leftBox.right + 8 > box.left &&
          leftBox.left < box.right &&
          leftBox.bottom > box.top &&
          leftBox.top < box.bottom
      )) ||
    rightBoxes.some((box) => box.left < page.left + 4 || box.right > page.right - 4)
  if (!collides) return false
  const leftW = leftBox?.width || 0
  const rightW = Math.max(...rightBoxes.map((box) => box.width))
  // 署名画在谱表左右边距里，不能用整页 SVG 宽度
  const outerLeft = leftBox
    ? leftBox.left
    : Math.min(page.left + 8, ...rightBoxes.map((box) => box.left))
  const outerRight = leftBox
    ? Math.max(...rightBoxes.map((box) => box.right))
    : page.right - 8
  const have = Math.max(1, outerRight - outerLeft)
  const need = leftW + rightW + 16
  if (!(need > have + 1)) return false
  const factor = Math.max(0.55, (have - 16) / need)
  const nextComposer = rules.SheetComposerHeight * factor
  const nextAuthor = rules.SheetAuthorHeight * factor
  if (nextComposer < 1.05 || nextAuthor < 1.05) return false
  rules.SheetComposerHeight = nextComposer
  rules.SheetAuthorHeight = nextAuthor
  return true
}

function scoreSvg(host) {
  if (!host) return null
  return [...host.querySelectorAll('svg')].sort(
    (a, b) => b.querySelectorAll('path').length - a.querySelectorAll('path').length
  )[0]
}

/** 一个音符里指定谱表是否带歌词。谱表号和歌词之间可以有符干、连梁。 */
function xmlStaffHasLyrics(xml, staffNum) {
  const staff = new RegExp(`<staff>\\s*${staffNum}\\s*</staff>`, 'i')
  return String(xml || '')
    .split(/<\/note>/i)
    .some((note) => staff.test(note) && /<lyric\b/i.test(note))
}

function finiteNum(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function medianNum(values) {
  const nums = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b)
  if (!nums.length) return null
  return nums[Math.floor(nums.length / 2)]
}

function lyricEntriesOnStaffLine(staffLine) {
  const entries = []
  const measures = staffLine?.Measures || staffLine?.measures || []
  for (const measure of measures) {
    const staffEntries = measure?.staffEntries || measure?.StaffEntries || []
    for (const staffEntry of staffEntries) {
      const lyrics = staffEntry?.LyricsEntries || staffEntry?.lyricsEntries || []
      for (const lyric of lyrics) {
        const label = lyric?.GraphicalLabel || lyric?.graphicalLabel
        const abs = label?.PositionAndShape?.AbsolutePosition
        if (!label || finiteNum(abs?.y) == null) continue
        const verse = Number(
          lyric?.LyricsEntry?.VerseNumber ?? lyric?.lyricsEntry?.VerseNumber ?? 1
        )
        entries.push({ label, verse: Number.isFinite(verse) ? verse : 1 })
      }
    }
  }
  return entries
}

/** 基线在字心下方。用字高的一半把字心放到两行谱表正中。 */
function lyricBaselineDrop(label) {
  const height = finiteNum(label?.PositionAndShape?.Size?.height)
  return height != null && height > 0 ? height * 0.42 : 0.8
}

/**
 * 双手谱里，高音和低音的歌词画到同一行，落在高音第 1 线与低音第 5 线正中。
 * 只有一行谱表有词时不动。改的是排版坐标，画布和矢量都在随后重画时用上。
 * @returns {boolean} 是否改过坐标，需要重画
 */
function alignGrandStaffLyrics(osmd) {
  const graphic = osmd?.graphic || osmd?.GraphicSheet
  const pages = graphic?.MusicPages || graphic?.musicPages || []
  const systems = pages.flatMap((page) => page?.MusicSystems || page?.musicSystems || [])
  const grand = systems
    .map((system) => system?.StaffLines || system?.staffLines || [])
    .filter((lines) => lines.length >= 2)
  const trebleHasLyrics = grand.some((lines) => lyricEntriesOnStaffLine(lines[0]).length)
  const bassHasLyrics = grand.some((lines) => lyricEntriesOnStaffLine(lines[1]).length)
  if (!trebleHasLyrics || !bassHasLyrics) return false
  let moved = false
  for (const system of systems) {
    const staffLines = system?.StaffLines || system?.staffLines || []
    if (staffLines.length < 2) continue
    const groups = staffLines.map((line) => lyricEntriesOnStaffLine(line))
    if (!groups.some((group) => group.length)) continue
    const sysY = finiteNum(system?.PositionAndShape?.AbsolutePosition?.y)
    const trebleY = finiteNum(staffLines[0]?.PositionAndShape?.RelativePosition?.y)
    const bassY = finiteNum(staffLines[1]?.PositionAndShape?.RelativePosition?.y)
    const trebleH = finiteNum(staffLines[0]?.StaffHeight ?? staffLines[0]?.staffHeight) ?? 4
    if (sysY == null || trebleY == null || bassY == null) continue
    const trebleBottom = sysY + trebleY + trebleH
    const bassTop = sysY + bassY
    const drop = medianNum(groups.flat().map((item) => lyricBaselineDrop(item.label))) ?? 0.8
    const target = (trebleBottom + bassTop) / 2 + drop
    staffLines.forEach((staffLine, index) => {
      const group = groups[index]
      if (!group.length) return
      const firstVerse = group.filter((item) => item.verse <= 1)
      const sample = firstVerse.length ? firstVerse : group
      const current = medianNum(
        sample.map((item) => finiteNum(item.label.PositionAndShape.AbsolutePosition.y))
      )
      if (current == null) return
      const delta = target - current
      if (Math.abs(delta) < 0.05) return
      shiftStaffLyricLine(staffLine, group, delta)
      moved = true
    })
  }
  return moved
}

function shiftPoint(point, dy) {
  if (point && Number.isFinite(point.y)) point.y += dy
}

function shiftStaffLyricLine(staffLine, group, delta) {
  for (const item of group) {
    const shape = item.label.PositionAndShape
    shiftPoint(shape?.AbsolutePosition, delta)
    shiftPoint(shape?.RelativePosition, delta)
  }
  const dashes = staffLine?.LyricsDashes || staffLine?.lyricsDashes || []
  for (const dash of dashes) {
    const shape = dash?.PositionAndShape
    shiftPoint(shape?.AbsolutePosition, delta)
    shiftPoint(shape?.RelativePosition, delta)
  }
  // 第一次绘制会把延音线改成绝对坐标。重画前改回相对坐标，并加上同一行的位移。
  const staffAbs = staffLine?.PositionAndShape?.AbsolutePosition
  const lines = staffLine?.LyricLines || staffLine?.lyricLines || []
  for (const line of lines) {
    if (!line?.start || !line?.end || !staffAbs) continue
    line.start.x -= staffAbs.x
    line.end.x -= staffAbs.x
    line.start.y -= staffAbs.y
    line.end.y -= staffAbs.y
    line.start.y += delta
    line.end.y += delta
  }
}

function redrawOsmdSheet(osmd) {
  const drawer = osmd?.drawer
  const graphic = osmd?.graphic || osmd?.GraphicSheet
  if (!drawer || !graphic || typeof drawer.drawSheet !== 'function') return
  if (typeof drawer.clear === 'function') drawer.clear()
  drawer.drawSheet(graphic)
}

function normalizeTitleText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim()
}

function readFontSizePx(el) {
  const attr = parseFloat(el.getAttribute('font-size'))
  if (attr > 0) return attr
  if (typeof getComputedStyle !== 'function') return 0
  const computed = parseFloat(getComputedStyle(el).fontSize)
  return computed > 0 ? computed : 0
}

/** OSMD 曲名是左锚的单行 text；缩小后按原字宽中心放回 */
function fitOsmdTitleText(el, maxWidth) {
  const fontSize = readFontSizePx(el)
  const y = parseFloat(el.getAttribute('y'))
  const x = parseFloat(el.getAttribute('x'))
  if (!(fontSize > 0) || !Number.isFinite(y)) return
  const before = el.getComputedTextLength?.() || 0
  const fitted = fitScoreTitle(el, { fontSize, baseline: y, maxWidth })
  if (!(fitted.scale < 1)) return
  el.setAttribute('font-size', `${fitted.fontSize}px`)
  el.setAttribute('y', String(fitted.baseline))
  if (!Number.isFinite(x) || !(before > 0)) return
  const anchor = (el.getAttribute('text-anchor') || 'start').toLowerCase()
  if (anchor === 'middle') return
  const after = el.getComputedTextLength?.() || before * fitted.scale
  const center = anchor === 'end' ? x - before / 2 : x + before / 2
  const nextX = anchor === 'end' ? center + after / 2 : center - after / 2
  el.setAttribute('x', String(nextX))
}

/** 字宽和 viewBox 同一套用户单位；边距按显示宽度折回 8px */
function sheetTitleMaxWidth(svg) {
  const box = svg.viewBox && svg.viewBox.baseVal
  const userW =
    box && box.width > 0
      ? box.width
      : parseFloat(svg.getAttribute('width')) || svg.clientWidth || 0
  const cssW = parseFloat(svg.getAttribute('width')) || svg.clientWidth || userW
  if (!(userW > 0)) return 1
  const pad = cssW > 0 ? SCORE_TITLE_EDGE_PAD * (userW / cssW) : SCORE_TITLE_EDGE_PAD
  return Math.max(1, userW - 2 * pad)
}

function fitOsmdSheetTitle(osmd, host) {
  const title = normalizeTitleText(readSheetTitle(osmd))
  if (!title || !host) return
  host.querySelectorAll('svg').forEach((svg) => {
    const maxWidth = sheetTitleMaxWidth(svg)
    svg.querySelectorAll('text').forEach((el) => {
      if (normalizeTitleText(el.textContent) !== title) return
      fitOsmdTitleText(el, maxWidth)
    })
  })
}

function applyOsmdOptions(osmd, options) {
  osmd.setOptions(baseOptions(options))
  applyEngraving(osmd, options)
}

function applyTranspose(osmd, semitones) {
  const n = Number(semitones) || 0
  if (!osmd.Sheet) return
  osmd.Sheet.Transpose = n
  if (osmd.graphic && typeof osmd.updateGraphic === 'function') {
    try {
      osmd.updateGraphic()
    } catch {
      /* 首次绘制尚无 graphic */
    }
  }
}

function createOsmd(api, container, options) {
  const osmd = new api.OpenSheetMusicDisplay(container, baseOptions(options))
  if (api.TransposeCalculator) {
    osmd.TransposeCalculator = new api.TransposeCalculator()
  }
  applyEngraving(osmd, options)
  return osmd
}

function readXmlCreator(xml, type) {
  const re = new RegExp(
    `<creator\\b[^>]*\\btype\\s*=\\s*["']${type}["'][^>]*>([\\s\\S]*?)</creator>`,
    'i'
  )
  const match = String(xml || '').match(re)
  if (!match) return ''
  return match[1].replace(/\s+/g, ' ').trim()
}

/**
 * OSMD 把作词画在作曲同一行的左侧。没有作词时，用这一侧显示音色。
 */
function applyStaffInstrumentCredit(osmd, xmlString) {
  const sheet = osmd?.Sheet
  if (!sheet || readXmlCreator(xmlString, 'lyricist')) return
  const credit = [
    formatInstrumentCredit(readXmlCreator(xmlString, 'instrument')),
    formatRhythmCredit(readXmlCreator(xmlString, 'rhythm')),
  ]
    .filter(Boolean)
    .join('  ')
  if (!credit || sheet.LyricistString === credit) return
  sheet.LyricistString = credit
}

/**
 * 手位数字像歌词一样，写在第一个 G3 的谱表下方，横向上对准这个音。
 * @param {object} osmd
 * @param {HTMLElement} host
 * @param {string} xmlString
 */
function paintBassClefHint(osmd, host, xmlString) {
  const hint = readXmlCreator(xmlString, 'clef-hint').replace(/\s+/g, '')
  if (!hint || !host) return
  const svg = scoreSvg(host)
  const head = firstG3Notehead(osmd)
  if (!svg || !head) return
  const headBox = head.getBoundingClientRect()
  const center = svgUserPoint(
    svg,
    headBox.left + headBox.width / 2,
    headBox.top + headBox.height / 2
  )
  if (!center) return
  const staff = staffContaining(svg, center.y)
  if (!staff) return
  const sample = lyricNear(svg, center.x)
  const fontSize =
    parseFloat(sample?.getAttribute('font-size')) || Math.max(10, staff.space * 1.6)
  const text = document.createElementNS('http://www.w3.org/2000/svg', 'text')
  text.setAttribute('class', 'bass-clef-hint')
  text.setAttribute('x', String(center.x))
  text.setAttribute('y', String(staff.bottom + staff.space * 0.35 + fontSize * 0.92))
  text.setAttribute('text-anchor', 'middle')
  text.setAttribute('font-size', String(fontSize))
  text.setAttribute('font-family', SCORE_FONT_FAMILY)
  text.setAttribute('font-weight', 'bold')
  text.setAttribute('fill', scoreInk())
  text.textContent = hint
  svg.appendChild(text)
}

function lyricNear(svg, x) {
  let best = null
  let bestDx = Infinity
  for (const el of svg.querySelectorAll('text')) {
    if (el.classList.contains('bass-clef-hint')) continue
    const label = el.textContent.replace(/\s+/g, '')
    if (!/[\u4e00-\u9fff]/.test(label) || label.length > 8) continue
    const dx = Math.abs(parseFloat(el.getAttribute('x')) - x)
    if (dx < bestDx) {
      best = el
      bestDx = dx
    }
  }
  return best
}

function staffContaining(svg, y) {
  const lines = []
  for (const el of svg.querySelectorAll('path')) {
    const box = el.getBBox()
    if (!(box.width > 80) || box.height > 2) continue
    if (!lines.some((line) => Math.abs(line - box.y) < 2)) lines.push(box.y)
  }
  lines.sort((a, b) => a - b)
  for (let i = 0; i + 4 < lines.length; i++) {
    const top = lines[i]
    const bottom = lines[i + 4]
    const space = (bottom - top) / 4
    if (space < 6 || space > 18) continue
    const gaps = [1, 2, 3, 4].map((k) => lines[i + k] - lines[i + k - 1])
    if (gaps.some((gap) => Math.abs(gap - space) > 2)) continue
    if (y >= top - space && y <= bottom + space) return { top, bottom, space }
  }
  return null
}

function svgUserPoint(svg, clientX, clientY) {
  const rect = svg.getBoundingClientRect()
  if (!(rect.width > 0) || !(rect.height > 0)) return null
  const box = svg.viewBox && svg.viewBox.baseVal
  const width = box && box.width > 0 ? box.width : rect.width
  const height = box && box.height > 0 ? box.height : rect.height
  const originX = box && box.width > 0 ? box.x : 0
  const originY = box && box.height > 0 ? box.y : 0
  return {
    x: originX + ((clientX - rect.left) / rect.width) * width,
    y: originY + ((clientY - rect.top) / rect.height) * height,
  }
}

function firstG3Notehead(osmd) {
  const graphic = osmd?.graphic || osmd?.GraphicSheet
  const columns = graphic?.MeasureList || graphic?.measureList
  if (!Array.isArray(columns)) return null
  for (const column of columns) {
    const measures = Array.isArray(column) ? column : []
    for (const measure of measures) {
      const entries = measure?.staffEntries || measure?.StaffEntries || []
      for (const entry of entries) {
        const voices = entry.graphicalVoiceEntries || entry.GraphicalVoiceEntries || []
        for (const voice of voices) {
          for (const note of voice?.notes || []) {
            const pitch = note.sourceNote?.Pitch || note.SourceNote?.Pitch
            // OSMD 内部八度比 MusicXML 低 3：G3 记成 G0
            if (!pitch || pitch.FundamentalNote !== 7 || pitch.Octave + 3 !== 3) continue
            const heads = typeof note.getNoteheadSVGs === 'function' ? note.getNoteheadSVGs() : []
            if (heads[0]) return heads[0]
          }
        }
      }
    }
  }
  return null
}

function readSheetTitle(osmd) {
  const sheet = osmd?.Sheet
  if (!sheet) return ''
  if (typeof sheet.TitleString === 'string' && sheet.TitleString.trim()) {
    return sheet.TitleString.trim()
  }
  const title = sheet.Title
  if (typeof title === 'string' && title.trim()) return title.trim()
  if (title && typeof title.text === 'string' && title.text.trim()) {
    return title.text.trim()
  }
  return ''
}

/** 当前字号下最宽一行谱表的像素宽（含基础页边，不含为短谱居中而加的空白） */
export function measureStaffBodyWidth(osmd) {
  const zoom = Number(osmd?.zoom) || 1
  const pxPerUnit = zoom * OSMD_UNIT_PX_AT_ZOOM_1
  let maxSys = 0
  for (const sys of collectSystems(osmd)) {
    maxSys = Math.max(maxSys, systemWidth(sys))
  }
  if (maxSys <= 0 || pxPerUnit <= 0) return 0
  return Math.ceil((OSMD_PAGE_MARGIN * 2 + maxSys) * pxPerUnit)
}

function shrinkStaffTitle(osmd, host) {
  const title = normalizeTitleText(readSheetTitle(osmd))
  const rules = osmd?.EngravingRules
  if (!title || !rules || !(Number(rules.SheetTitleHeight) > 0)) return
  const zoom = Number(osmd.zoom) || 1
  const px = Number(rules.SheetTitleHeight) * zoom * OSMD_UNIT_PX_AT_ZOOM_1
  const width = Math.max(1, Number(host?.clientWidth) || measureStaffBodyWidth(osmd) || 800)
  const measured = measureScoreTextWidth(title, { fontSize: px, fontWeight: 'bold' })
  const max = Math.max(1, width - 16)
  if (measured > max + 0.5) rules.SheetTitleHeight *= max / measured
}

function staffCssSize(container) {
  const stack = container?.querySelector?.('.staff-canvas-stack')
  const canvas = container?.querySelector?.('canvas')
  const w = parseFloat(stack?.style?.width) || parseFloat(canvas?.style?.width) || container?.clientWidth || 0
  const h = parseFloat(stack?.style?.height) || parseFloat(canvas?.style?.height) || container?.scrollHeight || 0
  return { w, h }
}

function withStaffPixelScale(scale, fn) {
  const extra = Number(scale) || 1
  if (!(extra > 0) || Math.abs(extra - 1) < 0.02) return fn()
  const desc = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio')
  const native = window.devicePixelRatio || 1
  try {
    Object.defineProperty(window, 'devicePixelRatio', {
      configurable: true,
      get: () => native * extra,
    })
  } catch {
    return fn()
  }
  try {
    return fn()
  } finally {
    try {
      if (desc) Object.defineProperty(window, 'devicePixelRatio', desc)
    } catch {
      /* 恢复失败时留下放大后的像素比，下一次绘制会再改 */
    }
  }
}

export function measureOsmdSize(container) {
  if (!container) return { width: 1, height: 1 }
  const svgs = container.querySelectorAll('svg')
  let width = Number(container.style.width) || container.clientWidth || 1
  let height = 0
  svgs.forEach((svg) => {
    const sw = Number(svg.getAttribute('width')) || svg.clientWidth || 0
    const sh = Number(svg.getAttribute('height')) || svg.clientHeight || 0
    if (sw > width) width = sw
    height += sh
  })
  const surfaces = container.querySelectorAll('.staff-canvas-stack').length
    ? container.querySelectorAll('.staff-canvas-stack')
    : container.querySelectorAll('canvas')
  surfaces.forEach((el) => {
    const sw = parseFloat(el.style.width) || el.width || 0
    const sh = parseFloat(el.style.height) || el.height || 0
    if (sw > width) width = sw
    height += sh
  })
  if (height < 1) {
    height = Math.max(container.scrollHeight, container.offsetHeight, 1)
  }
  return {
    width: Math.max(1, Math.ceil(width)),
    height: Math.max(1, Math.ceil(height)),
  }
}

/**
 * MusicXML 字符串或以 < 开头以外的内容视为可 fetch 的 URL。
 * @param {string} source
 * @returns {Promise<string>}
 */
export async function resolveMusicXml(source) {
  const raw = String(source || '')
  const s = raw.trim()
  if (!s) throw new Error('MusicXML 内容为空')
  if (s.startsWith('<') || s.startsWith('<?')) return raw
  const res = await fetch(source)
  if (!res.ok) {
    throw new Error(`无法加载 MusicXML (${res.status})`)
  }
  return res.text()
}

function accentColor() {
  if (typeof document === 'undefined') return '#0a84ff'
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue('--color-accent')
    .trim()
  return value || '#0a84ff'
}

function dangerColor() {
  if (typeof document === 'undefined') return '#e03131'
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue('--color-danger')
    .trim()
  return value || '#e03131'
}

function timestampQuarters(iterator) {
  const frac = iterator?.currentTimeStamp ?? iterator?.CurrentTimeStamp
  const whole = Number(frac?.RealValue)
  return Number.isFinite(whole) ? whole * 4 : null
}

function iteratorMeasureIndex(iterator) {
  const idx = iterator?.currentMeasureIndex ?? iterator?.CurrentMeasureIndex
  return Number.isFinite(Number(idx)) ? Math.max(0, Math.trunc(Number(idx))) : 0
}

function findVisibleGraphicalMeasure(graphic, measureIndex) {
  if (!graphic) return null
  const nStaves = Number(graphic.NumberOfStaves ?? graphic.numberOfStaves) || 1
  if (typeof graphic.findGraphicalMeasure === 'function') {
    for (let s = 0; s < nStaves; s++) {
      const gm = graphic.findGraphicalMeasure(measureIndex, s)
      if (gm && (!gm.ParentStaff || gm.ParentStaff.isVisible?.() !== false)) {
        return gm
      }
    }
  }
  const row = (graphic.MeasureList || graphic.measureList)?.[measureIndex]
  if (Array.isArray(row)) {
    for (const gm of row) {
      if (gm) return gm
    }
  }
  return null
}

function systemVerticalSpanUnits(system) {
  const staffLines = system?.StaffLines || system?.staffLines || []
  const sysAbsY = Number(system?.PositionAndShape?.AbsolutePosition?.y)
  if (!staffLines.length || !Number.isFinite(sysAbsY)) return null
  const firstRelY = Number(staffLines[0]?.PositionAndShape?.RelativePosition?.y) || 0
  const topY = sysAbsY + firstRelY
  const last = staffLines[staffLines.length - 1]
  const lastRelY = Number(last?.PositionAndShape?.RelativePosition?.y) || 0
  const lastH = Number(last?.StaffHeight ?? last?.staffHeight) || 4
  const bottomY = sysAbsY + lastRelY + lastH
  return {
    topY,
    heightY: Math.max(4, bottomY - topY),
  }
}

function resolveIteratorStepGeometry(osmd, cursor, iterator, systemsList, pxPerUnit) {
  const graphic = osmd?.graphic || osmd?.GraphicSheet
  if (!graphic || !iterator) return null
  const measureIndex = iteratorMeasureIndex(iterator)
  let entries = []
  if (typeof iterator.CurrentVisibleVoiceEntries === 'function') {
    entries = iterator.CurrentVisibleVoiceEntries() || []
  } else if (Array.isArray(iterator.CurrentVoiceEntries)) {
    entries = iterator.CurrentVoiceEntries
  }
  const staffEntries = []
  for (const ve of entries) {
    if (!ve) continue
    let se = null
    if (typeof cursor?.getStaffEntryFromVoiceEntry === 'function') {
      try {
        se = cursor.getStaffEntryFromVoiceEntry(ve)
      } catch {
        se = null
      }
    }
    if (!se && typeof graphic.findGraphicalStaffEntryFromMeasureList === 'function') {
      const sse = ve.ParentSourceStaffEntry || ve.parentSourceStaffEntry
      const mListIdx = sse?.VerticalContainerParent?.ParentMeasure?.measureListIndex ?? measureIndex
      const staffId = sse?.ParentStaff?.idInMusicSheet ?? 0
      try {
        se = graphic.findGraphicalStaffEntryFromMeasureList(staffId, mListIdx, sse)
      } catch {
        se = null
      }
    }
    if (se) staffEntries.push(se)
  }

  let chosenEntry = null
  const reliable = staffEntries.filter((se) =>
    typeof graphic.isReliableCursorXAnchor === 'function'
      ? graphic.isReliableCursorXAnchor(se)
      : true
  )
  const pool = reliable.length ? reliable : staffEntries
  for (const se of pool) {
    const x = Number(se?.PositionAndShape?.AbsolutePosition?.x)
    if (!Number.isFinite(x)) continue
    if (!chosenEntry || x < Number(chosenEntry.PositionAndShape.AbsolutePosition.x)) {
      chosenEntry = se
    }
  }

  let xUnits = null
  let system = null
  if (chosenEntry) {
    xUnits = Number(chosenEntry.PositionAndShape.AbsolutePosition.x)
    system = chosenEntry.parentMeasure?.ParentMusicSystem || chosenEntry.parentMeasure?.parentMusicSystem
  } else if (
    typeof graphic.calculateXPositionFromTimestamp === 'function' &&
    (iterator.currentTimeStamp || iterator.CurrentTimeStamp)
  ) {
    try {
      const pair = graphic.calculateXPositionFromTimestamp(
        iterator.currentTimeStamp || iterator.CurrentTimeStamp
      )
      if (Array.isArray(pair) && Number.isFinite(Number(pair[0]))) {
        xUnits = Number(pair[0])
        system = pair[1] || null
      }
    } catch {
      /* fallback to measure */
    }
  }

  const gm = findVisibleGraphicalMeasure(graphic, measureIndex)
  if (!system && gm) {
    system = gm.ParentMusicSystem || gm.parentMusicSystem
  }
  if (!Number.isFinite(xUnits) && gm) {
    const mx = Number(gm.PositionAndShape?.AbsolutePosition?.x)
    const beginW = Number(gm.beginInstructionsWidth) || 0
    if (Number.isFinite(mx)) xUnits = mx + beginW
  }
  if (!Number.isFinite(xUnits) || !system) return null
  const vSpan = systemVerticalSpanUnits(system)
  if (!vSpan) return null
  const sysIdx = systemsList.indexOf(system)
  return {
    measureIndex,
    systemIndex: sysIdx >= 0 ? sysIdx : 0,
    anchorX: xUnits * pxPerUnit,
    left: (xUnits - 1.5) * pxPerUnit,
    top: vSpan.topY * pxPerUnit,
    width: 3 * pxPerUnit,
    height: vSpan.heightY * pxPerUnit,
  }
}

function iteratorMeasureStartQuarters(iterator) {
  const measure = iterator?.CurrentMeasure ?? iterator?.currentMeasure
  const ts = measure?.AbsoluteTimestamp ?? measure?.absoluteTimestamp
  const whole = Number(ts?.RealValue)
  return Number.isFinite(whole) ? whole * 4 : null
}

/**
 * 藏起光标按乐谱顺序走一遍 next()（不跟反复），提取每步所在小节、
 * 小节内偏移（四分音符数）与精确几何框。秒数由 expandCursorSteps 按演奏遍次换算。
 * @param {object} osmd
 */
function collectCursorSteps(osmd) {
  const cursor = osmd?.cursor
  const meta = []
  if (!cursor?.reset || !cursor.next) return meta
  const sheetRules = (osmd.Sheet || osmd.sheet)?.Rules
  if (sheetRules) sheetRules.CursorIgnoreRepetitions = true
  try {
    cursor.hide()
  } catch {
    return meta
  }
  cursor.reset()
  const iterator = cursor.Iterator || cursor.iterator
  if (!iterator) return meta
  const zoom = Number(osmd?.zoom) || 1
  const pxPerUnit = zoom * OSMD_UNIT_PX_AT_ZOOM_1
  const systemsList = collectSystems(osmd)
  let prevQuarter = -1
  let guard = 0
  /** 小节起点（四分音符），取不到 OSMD 的小节时间戳时用该小节第一步代替 */
  const measureStartQ = new Map()
  while (!iterator.EndReached && guard < 8000) {
    const quarters = timestampQuarters(iterator)
    if (quarters == null) break
    if (prevQuarter >= 0 && quarters < prevQuarter - 1e-4) break
    prevQuarter = quarters
    const geom = resolveIteratorStepGeometry(
      osmd,
      cursor,
      iterator,
      systemsList,
      pxPerUnit
    )
    const measureIndex = geom ? geom.measureIndex : iteratorMeasureIndex(iterator)
    if (!measureStartQ.has(measureIndex)) {
      measureStartQ.set(measureIndex, iteratorMeasureStartQuarters(iterator) ?? quarters)
    }
    meta.push({
      offsetQ: Math.max(0, quarters - measureStartQ.get(measureIndex)),
      measureIndex,
      systemIndex: geom ? geom.systemIndex : 0,
      anchorX: geom ? geom.anchorX : null,
      left: geom ? geom.left : null,
      top: geom ? geom.top : null,
      width: geom ? geom.width : 3 * pxPerUnit,
      height: geom ? geom.height : 4 * pxPerUnit,
    })
    cursor.next()
    guard++
    if (iterator.EndReached) break
    const nextQuarter = timestampQuarters(iterator)
    if (nextQuarter != null && Math.abs(nextQuarter - quarters) < 1e-6) break
  }
  cursor.reset()
  cursor.hide()
  return meta
}

/**
 * 按演奏遍次（含反复展开）把每小节的光标步换算成秒，按时间排好。
 * 每小节内速度不变，与 musicXmlSchedule 一致。
 * 秒数贴到日程里最近的音符 onset 上，key 才能和跟弹步骤对上。
 * @param {Array<{ offsetQ: number, measureIndex: number }>} rawMeta
 * @param {Array<{ measureIndex: number, startSec: number, endSec: number, bpm?: number }>} passes
 * @param {Array<{ time: number }>} [slots]
 */
function expandCursorSteps(rawMeta, passes, slots) {
  const onsets = [...new Set((slots || []).map((s) => s.time))].sort((a, b) => a - b)
  const snap = (sec) => {
    let lo = 0
    let hi = onsets.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (onsets[mid] < sec) lo = mid + 1
      else hi = mid
    }
    let best = sec
    for (const k of [lo - 1, lo]) {
      const t = onsets[k]
      if (t != null && Math.abs(t - sec) < 2e-3 && Math.abs(t - sec) < Math.abs(best - sec) + 1e-9) best = t
    }
    return best
  }
  const byMeasure = new Map()
  for (const item of rawMeta) {
    if (!byMeasure.has(item.measureIndex)) byMeasure.set(item.measureIndex, [])
    byMeasure.get(item.measureIndex).push(item)
  }
  const meta = []
  for (const pass of passes || []) {
    const list = byMeasure.get(pass.measureIndex)
    if (!list) continue
    const bpm = Number(pass.bpm) > 0 ? Number(pass.bpm) : 0
    for (const item of list) {
      const offsetSec = bpm ? (item.offsetQ * 60) / bpm : 0
      const sec = snap(pass.startSec + offsetSec)
      meta.push({ ...item, seconds: sec, key: sec.toFixed(4) })
    }
  }
  meta.sort((a, b) => a.seconds - b.seconds)
  return meta
}

function buildStaffBeatSegments(osmd, stepMeta, measureTimeline) {
  const segments = []
  if (!measureTimeline?.length) return segments
  let measureTotal = 0
  for (const m of measureTimeline) measureTotal = Math.max(measureTotal, m.measureIndex + 1)
  const graphic = osmd?.graphic || osmd?.GraphicSheet
  const zoom = Number(osmd?.zoom) || 1
  const pxPerUnit = zoom * OSMD_UNIT_PX_AT_ZOOM_1
  const overhangPx = Math.max(6, Math.round(9 * zoom))
  const systems = collectSystems(osmd)

  /** @type {Map<number, { systemIndex: number, leftPx: number, contentStartPx: number, rightPx: number, topPx: number, heightPx: number }>} */
  const measureBoxes = new Map()
  for (let j = 0; j < measureTotal; j++) {
    const gm = findVisibleGraphicalMeasure(graphic, j)
    if (!gm) continue
    const ps = gm.PositionAndShape || gm.positionAndShape
    const abs = ps?.AbsolutePosition || ps?.absolutePosition
    const size = ps?.Size || ps?.size
    const sys = gm.ParentMusicSystem || gm.parentMusicSystem
    const vSpan = systemVerticalSpanUnits(sys)
    const x = Number(abs?.x ?? abs?.X)
    const w =
      Number(size?.width ?? size?.Width) ||
      Number(ps?.BorderRight) - Number(ps?.BorderLeft) ||
      0
    if (!Number.isFinite(x) || !(w > 0) || !vSpan) continue
    const beginW = Math.max(0, Number(gm.beginInstructionsWidth) || 0)
    const endW = Math.max(0, Number(gm.endInstructionsWidth) || 0)
    const sysIdx = systems.indexOf(sys)
    measureBoxes.set(j, {
      systemIndex: sysIdx >= 0 ? sysIdx : 0,
      leftPx: x * pxPerUnit,
      contentStartPx: (x + beginW) * pxPerUnit,
      rightPx: Math.max(x + beginW, x + w - endW) * pxPerUnit,
      topPx: vSpan.topY * pxPerUnit,
      heightPx: vSpan.heightY * pxPerUnit,
    })
  }

  const stepsByMeasure = new Map()
  for (const item of stepMeta || []) {
    if (!Number.isFinite(item?.anchorX)) continue
    if (!stepsByMeasure.has(item.measureIndex)) {
      stepsByMeasure.set(item.measureIndex, [])
    }
    stepsByMeasure.get(item.measureIndex).push(item)
  }

  /** 每小节的几何只算一次，反复的各遍共用 */
  const geomCache = new Map()
  const measureGeom = (j) => {
    if (geomCache.has(j)) return geomCache.get(j)
    const geom = computeMeasureGeom(j)
    geomCache.set(j, geom)
    return geom
  }
  const computeMeasureGeom = (j) => {
    const mSteps = stepsByMeasure.get(j) || []
    const mBox = measureBoxes.get(j)
    const firstStep = mSteps[0]
    const lastStep = mSteps[mSteps.length - 1]
    if (!mBox && !firstStep) return null

    const baseTop = mBox ? mBox.topPx : firstStep.top
    const baseHeight = mBox ? mBox.heightPx : firstStep.height
    const top = baseTop - overhangPx
    const height = baseHeight + overhangPx * 2
    const systemIndex = mBox ? mBox.systemIndex : firstStep.systemIndex

    const startX = firstStep
      ? firstStep.anchorX
      : mBox.contentStartPx
    let endX = mBox ? mBox.rightPx : startX + 80 * zoom
    const nextBox = measureBoxes.get(j + 1)
    const nextFirstStep = (stepsByMeasure.get(j + 1) || [])[0]
    if (
      nextBox &&
      nextBox.systemIndex === systemIndex &&
      nextFirstStep &&
      nextFirstStep.anchorX > startX &&
      nextBox.contentStartPx - nextBox.leftPx <= 2 * pxPerUnit
    ) {
      endX = nextFirstStep.anchorX
    } else if (lastStep && lastStep.anchorX + 1.5 * pxPerUnit > endX) {
      endX = lastStep.anchorX + 1.5 * pxPerUnit
    }
    return { mSteps, startX, endX, top, height, systemIndex }
  }

  for (const mTime of measureTimeline) {
    if (!mTime || !(mTime.endSec > mTime.startSec)) continue
    const j = mTime.measureIndex
    const geom = measureGeom(j)
    if (!geom) continue
    const { mSteps, startX, endX, top, height, systemIndex } = geom
    const bpm = Number(mTime.bpm) > 0 ? Number(mTime.bpm) : 0
    const beatsCount = Math.max(1, Math.round(Number(mTime.beats) || 1))
    const beatSec = (mTime.endSec - mTime.startSec) / beatsCount
    const anchors = [[mTime.startSec, startX]]
    for (const s of mSteps) {
      const sx = s.anchorX
      const sec = mTime.startSec + (bpm ? (s.offsetQ * 60) / bpm : 0)
      if (sec > anchors[anchors.length - 1][0] + 1e-4) {
        anchors.push([sec, sx])
      } else {
        anchors[anchors.length - 1][1] = sx
      }
    }
    anchors.push([mTime.endSec, Math.max(anchors[anchors.length - 1][1], endX)])

    const interpX = (sec) => {
      if (sec <= anchors[0][0]) return anchors[0][1]
      for (let k = 0; k < anchors.length - 1; k++) {
        const [t0, x0] = anchors[k]
        const [t1, x1] = anchors[k + 1]
        if (sec <= t1 + 1e-6) {
          if (t1 <= t0 + 1e-6) return x0
          const r = Math.max(0, Math.min(1, (sec - t0) / (t1 - t0)))
          return x0 + (x1 - x0) * r
        }
      }
      return anchors[anchors.length - 1][1]
    }

    for (let b = 0; b < beatsCount; b++) {
      const bStart = mTime.startSec + b * beatSec
      const bEnd = b === beatsCount - 1 ? mTime.endSec : mTime.startSec + (b + 1) * beatSec
      const x0 = interpX(bStart)
      const x1 = interpX(bEnd)
      segments.push({
        measureIndex: j,
        startSec: bStart,
        endSec: bEnd,
        x0,
        x1: Math.max(x0, x1),
        top,
        height,
        systemIndex,
      })
    }
  }
  return segments
}

function applyCursorStyle(osmd, isDanger = false) {
  const cursor = osmd?.cursor
  if (!cursor) return
  const color = isDanger ? dangerColor() : accentColor()
  const prev = cursor.CursorOptions
  if (
    prev &&
    prev.type === 0 &&
    prev.color === color &&
    prev.alpha === 0.35 &&
    prev.follow === false
  ) {
    return
  }
  cursor.CursorOptions = {
    type: 0,
    color,
    alpha: 0.35,
    follow: false,
  }
  if (osmd.FollowCursor) osmd.FollowCursor = false
  const el = cursor.cursorElement
  if (el) el.style.pointerEvents = 'none'
}

function ensureStaffOverlays(container) {
  if (!container) return
  if (getComputedStyle(container).position === 'static') {
    container.style.position = 'relative'
  }
  let errLayer = container.querySelector('.staff-error-layer')
  if (!errLayer) {
    errLayer = document.createElement('div')
    errLayer.className = 'staff-error-layer'
    // iOS 12 不支持 inset；只贴四边时高度不成立，再写宽高
    Object.assign(errLayer.style, {
      position: 'absolute',
      top: '0',
      right: '0',
      bottom: '0',
      left: '0',
      width: '100%',
      height: '100%',
      pointerEvents: 'none',
      zIndex: '1',
    })
    container.appendChild(errLayer)
  }
  let beatLine = container.querySelector('.staff-beat-line')
  if (!beatLine) {
    beatLine = document.createElement('div')
    beatLine.className = 'staff-beat-line'
    Object.assign(beatLine.style, {
      position: 'absolute',
      width: '2px',
      marginLeft: '-1px',
      borderRadius: '1px',
      background: 'var(--color-accent)',
      pointerEvents: 'none',
      zIndex: '2',
      display: 'none',
    })
    container.appendChild(beatLine)
  }
}

function prepareStaffCursor(osmd, xmlString) {
  cursorSteps = []
  cursorStepMeta = []
  staffBeatSegments = []
  if (!osmd?.cursor) return
  applyCursorStyle(osmd, false)
  let schedule = null
  try {
    schedule = buildMusicXmlSchedule(xmlString)
  } catch {
    schedule = null
  }
  const passes = schedule?.measures || []
  const rawMeta = collectCursorSteps(osmd)
  cursorStepMeta = expandCursorSteps(rawMeta, passes, schedule?.slots)
  cursorSteps = cursorStepMeta.map((m) => m.seconds)
  staffBeatSegments = buildStaffBeatSegments(osmd, rawMeta, passes)
  ensureStaffOverlays(previewContainer)
}

function appendStaffPlayhead(layer, meta, active, failed) {
  if (!meta || !Number.isFinite(meta.left) || !Number.isFinite(meta.top)) return
  const box = document.createElement('div')
  box.className = active ? 'staff-playhead' : 'staff-error-playhead'
  if (active) box.setAttribute('data-active', 'true')
  Object.assign(box.style, {
    position: 'absolute',
    left: `${meta.left.toFixed(2)}px`,
    top: `${meta.top.toFixed(2)}px`,
    width: `${Math.max(4, meta.width).toFixed(2)}px`,
    height: `${Math.max(8, meta.height).toFixed(2)}px`,
    background: failed ? 'var(--color-danger)' : 'var(--color-accent)',
    opacity: '0.35',
    borderRadius: '2px',
    pointerEvents: 'none',
  })
  layer.appendChild(box)
}

function syncStaffErrorMarkers(visible, failedKeys, currentTargetIndex) {
  const container = previewContainer
  if (!container) return
  ensureStaffOverlays(container)
  const layer = container.querySelector('.staff-error-layer')
  if (!layer) return
  clearElement(layer)
  if (!visible) return
  const failed = failedKeys instanceof Set ? failedKeys : null
  if (failed) {
    for (let i = 0; i < cursorStepMeta.length; i++) {
      if (i === currentTargetIndex) continue
      const meta = cursorStepMeta[i]
      if (!meta || !failed.has(meta.key)) continue
      appendStaffPlayhead(layer, meta, false, true)
    }
  }
  if (currentTargetIndex >= 0) {
    const current = cursorStepMeta[currentTargetIndex]
    const currentFailed = !!(failed && current && failed.has(current.key))
    appendStaffPlayhead(layer, current, true, currentFailed)
  }
}

/**
 * 按秒数点亮当前步。高亮是色块，OSMD 光标图片保持隐藏。
 * @param {number} seconds
 * @param {boolean} visible
 * @param {Set<string> | null | undefined} [failedKeys]
 */
export function syncStaffCursor(seconds, visible, failedKeys) {
  const cursor = previewOsmd?.cursor
  if (cursor && !cursor.Hidden) cursor.hide()
  const failed = failedKeys instanceof Set ? failedKeys : null
  if (!visible || !cursorSteps.length) {
    syncStaffErrorMarkers(false, null, -1)
    return
  }
  let target = -1
  const now = Number(seconds) || 0
  for (let i = 0; i < cursorSteps.length; i++) {
    if (cursorSteps[i] <= now + 1e-3) target = i
    else break
  }
  if (target < 0) {
    syncStaffErrorMarkers(false, null, -1)
    return
  }
  syncStaffErrorMarkers(visible, failed, target)
}

/**
 * 同步五线谱竖直指示线：在每一拍起止时间内匀速滑过该拍宽度，换行时跳到下一系统起点。
 * @param {number} seconds
 * @param {boolean} visible
 */
export function syncStaffBeatLine(seconds, visible) {
  const container = previewContainer
  if (!container) return
  const line = container.querySelector('.staff-beat-line')
  if (!line) return
  if (!visible || !staffBeatSegments.length) {
    if (line.style.display !== 'none') line.style.display = 'none'
    line.removeAttribute('data-active')
    return
  }
  const now = Math.max(0, Number(seconds) || 0)
  let seg = staffBeatSegments[staffBeatSegments.length - 1]
  for (let i = 0; i < staffBeatSegments.length; i++) {
    const item = staffBeatSegments[i]
    if (now < item.endSec - 1e-6 || i === staffBeatSegments.length - 1) {
      seg = item
      break
    }
  }
  const dur = Math.max(1e-6, seg.endSec - seg.startSec)
  const ratio = Math.max(0, Math.min(1, (now - seg.startSec) / dur))
  const x = seg.x0 + (seg.x1 - seg.x0) * ratio
  line.style.left = `${x.toFixed(2)}px`
  line.style.top = `${seg.top.toFixed(2)}px`
  line.style.height = `${Math.max(12, seg.height).toFixed(2)}px`
  if (line.style.display !== 'block') line.style.display = 'block'
  line.setAttribute('data-active', 'true')
}

/**
 * 屏幕预览：复用同一 OSMD 实例。
 * @param {HTMLElement} container
 * @param {string} xmlString
 * @param {object} options
 */
export async function renderStaffPreview(container, xmlString, options = {}) {
  const api = await loadOsmdApi()
  const previewOptions = {
    ...options,
    disableCursor: false,
    followCursor: false,
    backend: options.backend === 'svg' ? 'svg' : 'canvas',
  }
  if (previewOsmd && (previewContainer !== container || previewBackend !== previewOptions.backend)) {
    destroyOsmd(previewOsmd)
    previewOsmd = null
    previewXml = ''
    cursorSteps = []
    cursorStepMeta = []
    staffBeatSegments = []
  }
  previewBackend = previewOptions.backend
  if (!previewOsmd) {
    clearElement(container)
    previewOsmd = createOsmd(api, container, previewOptions)
    previewContainer = container
    previewXml = ''
  }
  if (previewXml !== xmlString || !previewOsmd.Sheet) {
    await previewOsmd.load(xmlString)
    previewXml = xmlString
  }
  applyOsmdOptions(previewOsmd, previewOptions)
  applyStaffInstrumentCredit(previewOsmd, xmlString)
  applyTranspose(previewOsmd, previewOptions.transposeSemitones)
  shrinkStaffTitle(previewOsmd, container)
  const wantedScale = previewOptions.backend === 'canvas' ? options.pixelScale || 1 : 1
  const { w: cssW, h: cssH } = staffCssSize(container)
  const pixelScale = previewOptions.backend === 'canvas'
    ? clampPixelScale(cssW, cssH, wantedScale)
    : 1
  withStaffPixelScale(pixelScale, () => {
    renderOsmdCentered(previewOsmd, container, xmlString)
  })
  if (previewOptions.backend === 'canvas') tileTallCanvases(container)
  prepareStaffCursor(previewOsmd, xmlString)
  const size = measureOsmdSize(container)
  return {
    xmlString,
    title: readSheetTitle(previewOsmd),
    size,
    bodyWidth: measureStaffBodyWidth(previewOsmd) || size.width,
  }
}

export function destroyStaffPreview() {
  if (previewOsmd) destroyOsmd(previewOsmd)
  previewOsmd = null
  previewContainer = null
  previewXml = ''
  previewBackend = 'canvas'
  cursorSteps = []
  cursorStepMeta = []
  staffBeatSegments = []
}

function destroyOsmd(osmd) {
  try {
    if (typeof osmd.clear === 'function') osmd.clear()
  } catch {
    /* ignore */
  }
}

/**
 * 离屏分页渲染（导出 PDF）。用完后移除 host。
 * @param {string} xmlString
 * @param {object} options
 * @param {(svgs: SVGSVGElement[]) => Promise<T>} callback
 * @returns {Promise<T>}
 * @template T
 */
export async function withStaffExport(xmlString, options, callback) {
  const host = document.createElement('div')
  host.setAttribute('aria-hidden', 'true')
  const widthPx = Math.max(1, Number(options.width) || 800)
  Object.assign(host.style, {
    position: 'fixed',
    left: '-10000px',
    top: '0',
    width: `${widthPx}px`,
    height: 'auto',
    overflow: 'visible',
    pointerEvents: 'none',
    opacity: '0',
  })
  document.body.appendChild(host)
  const api = await loadOsmdApi()
  const osmd = createOsmd(api, host, options)
  try {
    await osmd.load(xmlString)
    applyStaffInstrumentCredit(osmd, xmlString)
    applyTranspose(osmd, options.transposeSemitones)
    renderOsmdCentered(osmd, host, xmlString)
    const svgs = [...host.querySelectorAll('svg')]
    if (!svgs.length) {
      throw new Error('五线谱渲染失败，无法导出 PDF')
    }
    return await callback(svgs)
  } finally {
    destroyOsmd(osmd)
    host.remove()
  }
}
