/* shared/js/living-background.js — DIRECTION 04 living background tiers.
   SINGLE SOURCE OF TRUTH. Canonical source: projects-hub/index.html, 2026-11-27.
   Tiers: pockets of signal + pointer ripples/tears — open background via #fx
   (z-index:0, behind everything); inside a pane via a z-index:-1 child of
   that pane, between its background and its text (see paneAt/holdPane).
   one slow dim matrix column, scan sweep, VHS tracking band (CSS), rare VHS flash.
   One switch (#bgToggle) stills every layer; glyph texture itself stays.
   Stilled under prefers-reduced-motion. OFF freezes the field (oz-confirmed).
   Requires the background-layer elements in the page: #glyphField, #fx, #pockets,
   #matrixLayer, #scanSweep, #vhsStatic, #bgToggle. Colors come from CSS vars
   (--green, --magenta, --cyan), so per-property accents are preserved.
   Do not edit copies in individual properties — edit here, run shared/sync-shared.py, redeploy. */
/* =====================================================================
   DIRECTION 04 — living background (lifted from the exported mockup).
   Tiers: pockets of signal (max 3, 450–1200ms) + pointer ripples/tears;
   one slow dim matrix column at a time (~9–20s); scan sweep (~7–14s);
   VHS tracking band (CSS, ~29s loop); rare VHS flash (~55–105s).
   One switch (#bgToggle) stills every layer; the glyph texture itself
   stays. Stilled under prefers-reduced-motion. Hub adaptation: the
   toggle's "on" state uses fixed near-white/dark colors instead of
   var(--ink), so it stays readable in the light paper theme too.
   ===================================================================== */
