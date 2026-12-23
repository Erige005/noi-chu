(() => {
  if (window.__noiChu) return;
  window.__noiChu = true;

  const MIN_SIDE = 300;   // natural size of a manga page, in px
  const MIN_SHOWN = 200;  // displayed width worth reading
  const PARALLEL = 2;

  const root = document.createElement("div");
  root.id = "noi-chu-root";
  document.documentElement.append(root);

  const items = new Map(); // img -> { src, state, blocks, covered, screen, retry, layer }
  const queue = [];
  let running = 0;

  // ---- finding pages ---------------------------------------------------------

  const near = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) want(e.target);
  }, { rootMargin: "1500px 0px" });


  const resized = new ResizeObserver(() => schedule());

  function track(img) {
    if (items.has(img)) return;
    items.set(img, { src: "", state: "new" });
    near.observe(img);
    resized.observe(img);
  }

  function srcOf(img) {
    return img.currentSrc || img.src || "";
  }

  function want(img) {
    const it = items.get(img);
    if (!it) return;
    const src = srcOf(img);
    if (src !== it.src) reset(img, src);
    if (it.state !== "new") return;
    if (!img.complete || !img.naturalWidth) {
      img.addEventListener("load", () => want(img), { once: true });
      return;
    }
    if (Math.min(img.naturalWidth, img.naturalHeight) < MIN_SIDE) return void (it.state = "skip");
    if (img.getBoundingClientRect().width < MIN_SHOWN) return;
    enqueue(img);
  }

  function reset(img, src) {
    const it = items.get(img);
    it.layer?.remove();
    Object.assign(it, { src, state: "new", blocks: [], covered: [], screen: false, retry: 0, tries: 0, layer: null });
  }

  function enqueue(img) {
    const it = items.get(img);
    if (it.state === "queued" || it.state === "busy" || it.state === "done") return;
    it.state = "queued";
    queue.push(img);
    pump();
  }

  function visibleFirst(a, b) {
    const d = (img) => Math.abs(img.getBoundingClientRect().top);
    return d(a) - d(b);
  }

  function pump() {
    while (running < PARALLEL && queue.length) {
      queue.sort(visibleFirst);
      const img = queue.shift();
      if (!img.isConnected) { items.delete(img); continue; }
      running++;
      read(img).finally(() => { running--; pump(); });
    }
  }

  // ---- ocr -------------------------------------------------------------------

  function send(msg) {
    // After the extension is reloaded, this copy can no longer reach it; the new copy takes over.
    if (!chrome.runtime?.id) return stop(), Promise.resolve({ error: "reloaded" });
    try {
      return chrome.runtime.sendMessage(msg).catch((e) => ({ error: String(e) }));
    } catch (e) {
      stop();
      return Promise.resolve({ error: String(e) });
    }
  }

  async function read(img) {
    const it = items.get(img);
    if (it.screen) return readScreen(img);
    const src = it.src;
    it.state = "busy";
    let res;

    if (src.startsWith("data:image/svg")) {
      res = { fetchFailed: true }; // a blank placeholder; the page draws the real page elsewhere
    } else if (src.startsWith("blob:") || src.startsWith("data:")) {
      try {
        const blob = await (await fetch(src)).blob();
        res = await send({ type: "ocr-data", data: await asDataUrl(blob) });
      } catch {
        res = { fetchFailed: true };
      }
    } else if (src) {
      res = await send({
        type: "ocr-url",
        src,
        prev: neighbour(img, -1),
        next: neighbour(img, 1),
        policy: img.referrerPolicy || document.querySelector("meta[name=referrer]")?.content || "",
      });
    } else {
      res = { fetchFailed: true }; // canvas-like sources: read from screen
    }

    if (srcOf(img) !== src) return; // the reader swapped the page meanwhile
    if (res?.fetchFailed) {
      it.screen = true;
      it.state = "capture";
      return readScreen(img);
    }
    if (!res || res.error || !res.blocks) return failed(it);
    it.state = "done";
    it.blocks = toImage(res, { x: 0, y: 0, w: 1, h: 1 });
    build(img);
  }

  // The helper can fail for a while (Vision itself stops working now and then);
  // try again later, waiting longer each time.
  function failed(it, state = "failed") {
    it.tries = (it.tries || 0) + 1;
    it.state = state;
    it.retry = Date.now() + Math.min(60000, 2000 * 2 ** (it.tries - 1));
  }

  // ---- reading off the screen ------------------------------------------------
  // Pages taller than the window are read one screenful at a time as they scroll
  // into view. A bubble cut by the window edge is left for a later screenful.

  const EDGE = 0.12; // share of a screenful near a cut edge that does not count as read
  const SETTLE = 120; // ms without scrolling before a screenful is read

  // A shot is shared only by reads at the same scroll position, started together.
  let shots = 0;

  function onScreen(img) {
    const r = img.getBoundingClientRect();
    const vis = trimCovered(img, clipToView(r));
    if (!vis || vis.w < r.width * 0.6) return null;
    if (vis.h < Math.min(r.height, innerHeight) * 0.6) return null;
    return { r, vis };
  }

  // Leave out bars the page keeps on top of the reader (a sticky header, a toolbar).
  function trimCovered(img, vis) {
    if (!vis) return null;
    const page = img.parentElement || img;
    const ours = (y) => {
      const el = document.elementFromPoint(vis.x + vis.w / 2, y);
      return !el || el === img || page.contains(el) || root.contains(el);
    };
    let top = vis.y, bottom = vis.y + vis.h;
    while (top < bottom && !ours(top + 1)) top += 8;
    while (bottom > top && !ours(bottom - 1)) bottom -= 8;
    return bottom - top > 0 ? { x: vis.x, y: top, w: vis.w, h: bottom - top } : null;
  }

  function unread(it, a, b) {
    let left = b - a;
    for (const [c, d] of it.covered) left -= Math.max(0, Math.min(b, d) - Math.max(a, c));
    return left;
  }

  function worthReading(img) {
    const it = items.get(img);
    const s = onScreen(img);
    if (!s) return false;
    const a = (s.vis.y - s.r.top) / s.r.height, b = a + s.vis.h / s.r.height;
    return unread(it, a, b) * s.r.height > s.vis.h * 0.25;
  }

  async function readScreen(img) {
    const it = items.get(img);
    const src = it.src;
    it.state = "capture";
    const before = onScreen(img);
    if (!before || !worthReading(img)) return;
    it.state = "busy";
    root.style.visibility = "hidden";
    await new Promise(requestAnimationFrame);
    const { r, vis } = before;
    const view = [scrollX, scrollY, innerWidth, innerHeight, shots].join(" ");
    const res = await send({ type: "ocr-capture", rect: { ...vis, vw: innerWidth }, view });
    root.style.visibility = "";
    if (srcOf(img) !== src) return;
    it.state = "capture";
    const after = img.getBoundingClientRect();
    // scrolled while the shot was taken, or capture refused (Chrome allows two a second)
    if (!res || res.error || !res.blocks) return failed(it, "capture");
    if (Math.abs(after.top - r.top) > 2 || Math.abs(after.left - r.left) > 2) {
      it.retry = Date.now() + 150; // scrolled while the shot was taken
      return;
    }
    it.tries = 0;
    const crop = { x: (vis.x - r.left) / r.width, y: (vis.y - r.top) / r.height, w: vis.w / r.width, h: vis.h / r.height };
    const cutTop = vis.y > r.top + 1, cutBottom = vis.y + vis.h < r.bottom - 1;
    const edge = (EDGE * vis.h) / r.height;
    const fresh = toImage(res, crop).filter((b) =>
      !(cutTop && b.y < crop.y + 0.01 * crop.h) &&
      !(cutBottom && b.y + b.h > crop.y + 0.99 * crop.h) &&
      !it.blocks.some((o) => overlap(o, b) > 0.3));
    it.blocks.push(...fresh);
    it.covered.push([crop.y + (cutTop ? edge : 0), crop.y + crop.h - (cutBottom ? edge : 0)]);
    build(img);
  }

  // Shared area as a share of the smaller box.
  function overlap(a, b) {
    const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    return w > 0 && h > 0 ? (w * h) / Math.min(a.w * a.h, b.w * b.h) : 0;
  }

  // OCR boxes, in pixels of what was read, to fractions of the displayed image.
  function toImage(data, crop) {
    return data.blocks.map((b) => {
      const [x1, y1, x2, y2] = b.box;
      return {
        x: crop.x + (x1 / data.w) * crop.w,
        y: crop.y + (y1 / data.h) * crop.h,
        w: ((x2 - x1) / data.w) * crop.w,
        h: ((y2 - y1) / data.h) * crop.h,
        size: (b.size / data.h) * crop.h,
        lines: b.lines,
      };
    });
  }

  // The strip directly above (dir -1) or below (dir 1), if this is one piece of a cut-up page.
  function neighbour(img, dir) {
    const r = img.getBoundingClientRect();
    for (const other of items.keys()) {
      if (other === img || !other.isConnected) continue;
      const o = other.getBoundingClientRect();
      if (Math.abs(o.left - r.left) > 2 || Math.abs(o.width - r.width) > 2) continue;
      const touching = dir > 0 ? Math.abs(o.top - r.bottom) < 3 : Math.abs(o.bottom - r.top) < 3;
      const src = srcOf(other);
      if (touching && /^https?:/.test(src)) return src;
    }
    return null;
  }

  function near1500(img) {
    const r = img.getBoundingClientRect();
    return img.isConnected && r.bottom > -1500 && r.top < innerHeight + 1500;
  }

  function clipToView(r) {
    const x = Math.max(0, r.left), y = Math.max(0, r.top);
    const w = Math.min(innerWidth, r.right) - x, h = Math.min(innerHeight, r.bottom) - y;
    return w > 0 && h > 0 ? { x, y, w, h } : null;
  }

  function asDataUrl(blob) {
    return new Promise((ok, no) => {
      const fr = new FileReader();
      fr.onload = () => ok(fr.result);
      fr.onerror = no;
      fr.readAsDataURL(blob);
    });
  }

  // ---- overlay ---------------------------------------------------------------

  function build(img) {
    const it = items.get(img);
    it.layer?.remove();
    const layer = document.createElement("div");
    layer.className = "noi-chu-layer";
    for (const b of it.blocks) {
      const box = document.createElement("div");
      box.className = "noi-chu-box";
      box.style.left = b.x * 100 + "%";
      box.style.top = b.y * 100 + "%";
      box.style.minWidth = b.w * 100 + "%";
      box.style.minHeight = b.h * 100 + "%";
      // letter height as a fraction of the image height; turned into px on layout
      box.dataset.size = b.size.toString();
      box.dataset.width = b.w.toString();
      box.dataset.longest = b.lines.reduce((x, y) => (y.length > x.length ? y : x), "");
      for (const line of b.lines) {
        const text = document.createElement("span");
        text.className = "noi-chu-text";
        text.textContent = line;
        box.append(text);
      }
      layer.append(box);
    }
    it.layer = layer;
    root.append(layer);
    place(img);
  }

  // Lines are shown as drawn, but copied as one sentence.
  function joinLines(lines) {
    return lines.reduce((out, line) => {
      if (!out) return line;
      if (/[A-Za-z]-$/.test(out) && /^[A-Za-z]/.test(line)) return out.slice(0, -1) + line;
      return out + " " + line;
    }, "");
  }

    function place(img) {
    const it = items.get(img);
    const layer = it?.layer;
    if (!layer) return;
    const r = img.getBoundingClientRect();
    const hidden = !img.isConnected || r.width < 2 || r.bottom < 0 || r.top > innerHeight
      || getComputedStyle(img).visibility === "hidden";
    layer.style.display = hidden ? "none" : "";
    if (hidden) return;
    layer.style.left = r.left + "px";
    layer.style.top = r.top + "px";
    layer.style.width = r.width + "px";
    layer.style.height = r.height + "px";
    if (layer.dataset.h !== String(r.height)) {
      layer.dataset.h = r.height;
      for (const box of layer.children) box.style.fontSize = fontSize(box, r) + "px";
    }
  }

  // As tall as the lettering, but no wider than it, so lines break where the art does.
  const ruler = document.createElement("canvas").getContext("2d");
  function fontSize(box, r) {
    const byHeight = box.dataset.size * r.height * 0.85;
    const style = getComputedStyle(box);
    ruler.font = `${style.fontWeight} 100px ${style.fontFamily}`;
    const at100 = ruler.measureText(box.dataset.longest).width;
    const room = box.dataset.width * r.width;
    return at100 ? Math.min(byHeight, (room / at100) * 100) : byHeight;
  }

    let frame = 0;
  let lastScroll = 0, settle = 0;
  function onScroll() {
    lastScroll = Date.now();
    shots++;
    clearTimeout(settle);
    settle = setTimeout(schedule, SETTLE + 10);
    schedule();
  }

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!chrome.runtime?.id) return stop();
      const now = Date.now();
      for (const [img, it] of items) {
        place(img);
        if (it.state === "failed" && now >= it.retry && near1500(img)) enqueue(img);
        if (it.state === "capture" && now >= it.retry && now - lastScroll > SETTLE && worthReading(img)) enqueue(img);
      }
    });
  }

  addEventListener("scroll", onScroll, { capture: true, passive: true });
  addEventListener("resize", onScroll);
  const tick = setInterval(schedule, 400); // readers that slide pages around without scrolling

  // Keep clicks on text for selecting, not for the reader's page turn.
  for (const t of ["click", "mousedown", "mouseup", "pointerdown", "pointerup"]) {
    root.addEventListener(t, (e) => e.stopPropagation());
  }

  // A box stays open while text in it is selected, even after the mouse leaves.
  let held = null;
  function onSelection() {
    const node = getSelection().anchorNode;
    const box = node && (node.nodeType === 1 ? node : node.parentElement)?.closest?.(".noi-chu-box");
    const next = box && root.contains(box) && String(getSelection()) ? box : null;
    if (next === held) return;
    held?.classList.remove("noi-chu-held");
    next?.classList.add("noi-chu-held");
    held = next;
  }
  document.addEventListener("selectionchange", onSelection);

  function onCopy(e) {
    const sel = getSelection();
    if (!sel.rangeCount || !root.contains(sel.getRangeAt(0).commonAncestorContainer)) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", joinLines(String(sel).split(/\s*\n\s*/).filter(Boolean)));
  }
  document.addEventListener("copy", onCopy, true);

  // ---- watching the page -----------------------------------------------------

  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === "attributes") {
        if (m.target.tagName === "IMG") want(m.target);
        continue;
      }
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1 || n === root) continue;
        if (n.tagName === "IMG") track(n);
        else n.querySelectorAll?.("img").forEach(track);
      }
    }
  });
  mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["src", "srcset"] });
  document.querySelectorAll("img").forEach(track);

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "off") stop();
  });

  function stop() {
    mo.disconnect();
    near.disconnect();
    resized.disconnect();
    clearInterval(tick);
    clearTimeout(settle);
    removeEventListener("scroll", onScroll, { capture: true });
    removeEventListener("resize", onScroll);
    document.removeEventListener("selectionchange", onSelection);
    document.removeEventListener("copy", onCopy, true);
    root.remove();
    items.clear();
    queue.length = 0;
    window.__noiChu = false;
  }
})();
