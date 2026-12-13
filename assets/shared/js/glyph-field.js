/* shared/js/glyph-field.js — DIRECTION 04 ASCII glyph field (base texture).
   SINGLE SOURCE OF TRUTH. Canonical source: projects-hub/index.html, 2026-11-27.
   Configure per property with data attributes on the <script> tag:
     data-quiet-sel="..."   (REQUIRED: pane selectors for local muting, e.g. hub's
                              ".toolbar, .card, .featured, .stats, ...")
     data-pale-dark="233,231,218"  (optional, default 233,231,218; essays uses 226,224,210)
     data-pale-light="23,23,19"   (optional, default 23,23,19)
   Do not edit copies in individual properties — edit here, run shared/sync-shared.py, redeploy. */
/* =====================================================================
   DIRECTION 04 — the ASCII glyph field: base texture of the whole frame
   (lifted from the exported mockup). Each cell's glyph is chosen by a
   pseudo-luminance value, the way an ASCII filter maps the image
   beneath: low luminance gets thin, sparse marks, mid gets digits and
   brackets, high gets dense block glyphs. Faded via low per-glyph
   alpha. Density-graded (denser at edges/hero, calmer in reading
   zones), locally muted behind content panes (quiet zones, re-tracked
   on scroll), twinkling constantly (~140ms, a few dozen cells).
   Hub adaptations: quiet-zone selectors are the hub's panes
   (.toolbar, .card, .featured, .stats, .mirror, .rows, ...); the
   pale base glyph runs dark when the light paper theme is on, so the
   texture still reads on paper; no density slider on the hub, so the
   field runs at the mockup default of 16%.
   ===================================================================== */
