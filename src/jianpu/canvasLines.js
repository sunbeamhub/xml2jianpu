/** 旧系统单张画布边长上限。超过就切行，避免整页画布分配失败。 */
const CANVAS_MAX_EDGE = 4096
/** iOS 16：宽 × 高超过 4096² 时画布会变成空白，而且同一张画布再改小也补不回来。 */
const CANVAS_MAX_AREA = 4096 * 4096 - 1

/**
 * 像素 / CSS 像素的最大倍数，同时受边长和面积限制。
 * @param {number} cssW
 * @param {number} cssH
 */
export function maxBackingStoreRatio(cssW, cssH) {
  const w = Math.max(1, cssW)
  const h = Math.max(1, cssH)
  const byEdge = CANVAS_MAX_EDGE / Math.max(w, h)
  const byArea = Math.sqrt(CANVAS_MAX_AREA / (w * h))
  return Math.max(0.05, Math.min(byEdge, byArea))
}

/**
 * @param {number} [zoom] 舞台 CSS scale。1 表示不额外放大。
 * @param {number} [cssW]
 * @param {number} [cssH]
 */
export function scorePixelRatio(zoom = 1, cssW = 0, cssH = 0) {
  const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1
  const requested = Math.max(0.5, dpr) * Math.max(0.25, Number(zoom) || 1)
  if (!(cssW > 0) || !(cssH > 0)) return requested
  return Math.min(requested, maxBackingStoreRatio(cssW, cssH))
}

/** OSMD 把 devicePixelRatio 再乘舞台缩放。返回不会撑破画布上限的倍数。 */
export function clampPixelScale(cssW, cssH, scale) {
  const native = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1
  const requested = Math.max(0.25, Number(scale) || 1)
  if (!(cssW > 0) || !(cssH > 0)) return Math.min(requested, 1)
  const maxScale = maxBackingStoreRatio(cssW, cssH) / native
  return Math.min(requested, maxScale)
}

function svgPoint(svg, el, x, y) {
  const pt = svg.createSVGPoint();
  pt.x = x;
  pt.y = y;
  const ctm = el.getScreenCTM?.();
  const root = svg.getScreenCTM?.();
  if (!ctm || !root) return { x, y };
  try {
    return pt.matrixTransform(ctm).matrixTransform(root.inverse());
  } catch {
    return { x, y };
  }
}

function matrixToSvg(svg, el) {
  const ctm = el.getScreenCTM?.();
  const root = svg.getScreenCTM?.();
  if (!ctm || !root) return null;
  try {
    return root.inverse().multiply(ctm);
  } catch {
    return null;
  }
}

function numAttr(el, name, fallback = 0) {
  const n = parseFloat(el.getAttribute(name) || "");
  return Number.isFinite(n) ? n : fallback;
}

function paintValue(el, name) {
  const attr = el.getAttribute(name);
  if (attr) return attr;
  const cssName =
    name === "stroke-width"
      ? "strokeWidth"
      : name === "font-size"
        ? "fontSize"
        : name === "font-weight"
          ? "fontWeight"
          : name === "font-family"
            ? "fontFamily"
            : name === "font-style"
              ? "fontStyle"
              : name;
  try {
    return getComputedStyle(el)[cssName] || "";
  } catch {
    return "";
  }
}

function elementHidden(el) {
  if (el.getAttribute("visibility") === "hidden") return true;
  const display = el.getAttribute("display");
  return display === "none";
}

function textContentOf(el) {
  let value = "";
  for (const node of el.childNodes) {
    if (node.nodeType === 3) value += node.textContent || "";
  }
  return value;
}

