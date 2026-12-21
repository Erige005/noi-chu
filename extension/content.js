(() => {
  if (window.__noiChu) return;
  window.__noiChu = true;

  const MIN_SIDE = 300;   // natural size of a manga page, in px
  const MIN_SHOWN = 200;  // displayed width worth reading
  const PARALLEL = 2;

  const root = document.createElement("div");
  root.id = "noi-chu-root";
  document.documentElement.append(root);

  const items = new Map(); // img -> { src, state, data, crop, layer }
  const queue = [];
  let running = 0;

  // ---- finding pages ---------------------------------------------------------

  const near = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) want(e.target);
  }, { rootMargin: "1500px 0px" });

  // Images we could not download are read off the screen, so wait until they are in view.
  const inView = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const it = items.get(e.target);
      if (e.isIntersecting && it?.state === "capture") enqueue(e.target);
    }
  }, { threshold: [0.6, 0.95] });

  const resized = new ResizeObserver(() => schedule());

  function track(img) {
    if (items.has(img)) return;
    items.set(img, { src: "", state: "new" });
    near.observe(img);
    inView.observe(img);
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
    Object.assign(it, { src, state: "new", data: null, crop: null, layer: null });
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
    return chrome.runtime.sendMessage(msg).catch((e) => ({ error: String(e) }));
  }

  async function read(img) {
    const it = items.get(img);
    const src = it.src;
    it.state = "busy";
    let res, crop = null;

    if (src.startsWith("blob:") || src.startsWith("data:")) {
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

    if (res?.fetchFailed) {
      const r = img.getBoundingClientRect();
      const vis = clipToView(r);
      if (!vis || vis.w * vis.h < r.width * r.height * 0.6) { it.state = "capture"; return; }
      root.style.visibility = "hidden";
      await new Promise(requestAnimationFrame);
      res = await send({ type: "ocr-capture", rect: { ...vis, vw: innerWidth }, dpr: devicePixelRatio });
      root.style.visibility = "";
      // the crop, as a fraction of the displayed image
      crop = { x: (vis.x - r.left) / r.width, y: (vis.y - r.top) / r.height, w: vis.w / r.width, h: vis.h / r.height };
    }

    if (srcOf(img) !== src) return; // the reader swapped the page meanwhile
    if (!res || res.error || !res.blocks) {
      it.state = "failed";
      return;
    }
    it.state = "done";
    it.data = res;
    it.crop = crop || { x: 0, y: 0, w: 1, h: 1 };
    build(img);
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
    const { data, crop } = it;
    const layer = document.createElement("div");
    layer.className = "noi-chu-layer";
    for (const b of data.blocks) {
      const [x1, y1, x2, y2] = b.box;
      const box = document.createElement("div");
      box.className = "noi-chu-box";
      const left = crop.x + (x1 / data.w) * crop.w, top = crop.y + (y1 / data.h) * crop.h;
      const w = ((x2 - x1) / data.w) * crop.w, h = ((y2 - y1) / data.h) * crop.h;
      box.style.left = left * 100 + "%";
      box.style.top = top * 100 + "%";
      box.style.minWidth = w * 100 + "%";
      box.style.minHeight = h * 100 + "%";
      // letter height as a fraction of the image height; turned into px on layout
      box.dataset.size = ((b.size / data.h) * crop.h).toString();
      box.dataset.width = w.toString();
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
  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      for (const img of items.keys()) place(img);
    });
  }

  addEventListener("scroll", schedule, { capture: true, passive: true });
  addEventListener("resize", schedule);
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
    if (msg.type !== "off") return;
    mo.disconnect();
    near.disconnect();
    inView.disconnect();
    resized.disconnect();
    clearInterval(tick);
    removeEventListener("scroll", schedule, { capture: true });
    removeEventListener("resize", schedule);
    document.removeEventListener("selectionchange", onSelection);
    document.removeEventListener("copy", onCopy, true);
    root.remove();
    items.clear();
    queue.length = 0;
    window.__noiChu = false;
  });
})();
