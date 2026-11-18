import { select } from "d3-selection";
import { moveJianpuBeatSegments } from "../utils/scoreHighlight.js";
import { loadParsed } from "./parse.js";
import { clearPitchPaintForSvg, packRenderResult, setPitchPaint, tryUpdatePitch } from "./pitch.js";
import { jianpu, showParseError } from "./render.js";

const d3 = { select };

export { applyFirstColumnHeaderH } from "./render.js";

function scoreStillCurrent(options) {
  return typeof options.isCurrent !== "function" || options.isCurrent();
}

function clearScoreSvg(svgElement) {
  d3.select(svgElement).selectAll("*").remove();
  clearPitchPaintForSvg(svgElement);
}

function createDetachedSvg() {
  return document.createElementNS("http://www.w3.org/2000/svg", "svg");
}

function discardDraft(draft, visible) {
  if (!draft || draft === visible) return;
  const host = draft.parentElement;
  draft.remove();
  if (host && host.dataset.scoreDraft === "true") host.remove();
}

function commitDraft(visible, draft) {
  const width = draft.getAttribute("width");
  const height = draft.getAttribute("height");
  const fontFamily = draft.getAttribute("font-family");
  const fontSize = draft.getAttribute("font-size");
  clearScoreSvg(visible);
  if (width != null) visible.setAttribute("width", width);
  if (height != null) visible.setAttribute("height", height);
  if (fontFamily != null) visible.setAttribute("font-family", fontFamily);
  if (fontSize != null) visible.setAttribute("font-size", fontSize);
  while (draft.firstChild) visible.appendChild(draft.firstChild);
  moveJianpuBeatSegments(draft, visible);
  discardDraft(draft, visible);
}

/**
 * 可被 Vue 组件调用的初始化函数。
 * @param {SVGSVGElement} svgElement - 宿主 <svg> 节点
 * @param {string} [url] - musicxml 资源 URL 或 XML 字符串
 * @param {{ width?: number, hideMeta?: boolean, columns?: number, autoColumns?: boolean, viewportWidth?: number, viewportHeight?: number, maxColumnWidth?: number, contentPadX?: number, lineBreak?: 'auto' | 'musicxml' | number, firstColumnHeaderH?: number, fontSize?: number, forceLight?: boolean, readableLineUnits?: boolean, fixedDo?: boolean, transposeSemitones?: number, preferPitchUpdate?: boolean, yield?: boolean, isCurrent?: () => boolean, onCommit?: (result: object) => void }} [options]
 * @returns {Promise<{ xmlString: string, title: string, meta?: object, layout?: object, pitchUpdated?: boolean } | null>}
 */
export default async function initApp(svgElement, url, options = {}) {
  if (options.preferPitchUpdate) {
    const fast = tryUpdatePitch(svgElement, options);
    if (fast) return fast;
  }

  let draft = null;
  const useDraft = !!options.yield;
  try {
    const { xmlString, parsed } = await loadParsed(url);
    if (!scoreStillCurrent(options)) return null;
    draft = useDraft ? createDetachedSvg() : svgElement;
    const rendered = await jianpu(parsed, draft, options);
    if (!scoreStillCurrent(options)) {
      discardDraft(draft, svgElement);
      return null;
    }
    if (useDraft) commitDraft(svgElement, draft);
    draft = null;
    if (rendered?.pitchPaint) {
      setPitchPaint({ ...rendered.pitchPaint, svg: svgElement });
    }
    const pack = packRenderResult(xmlString, rendered);
    if (scoreStillCurrent(options) && typeof options.onCommit === "function") {
      options.onCommit(pack);
    }
    return pack;
  } catch (err) {
    if (draft && draft !== svgElement) discardDraft(draft, svgElement);
    if (err?.name === "StaleScoreRender" || !scoreStillCurrent(options)) return null;
    console.error("[initApp] 加载或解析 MusicXML 失败：", err);
    clearScoreSvg(svgElement);
    showParseError(svgElement, err);
    return null;
  }
}