(function(){
  var body = document.body;
  var pocketsEl = document.getElementById("pockets");
  var fxEl = document.getElementById("fx");
  var matrixEl = document.getElementById("matrixLayer");
  var sweepEl = document.getElementById("scanSweep");
  var staticCv = document.getElementById("vhsStatic");
  var toggle = document.getElementById("bgToggle");
  var reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var enabled = !reduced;
  var timer = null;
  var matrixTimer = null, scanTimer = null, vhsTimer = null, sweepAnim = null;

  var GLYPHS = ["Æ","&","{","}","?","0","1","Ø","ß","£"];
  var COLORS = ["var(--green)","var(--magenta)","var(--cyan)"];

  function pick(arr){ return arr[Math.floor(Math.random()*arr.length)]; }
  function rand(min, max){ return min + Math.random()*(max-min); }

  function applyToggle(){
    if(!toggle) return;
    toggle.setAttribute("aria-pressed", enabled ? "true" : "false");
    toggle.textContent = enabled ? "Living background · on" : "Living background · off";
    if(enabled){
      toggle.style.background = "#eceade"; toggle.style.borderColor = "#eceade";
      toggle.style.color = "#050505"; toggle.style.fontWeight = "600";
      body.classList.remove("bg-off");
    } else {
      toggle.style.background = ""; toggle.style.borderColor = "";
      toggle.style.color = ""; toggle.style.fontWeight = "";
      body.classList.add("bg-off");
      pocketsEl.innerHTML = ""; fxEl.innerHTML = "";
      if(matrixEl) matrixEl.innerHTML = "";
      body.classList.remove("vhs-flash");
      if(staticCv) staticCv.style.opacity = "0";
      if(sweepAnim){ sweepAnim.cancel(); sweepAnim = null; }
      if(sweepEl) sweepEl.style.opacity = "0";
    }
  }
  function stopTimers(){
    if(timer){ clearTimeout(timer); timer = null; }
    if(matrixTimer){ clearTimeout(matrixTimer); matrixTimer = null; }
    if(scanTimer){ clearTimeout(scanTimer); scanTimer = null; }
    if(vhsTimer){ clearTimeout(vhsTimer); vhsTimer = null; }
  }
  function startTimers(){
    schedule();
    scheduleMatrix();
    scheduleScan();
    scheduleVhs();
  }
  if(toggle) toggle.addEventListener("click", function(){
    enabled = !enabled;
    applyToggle();
    if(enabled){ spawnPocket(); startTimers(); }
    else stopTimers();
  });

  /* ——— pockets: brief pockets of signal in the background field ——— */
  function spawnPocket(x, y){
    if(!enabled || document.hidden || body.classList.contains("bg-off")) return;
    if(pocketsEl.childElementCount >= 3) return;
    var el = document.createElement("div");
    var col = pick(COLORS);
    var kind = Math.floor(Math.random()*4);
    el.className = "pocket";
    el.style.setProperty("--pk", col);
    if(kind === 0){
      el.className += " pk-glyphs";
      el.style.color = col;
      var s = "";
      var n = 3 + Math.floor(Math.random()*4);
      for(var i = 0; i < n; i++){ s += pick(GLYPHS) + " "; }
      el.textContent = s;
    } else if(kind === 1){
      el.className += " pk-streaks";
      el.style.width = Math.round(rand(80, 190)) + "px";
    } else if(kind === 2){
      el.className += " pk-block";
    } else {
      el.className += " pk-glyphblock";
      el.textContent = "01 Æ &\n{?} 0 Ø\n1 ß £ {";
    }
    var W = window.innerWidth, H = window.innerHeight;
    if(x == null){
      /* biased to the edges and margins — calm where reading happens */
      if(Math.random() < 0.55){
        if(Math.random() < 0.5){
          x = Math.random() < 0.5 ? rand(4, W*0.10) : rand(W*0.86, W-70);
          y = rand(4, H-30);
        } else {
          y = Math.random() < 0.5 ? rand(4, H*0.10) : rand(H*0.88, H-30);
          x = rand(4, W-70);
        }
      } else {
        x = rand(4, W-70); y = rand(4, H-30);
      }
    }
    el.style.left = Math.max(0, Math.min(x, W-60)) + "px";
    el.style.top = Math.max(0, Math.min(y, H-24)) + "px";
    var dur = Math.round(rand(450, 1200));
    el.style.animationDuration = dur + "ms";
    pocketsEl.appendChild(el);
    setTimeout(function(){ el.remove(); }, dur + 80);
  }
  function schedule(){
    if(timer) clearTimeout(timer);
    timer = setTimeout(function(){
      spawnPocket();
      if(Math.random() < 0.25) setTimeout(function(){ spawnPocket(); }, 260);
      schedule();
    }, rand(2400, 6600));
  }

  /* ——— the screen answers the pointer ——— */
  /* ——— click effect layer: behind the pane's text, above its background ———
     The old #fx-only path put the ripple/tear at z-index 0 behind the whole
     pane, where the pane's ~94% opaque background hid it completely (0 px
     changed inside a pane on click). The fix: find the pane under the click
     and append the effect inside it as a z-index:-1 child of a stacking
     context (isolation:isolate, position:relative if static). A negative
     z-index child paints above its stacking-context root's background but
     below its in-flow content — exactly between pane background and text.
     Open-background clicks still go to #fx (z-index:0, behind everything).
     Pane context (position/isolation) is restored when the effect ends.
     Nested-pane rule: paneAt returns the INNERMOST opaque ancestor, so a
     compound pane must give each sub-panel its own background (the hub
     .mirror-panel does this; the antithesis panel always did). Otherwise
     the effect lands in the group and a nested opaque sub-panel can cover
     it. A click is never dropped for a busy pane: the oldest live effect
     in that pane is evicted instead (see ripple/tear). */
  function paneAt(x, y){
    var el = document.elementFromPoint ? document.elementFromPoint(x, y) : null;
    while(el && el !== document.body && el !== document.documentElement){
      var bg = "";
      try { bg = window.getComputedStyle(el).backgroundColor || ""; } catch(e){}
      var alpha = 0;
      if(bg.indexOf("rgba") === 0){
        var m = bg.match(/rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/);
        alpha = m ? parseFloat(m[1]) : 0;
      } else if(bg.indexOf("rgb(") === 0 || bg.charAt(0) === "#"){
        alpha = 1;
      }
      if(alpha > 0){
        var rect = el.getBoundingClientRect();
        return { pane: el, rx: x - rect.left, ry: y - rect.top };
      }
      el = el.parentElement;
    }
    return null;
  }
  function holdPane(pane){
    if(!pane._lbCtx){
      pane._lbCtx = { position: pane.style.position, isolation: pane.style.isolation };
      try {
        if(window.getComputedStyle(pane).position === "static"){ pane.style.position = "relative"; }
      } catch(e){}
      pane.style.isolation = "isolate";
    }
  }
  function releasePane(pane){
    if(!pane._lbCtx) return;
    if(pane.querySelectorAll(".fx-in-pane").length > 0) return;
    pane.style.position = pane._lbCtx.position;
    pane.style.isolation = pane._lbCtx.isolation;
    delete pane._lbCtx;
  }
  function ripple(x, y){
    if(!enabled || document.hidden || body.classList.contains("bg-off")) return;
    var target = paneAt(x, y);
    if(target){
      /* never silently drop a click: if the pane is already busy
         (rapid or grid-run clicks), evict the oldest effect and show
         this one. the evicted element's own timer later calls
         releasePane, which is a no-op while effects remain. */
      var live = target.pane.querySelectorAll(".fx-in-pane");
      if(live.length > 6) live[0].remove();
      var r = document.createElement("div");
      r.className = "ripple fx-in-pane";
      r.style.setProperty("--pk", pick(COLORS));
      r.style.color = pick(COLORS);
      r.textContent = pick(GLYPHS);
      r.style.left = target.rx + "px"; r.style.top = target.ry + "px";
      holdPane(target.pane);
      target.pane.appendChild(r);
      /* in-pane ripple lives 1.5s (see rip-pane in the CSS): the .8s
         open-background fade was over before a click could be seen or
         measured inside a pane (0 px at +500ms, Nov 27 probe). */
      setTimeout(function(){ r.remove(); releasePane(target.pane); }, 1560);
      return;
    }
    if(!fxEl) return;
    if(fxEl.childElementCount > 6) fxEl.removeChild(fxEl.firstChild);
    var r2 = document.createElement("div");
    r2.className = "ripple";
    r2.style.setProperty("--pk", pick(COLORS));
    r2.style.color = pick(COLORS);
    r2.textContent = pick(GLYPHS);
    r2.style.left = x + "px"; r2.style.top = y + "px";
    fxEl.appendChild(r2);
    setTimeout(function(){ r2.remove(); }, 860);
  }
  function tear(x, y){
    if(!enabled || document.hidden || body.classList.contains("bg-off")) return;
    var target = paneAt(x, y);
    if(target){
      var live = target.pane.querySelectorAll(".fx-in-pane");
      if(live.length > 6) live[0].remove();
      var t = document.createElement("div");
      t.className = "tear fx-in-pane";
      t.style.setProperty("--pk", pick(COLORS));
      t.style.left = target.rx + "px"; t.style.top = (target.ry - 5) + "px";
      holdPane(target.pane);
      target.pane.appendChild(t);
      /* in-pane tear lives .9s (see tearl-pane in the CSS): the .38s
         open-background tear was removed at 440ms, before a +500ms
         screenshot or a human glance could catch it inside a pane. */
      setTimeout(function(){ t.remove(); releasePane(target.pane); }, 960);
      return;
    }
    if(!fxEl) return;
    var t2 = document.createElement("div");
    t2.className = "tear";
    t2.style.setProperty("--pk", pick(COLORS));
    t2.style.left = x + "px"; t2.style.top = (y - 5) + "px";
    fxEl.appendChild(t2);
    setTimeout(function(){ t2.remove(); }, 440);
  }
  var lastMove = 0;
  window.addEventListener("pointermove", function(e){
    var now = Date.now();
    if(now - lastMove < 850) return;
    lastMove = now;
    if(Math.random() < 0.45) ripple(e.clientX, e.clientY);
    if(Math.random() < 0.28) spawnPocket(e.clientX + rand(-36, 36), e.clientY + rand(-28, 28));
  }, { passive:true });
  window.addEventListener("pointerdown", function(e){
    ripple(e.clientX, e.clientY);
    tear(e.clientX, e.clientY);
  }, { passive:true });

  /* ——— matrix columns: a single slow, dim column at a time ———
     Tier 2 (more frequent): one column, ~every 9–20s, falls the
     height of the frame over 6.5–9.5s at low opacity. Never two
     at once, never a full rain, never over the reading center at
     strength — it lives in the background layer, behind content. */
  var MATRIX_GLYPHS = ["0","1","Æ","Ø","ß","{","}","?","&","£","X","#"];
  function spawnMatrixColumn(){
    if(!enabled || document.hidden || !matrixEl) return;
    if(matrixEl.childElementCount > 0) return; /* one at a time, ever */
    var col = document.createElement("div");
    col.className = "matrix-col";
    var color = pick(COLORS);
    col.style.color = color;
    var len = 13 + Math.floor(Math.random()*9); /* 13–21 glyphs */
    for(var i = 0; i < len; i++){
      var sp = document.createElement("span");
      /* tail (top) faintest, head (bottom) brightest */
      var t = len === 1 ? 1 : i/(len-1);
      sp.style.opacity = (0.14 + 0.86*t*t).toFixed(2);
      if(i === len-1) sp.style.fontWeight = "600";
      sp.textContent = pick(MATRIX_GLYPHS);
      col.appendChild(sp);
    }
    /* anywhere across the frame, but the layer is behind the
       content and dim, so a central fall reads as weather, not text */
    col.style.left = Math.round(rand(6, Math.max(7, window.innerWidth - 30))) + "px";
    var dur = Math.round(rand(6500, 9500));
    col.style.animationDuration = dur + "ms";
    matrixEl.appendChild(col);
    /* mid-fall, a few glyphs in the column swap character */
    var swaps = setInterval(function(){
      if(!col.parentNode){ clearInterval(swaps); return; }
      var spans = col.children;
      if(spans.length){
        var s = spans[Math.floor(Math.random()*spans.length)];
        s.textContent = pick(MATRIX_GLYPHS);
      }
    }, 240);
    setTimeout(function(){ clearInterval(swaps); col.remove(); }, dur + 120);
  }
  function scheduleMatrix(){
    if(matrixTimer) clearTimeout(matrixTimer);
    matrixTimer = setTimeout(function(){
      spawnMatrixColumn();
      scheduleMatrix();
    }, rand(9000, 20000));
  }

  /* ——— scan sweep: a travelling scan line, tier 2 ———
     More frequent than the tracking band: every ~7–14s a faint
     bright-edged band crosses the frame top to bottom in ~4s. */
  function runScanSweep(){
    if(!enabled || document.hidden || !sweepEl || !sweepEl.animate) return;
    if(sweepAnim) sweepAnim.cancel();
    sweepAnim = sweepEl.animate([
      { transform:"translateY(-12vh)", opacity:0 },
      { transform:"translateY(6vh)", opacity:.85, offset:.12 },
      { transform:"translateY(96vh)", opacity:.85, offset:.88 },
      { transform:"translateY(112vh)", opacity:0 }
    ], { duration: 4200, easing:"linear", fill:"both" });
    sweepAnim.onfinish = function(){ sweepAnim = null; if(sweepEl) sweepEl.style.opacity = "0"; };
  }
  function scheduleScan(){
    if(scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(function(){
      runScanSweep();
      scheduleScan();
    }, rand(7000, 14000));
  }

  /* ——— VHS glitch-frame flash: tier 3, RARE ———
     A static burst while the whole frame jumps sideways and back
     (.vhs-flash keyframes in the CSS). Because it's a flash, it
     fires only every ~55–105s, for about a third of a second. */
  function drawStatic(){
    if(!staticCv || !staticCv.getContext) return;
    var W = window.innerWidth, H = window.innerHeight;
    if(!W || !H) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    staticCv.width = Math.round(W * dpr); staticCv.height = Math.round(H * dpr);
    var c = staticCv.getContext("2d");
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    var shades = ["255,255,255","0,0,0","233,231,218","0,255,102","255,0,200","0,229,208"];
    for(var i = 0; i < 850; i++){
      var w = rand(1, 26), h = rand(1, 3);
      c.fillStyle = "rgba(" + pick(shades) + "," + rand(0.08, 0.5).toFixed(2) + ")";
      c.fillRect(rand(0, W), rand(0, H), w, h);
    }
    /* a few torn horizontal bands */
    for(var j = 0; j < 5; j++){
      c.fillStyle = "rgba(255,255,255," + rand(0.05, 0.16).toFixed(2) + ")";
      c.fillRect(0, rand(0, H), W, rand(2, 14));
    }
  }
  function triggerVhsFlash(){
    if(!enabled || document.hidden || reduced) return;
    drawStatic();
    if(staticCv) staticCv.style.opacity = ".20";
    body.classList.remove("vhs-flash");
    void body.offsetWidth; /* restart the jump animation */
    body.classList.add("vhs-flash");
    var f2 = setTimeout(drawStatic, 110);
    var f3 = setTimeout(drawStatic, 220);
    setTimeout(function(){
      clearTimeout(f2); clearTimeout(f3);
      body.classList.remove("vhs-flash");
      if(staticCv) staticCv.style.opacity = "0";
    }, 360);
  }
  function scheduleVhs(){
    if(vhsTimer) clearTimeout(vhsTimer);
    vhsTimer = setTimeout(function(){
      triggerVhsFlash();
      scheduleVhs();
    }, rand(55000, 105000));
  }

  applyToggle();
  if(enabled){
    setTimeout(spawnPocket, 1200);
    schedule();
    /* staggered first runs so the tiers don't fire together */
    matrixTimer = setTimeout(function(){ spawnMatrixColumn(); scheduleMatrix(); }, rand(6000, 11000));
    scanTimer = setTimeout(function(){ runScanSweep(); scheduleScan(); }, rand(4000, 8000));
    vhsTimer = setTimeout(function(){ triggerVhsFlash(); scheduleVhs(); }, rand(40000, 75000));
  }
})();