function localBox(el, m) {
  let box;
  try {
    box = el.getBBox();
  } catch {
    return null;
  }
  if (!(box.width > 0 || box.height > 0)) return null;
  const corners = [
    [box.x, box.y],
    [box.x + box.width, box.y],
    [box.x, box.y + box.height],
    [box.x + box.width, box.y + box.height],
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of corners) {
    const nx = m.a * x + m.c * y + m.e;
    const ny = m.b * x + m.d * y + m.f;
    minX = Math.min(minX, nx);
    minY = Math.min(minY, ny);
    maxX = Math.max(maxX, nx);
    maxY = Math.max(maxY, ny);
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function intersects(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/**
 * 把已经排好的 SVG 收成按行的绘制记录。屏幕只画这些记录，SVG 留作导出和重画的底稿。
 * @param {SVGSVGElement} svg
 */
export function captureScoreDrawList(svg) {
  /** @type {Array<{ el: Element, m: DOMMatrix, box: {x:number,y:number,w:number,h:number}, tag: string }>} */
  const items = [];
  const nodes = svg.querySelectorAll("text, line, circle, ellipse, path, rect, polyline");
  nodes.forEach((el) => {
    if (elementHidden(el) || el.closest("defs")) return;
    const m = matrixToSvg(svg, el);
    if (!m) return;
    const box = localBox(el, m);
    if (!box) return;
    items.push({ el, m, box, tag: el.localName });
  });
  return items;
}

/**
 * @param {SVGSVGElement} svg
 * @param {{ lineCount?: number, columns?: number, eachHeight?: number, bodyScale?: number }} [layout]
 */
export function collectScoreBands(svg, layout) {
  const width = Math.max(1, Number(svg.getAttribute("width")) || svg.clientWidth || 1);
  const height = Math.max(1, Number(svg.getAttribute("height")) || svg.clientHeight || 1);
  const cols = [...svg.querySelectorAll("g.score-col")];
  const lineCount = Math.max(1, Number(layout?.lineCount) || cols.length || 1);
  const columns = Math.max(1, Number(layout?.columns) || 1);
  const perCol = Math.max(1, Math.ceil(lineCount / columns));
  const localStep =
    (Number(layout?.eachHeight) || 100) / (Number(layout?.bodyScale) > 0 ? Number(layout.bodyScale) : 1);
  /** @type {Array<{ y: number, h: number }>} */
  const spans = [];
  let minBody = Infinity;
  cols.forEach((col, c) => {
    const localCount = Math.min(perCol, Math.max(0, lineCount - c * perCol));
    for (let local = 0; local < localCount; local++) {
      const top = svgPoint(svg, col, 0, local * localStep);
      const bottom = svgPoint(svg, col, 0, (local + 1) * localStep);
      const y = Math.min(top.y, bottom.y);
      const h = Math.max(1, Math.abs(bottom.y - top.y));
      minBody = Math.min(minBody, y);
      spans.push({ y, h });
    }
  });
  if (!spans.length) {
    return [{ id: "score", x: 0, y: 0, w: width, h: height }];
  }
  if (minBody > 2) spans.push({ y: 0, h: minBody });
  spans.sort((a, b) => a.y - b.y);
  /** @type {Array<{ y: number, h: number }>} */
  const merged = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.y < last.y + last.h - 0.5) {
      const end = Math.max(last.y + last.h, span.y + span.h);
      last.h = end - last.y;
    } else {
      merged.push({ y: span.y, h: span.h });
    }
  }
  return merged.map((span, index) => ({
    id: `band-${index}`,
    x: 0,
    y: Math.max(0, span.y),
    w: width,
    h: Math.min(height - Math.max(0, span.y), span.h),
  }));
}

function drawItem(ctx, item) {
  const { el, m, tag } = item;
  const fill = paintValue(el, "fill");
  const stroke = paintValue(el, "stroke");
  const sw = parseFloat(paintValue(el, "stroke-width")) || 1;
  ctx.save();
  if (tag === "text") {
    const text = textContentOf(el);
    if (text) {
      const size = parseFloat(paintValue(el, "font-size")) || 16;
      const weight = paintValue(el, "font-weight") || "normal";
      const style = paintValue(el, "font-style") || "normal";
      const family = paintValue(el, "font-family") || "sans-serif";
      ctx.font = `${style} ${weight} ${size}px ${family}`;
      const measured = ctx.measureText(text).width;
      ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
      ctx.fillStyle = !fill || fill === "none" ? "#1c1c1e" : fill;
      ctx.textBaseline = "alphabetic";
      let x = numAttr(el, "x");
      const y = numAttr(el, "y");
      const anchor = (el.getAttribute("text-anchor") || "start").toLowerCase();
      if (anchor === "middle") x -= measured / 2;
      else if (anchor === "end") x -= measured;
      ctx.fillText(text, x, y);
    }
  } else {
  ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
  if (tag === "line") {
    ctx.beginPath();
    ctx.moveTo(numAttr(el, "x1"), numAttr(el, "y1"));
    ctx.lineTo(numAttr(el, "x2"), numAttr(el, "y2"));
    ctx.strokeStyle = !stroke || stroke === "none" ? fill || "#1c1c1e" : stroke;
    ctx.lineWidth = sw;
    ctx.lineCap = el.getAttribute("stroke-linecap") || "butt";
    ctx.stroke();
  } else if (tag === "circle") {
    const r = numAttr(el, "r");
    if (r > 0) {
      ctx.beginPath();
      ctx.arc(numAttr(el, "cx"), numAttr(el, "cy"), r, 0, Math.PI * 2);
      if (fill && fill !== "none") {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (stroke && stroke !== "none") {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = sw;
        ctx.stroke();
      }
    }
  } else if (tag === "ellipse") {
    const rx = numAttr(el, "rx");
    const ry = numAttr(el, "ry");
    if (rx > 0 && ry > 0) {
      ctx.save();
      ctx.translate(numAttr(el, "cx"), numAttr(el, "cy"));
      ctx.scale(rx, ry);
      ctx.beginPath();
      ctx.arc(0, 0, 1, 0, Math.PI * 2);
      if (fill && fill !== "none") {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      ctx.restore();
    }
  } else if (tag === "path") {
    const d = el.getAttribute("d");
    if (d) {
      const path = new Path2D(d);
      if (fill && fill !== "none") {
        ctx.fillStyle = fill;
        ctx.fill(path);
      }
      if (stroke && stroke !== "none") {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = sw;
        ctx.lineCap = el.getAttribute("stroke-linecap") || "butt";
        ctx.lineJoin = el.getAttribute("stroke-linejoin") || "miter";
        ctx.stroke(path);
      }
    }
  } else if (tag === "rect") {
    const w = numAttr(el, "width");
    const h = numAttr(el, "height");
    if (w > 0 && h > 0 && fill && fill !== "none") {
      ctx.fillStyle = fill;
      ctx.fillRect(numAttr(el, "x"), numAttr(el, "y"), w, h);
    }
  }
  }
  ctx.restore();
}

function paintBand(canvas, items, band, ratio) {
  const pixelRatio = Math.min(ratio, maxBackingStoreRatio(band.w, band.h));
  const pxW = Math.max(1, Math.ceil(band.w * pixelRatio));
  const pxH = Math.max(1, Math.ceil(band.h * pixelRatio));
  const blown =
    canvas.width * canvas.height > CANVAS_MAX_AREA ||
    canvas.width > CANVAS_MAX_EDGE ||
    canvas.height > CANVAS_MAX_EDGE;
  if (blown && canvas.parentNode) {
    const fresh = canvas.cloneNode(false);
    canvas.replaceWith(fresh);
    canvas = fresh;
  }
  canvas.width = pxW;
  canvas.height = pxH;
  canvas.style.width = `${band.w}px`;
  canvas.style.height = `${band.h}px`;
  canvas.style.position = "absolute";
  canvas.style.left = `${band.x}px`;
  canvas.style.top = `${band.y}px`;
  canvas.dataset.bandId = band.id;
  canvas.dataset.pixelRatio = String(pixelRatio);
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;
  ctx.setTransform(pixelRatio, 0, 0, pixelRatio, -band.x * pixelRatio, -band.y * pixelRatio);
  ctx.beginPath();
  ctx.rect(band.x, band.y, band.w, band.h);
  ctx.clip();
  for (const item of items) {
    if (!intersects(item.box, band)) continue;
    drawItem(ctx, item);
  }
  return canvas;
}

/**
 * @param {HTMLElement} host
 * @param {SVGSVGElement} svg
 * @param {{ lineCount?: number, columns?: number, eachHeight?: number, bodyScale?: number }} [layout]
 * @param {number} [zoom]
 */
export function presentJianpuCanvases(host, svg, layout, zoom = 1) {
  if (!host || !svg) return null;
  const items = captureScoreDrawList(svg);
  const bands = collectScoreBands(svg, layout);
  const ratio = scorePixelRatio(zoom);
  host.replaceChildren();
  host.style.position = "relative";
  host.style.width = `${svg.getAttribute("width") || 1}px`;
  host.style.height = `${svg.getAttribute("height") || 1}px`;
  const layer = document.createElement("div");
  layer.className = "jianpu-playhead-layer";
  layer.style.position = "absolute";
  layer.style.left = "0";
  layer.style.top = "0";
  layer.style.right = "0";
  layer.style.bottom = "0";
  layer.style.pointerEvents = "none";
  for (const band of bands) {
    const canvas = document.createElement("canvas");
    canvas.className = "jianpu-line-canvas";
    paintBand(canvas, items, band, ratio);
    host.appendChild(canvas);
  }
  host.appendChild(layer);
  const state = { svg, items, bands, layout, zoom, layer };
  host.__canvasScore = state;
  svg.__canvasHost = host;
  return state;
}

/**
 * 底稿 SVG 的文字或位移变了之后，按当前倍数重画。
 * onlyVisible 为 true 时只重画视口里的行。
 * @param {HTMLElement | null | undefined} host
 * @param {{ zoom?: number, onlyVisible?: boolean, isVisible?: (band: {x:number,y:number,w:number,h:number}) => boolean }} [opts]
 */
export function redrawJianpuCanvases(host, opts = {}) {
  const state = host?.__canvasScore;
  if (!state?.svg) return;
  const zoom = opts.zoom != null ? opts.zoom : state.zoom;
  state.zoom = zoom;
  state.items = captureScoreDrawList(state.svg);
  if (!opts.keepBands) state.bands = collectScoreBands(state.svg, state.layout);
  const ratio = scorePixelRatio(zoom);
  const canvases = [...host.querySelectorAll("canvas.jianpu-line-canvas")];
  state.bands.forEach((band, index) => {
    if (opts.onlyVisible && opts.isVisible && !opts.isVisible(band)) return;
    let canvas = canvases[index];
    if (!canvas) {
      canvas = document.createElement("canvas");
      canvas.className = "jianpu-line-canvas";
      host.insertBefore(canvas, state.layer || null);
    }
    paintBand(canvas, state.items, band, ratio);
  });
  while (canvases.length > state.bands.length) {
    canvases.pop()?.remove();
  }
}

/**
 * 把过高的五线谱画布切成竖条，避免超过单张画布上限。
 * @param {HTMLElement | null | undefined} container
 */
export function tileTallCanvases(container, maxCss = 2048) {
  if (!container) return;
  const sources = [...container.querySelectorAll("canvas")].filter(
    (canvas) => !canvas.closest(".staff-canvas-stack") && !canvas.classList.contains("jianpu-line-canvas")
  );
  for (const src of sources) {
    const cssW = parseFloat(src.style.width) || src.width || 1;
    const cssH = parseFloat(src.style.height) || src.height || 1;
    const ratio = src.height / cssH || 1;
    if (cssH <= maxCss && src.height <= CANVAS_MAX_EDGE) continue;
    const sliceCss = Math.max(1, Math.floor(Math.min(maxCss, CANVAS_MAX_EDGE / ratio)));
    const wrap = document.createElement("div");
    wrap.className = "staff-canvas-stack";
    wrap.style.position = "relative";
    wrap.style.width = `${cssW}px`;
    wrap.style.height = `${cssH}px`;
    let top = 0;
    while (top < cssH - 0.5) {
      const h = Math.min(sliceCss, cssH - top);
      const piece = document.createElement("canvas");
      piece.width = Math.max(1, Math.ceil(cssW * ratio));
      piece.height = Math.max(1, Math.ceil(h * ratio));
      piece.style.width = `${cssW}px`;
      piece.style.height = `${h}px`;
      piece.style.position = "absolute";
      piece.style.left = "0";
      piece.style.top = `${top}px`;
      const ctx = piece.getContext("2d");
      if (ctx) {
        ctx.drawImage(
          src,
          0,
          Math.round(top * ratio),
          src.width,
          Math.max(1, Math.round(h * ratio)),
          0,
          0,
          piece.width,
          piece.height
        );
      }
      wrap.appendChild(piece);
      top += h;
    }
    src.replaceWith(wrap);
  }
}