(function(){
  var canvas = document.getElementById("glyphField");
  if(!canvas || !canvas.getContext) return;
  var ctx = canvas.getContext("2d");
  var sliderV = 16;
  var cells = [], gridCols = 0, gridRows = 0, cellW = 11, cellH = 15;
  var reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  var LIGHT = ["·", ":", "·", "1", "|", "/", ":", "·"];
  var MID   = ["0", "1", "?", "{", "}", "-", "+", "=", "i", "l", "0", "1"];
  var DENSE = ["#", "%", "Æ", "&", "Ø", "ß", "£", "@", "0", "X", "M", "&"];
  var TRIO = {
    green:   "0,255,102",
    magenta: "255,0,200",
    cyan:    "0,229,208"
  };
  var TRIO_KEYS = ["green", "magenta", "cyan"];

  function hash(x, y, s){
    var n = Math.sin(x * 127.1 + y * 311.7 + s * 74.7) * 43758.5453;
    return n - Math.floor(n);
  }
  function pickFrom(arr, h){ return arr[Math.floor(h * arr.length) % arr.length]; }

  /* ——— quiet zones: local muting behind text ———
     The live viewport rects of every content pane and reading-column
     text block. Cells whose center falls inside one are drawn much
     sparser and fainter, so text in focus sits on a calmed ground
     while the margins, edges and hero keep the full field. Rects are
     recomputed on draw and re-tracked on scroll (refreshQuiet). */
  var QUIET_SEL = (document.currentScript && document.currentScript.getAttribute("data-quiet-sel")) || window.DIRECTION04_QUIET_SEL || ".toolbar, .card, .featured, .stats, .mirror, .rows, .promptline, .lede, .hero-cta, .ascii-div, footer";
  var MUTE_PROB = 0.22;   /* fill probability multiplier inside a quiet zone */
  var MUTE_ALPHA = 0.30;  /* glyph alpha multiplier inside a quiet zone */
  var quietRects = [];
  function computeQuiet(){
    quietRects = [];
    var els = document.querySelectorAll(QUIET_SEL);
    var pad = 12, H = window.innerHeight;
    for(var i = 0; i < els.length; i++){
      var r = els[i].getBoundingClientRect();
      if(r.width < 4 || r.height < 4) continue;
      if(r.bottom < -60 || r.top > H + 60) continue;
      quietRects.push({ x0:r.left - pad, y0:r.top - pad, x1:r.right + pad, y1:r.bottom + pad });
    }
  }
  function isQuiet(cx, cy){
    for(var i = 0; i < quietRects.length; i++){
      var q = quietRects[i];
      if(cx >= q.x0 && cx <= q.x1 && cy >= q.y0 && cy <= q.y1) return true;
    }
    return false;
  }
  function styleFor(cell){
    var a = cell.baseAlpha * (cell.muted ? MUTE_ALPHA : 1);
    return "rgba(" + cell.rgb + "," + a.toFixed(2) + ")";
  }

  function draw(){
    var W = window.innerWidth, H = window.innerHeight;
    if(!W || !H) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    var density = sliderV / 40;                    /* 0..1 */
    var fillBase = 0.07 + density * 0.60;           /* sparse → dense collage */
    document.documentElement.style.setProperty("--glyph-opacity", (0.05 + density * 0.30).toFixed(2));

    var mode = document.body.getAttribute("data-mode") || "trio";
    /* on light themes the pale glyphs run dark, so the texture
       still reads instead of washing out. dec 13 2026: light is no
       longer only data-theme="light" (legacy toggle) — the unified
       selector emits paper/classic/gameboy + light palettes, so key
       off the computed --bg luminance, legacy value as fallback. */
    var bgHex = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
    var bgM = /^#([0-9a-f]{6})$/i.exec(bgHex);
    var isLight = bgM ? (parseInt(bgM[1].slice(0,2),16)*0.299 + parseInt(bgM[1].slice(2,4),16)*0.587 + parseInt(bgM[1].slice(4,6),16)*0.114) > 140
                      : document.documentElement.getAttribute("data-theme") === "light";
    var pale = isLight ? ((document.currentScript && document.currentScript.getAttribute("data-pale-light")) || "23,23,19") : ((document.currentScript && document.currentScript.getAttribute("data-pale-dark")) || "233,231,218");
    var cw = cellW, ch = cellH;
    var cols = Math.ceil(W / cw), rows = Math.ceil(H / ch);
    gridCols = cols; gridRows = rows;
    cells = [];
    ctx.font = "10px 'IBM Plex Mono', ui-monospace, monospace";
    ctx.textBaseline = "top";
    computeQuiet();

    for(var gy = 0; gy < rows; gy++){
      for(var gx = 0; gx < cols; gx++){
        var hFill = hash(gx, gy, 1);
        var dx = Math.min(gx, cols - 1 - gx) / cols;
        var dy = Math.min(gy, rows - 1 - gy) / rows;
        var edgeDist = Math.min(dx, dy);
        var edge = 1 - Math.min(1, edgeDist / 0.16);       /* 1 at frame edge → 0 inward */
        var top = 1 - Math.min(1, gy / (rows * 0.35));     /* hero zone runs denser */
        var prob = fillBase * (0.48 + 0.85 * edge + 0.28 * top);

        var lum = 0.30 * hash(gx, gy, 2) + 0.38 * edge + 0.18 * top + 0.14 * hash(gx, gy, 3);
        var band, glyph;
        if(lum < 0.34){ band = LIGHT; glyph = pickFrom(LIGHT, hash(gx, gy, 4)); }
        else if(lum < 0.62){ band = MID; glyph = pickFrom(MID, hash(gx, gy, 4)); }
        else { band = DENSE; glyph = pickFrom(DENSE, hash(gx, gy, 4)); }

        var alpha = 0.18 + 0.40 * lum;
        var hTint = hash(gx, gy, 5);
        var rgb;
        if(hTint < 0.16){
          var key = mode === "trio" ? pickFrom(TRIO_KEYS, hash(gx, gy, 6)) : mode;
          rgb = TRIO[key];
        } else {
          rgb = pale;
        }
        /* local muting: a cell behind a pane or the reading column
           goes quiet — sparser fill, fainter glyph — while cells at
           the edges and in the hero keep the graded full strength */
        var muted = isQuiet(gx * cw + cw / 2, gy * ch + ch / 2);
        var cell = { gx:gx, gy:gy, glyph:glyph, band:band, rgb:rgb, baseAlpha:alpha,
                     baseProb:prob, muted:muted,
                     prob: prob * (muted ? MUTE_PROB : 1), style:"", visible:false };
        cell.style = styleFor(cell);
        cell.visible = hFill <= cell.prob;
        cells.push(cell);
        if(cell.visible){
          ctx.fillStyle = cell.style;
          ctx.fillText(glyph, gx * cw, gy * ch);
        }
      }
    }
  }

  /* ——— twinkle: constant, ambient, low-key ———
     Every ~140ms a small random handful of cells mutates: a visible
     glyph swaps character, a visible glyph drops out, or an empty
     cell pops in (respecting its own density probability, so the
     graded calm center stays calm). Only mutated cells are
     repainted. Pauses when the tab is hidden, when the living
     background is switched off, and for reduced motion. */
  function paintCell(cell){
    ctx.font = "10px 'IBM Plex Mono', ui-monospace, monospace";
    ctx.textBaseline = "top";
    ctx.clearRect(cell.gx * cellW, cell.gy * cellH, cellW, cellH);
    if(cell.visible){
      ctx.fillStyle = cell.style;
      ctx.fillText(cell.glyph, cell.gx * cellW, cell.gy * cellH);
    }
  }
  function twinkle(){
    if(reducedMotion || document.hidden) return;
    if(document.body.classList.contains("bg-off")) return;
    if(!cells.length) return;
    var n = 26 + Math.floor(Math.random() * 22); /* 26–47 cells per tick */
    for(var i = 0; i < n; i++){
      var cell = cells[Math.floor(Math.random() * cells.length)];
      var r = Math.random();
      if(cell.visible){
        if(r < 0.42){
          cell.visible = false;                       /* drop out */
        } else if(r < 0.88){
          var g = pickFrom(cell.band, Math.random()); /* change character */
          if(g === cell.glyph) continue;
          cell.glyph = g;
        } else {
          continue;                                    /* leave it be */
        }
      } else {
        if(r > 0.45) continue;
        if(Math.random() > cell.prob) continue;        /* pop in, density-graded */
        cell.visible = true;
        cell.glyph = pickFrom(cell.band, Math.random());
      }
      paintCell(cell);
    }
  }
  if(!reducedMotion) setInterval(twinkle, 140);

  /* ——— quiet zones follow the scroll ———
     The canvas is fixed but the panes move under it, so on scroll
     (rAF-throttled) the zone rects are recomputed and only the cells
     whose muted state flipped are repainted — text entering the
     viewport calms the field behind it, text leaving lets it liven
     back up. Runs even with the living background off: muting is a
     readability feature, not motion. The twinkle respects it too —
     pop-ins roll against each cell's (possibly muted) probability
     and repaints use its (possibly muted) style. */
  function refreshQuiet(){
    if(!cells.length) return;
    computeQuiet();
    for(var i = 0; i < cells.length; i++){
      var cell = cells[i];
      var m = isQuiet(cell.gx * cellW + cellW / 2, cell.gy * cellH + cellH / 2);
      if(m !== cell.muted){
        cell.muted = m;
        cell.prob = cell.baseProb * (m ? MUTE_PROB : 1);
        cell.style = styleFor(cell);
        paintCell(cell);
      }
    }
  }
  var scrollTick = false;
  window.addEventListener("scroll", function(){
    if(scrollTick) return;
    scrollTick = true;
    requestAnimationFrame(function(){ scrollTick = false; refreshQuiet(); });
  }, { passive:true });

  var resizeTimer = null;
  window.addEventListener("resize", function(){
    if(resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(draw, 160);
  }, { passive:true });

  window.__glyph = {
    setDensity: function(v){ sliderV = v; draw(); },
    redraw: draw
  };

  draw();
  if(document.fonts && document.fonts.ready) document.fonts.ready.then(function(){ draw(); });
})();
