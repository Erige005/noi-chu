importScripts("sites.js");

const HELPER = "http://127.0.0.1:47853";
const SCRIPT_ID = "noi-chu";

// ---- sites ------------------------------------------------------------------

function hostOf(url) {
  return /^https?:\/\//.test(url) ? normalizeDomain(url) : "";
}

// Calls can overlap (startup, install, a list change); run them one at a time.
let syncing = Promise.resolve();
function syncScripts() {
  syncing = syncing.then(registerScripts, registerScripts);
  return syncing;
}

async function registerScripts() {
  const sites = await getSites();
  const old = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
  if (old.length) await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
  if (!sites.length) return;
  await chrome.scripting.registerContentScripts([{
    id: SCRIPT_ID,
    matches: sites.flatMap(originsFor),
    js: ["content.js"],
    css: ["content.css"],
    runAt: "document_idle",
    persistAcrossSessions: true,
  }]);
}

// Turn it on or off in tabs that are already open.
async function applyToTabs(before, after) {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    const host = hostOf(tab.url || "");
    if (!host) continue;
    const was = !!matchSite(host, before), is = !!matchSite(host, after);
    if (is && !was) {
      chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ["content.css"] }).catch(() => {});
      chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }).catch(() => {});
    } else if (was && !is) {
      chrome.tabs.sendMessage(tab.id, { type: "off" }).catch(() => {});
    }
    badge(tab.id, tab.url);
  }
}

async function badge(tabId, url) {
  const on = !!matchSite(hostOf(url || ""), await getSites());
  chrome.action.setBadgeText({ tabId, text: on ? "on" : "" }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#000" }).catch(() => {});
}

// Registered scripts can be dropped when the extension is reloaded, updated or
// switched off and on, so register them again every time the worker starts.
syncScripts();
chrome.runtime.onInstalled.addListener(syncScripts);
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "sync" || !changes.sites) return;
  await syncScripts();
  await applyToTabs(changes.sites.oldValue || [], changes.sites.newValue || []);
});
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.url || info.status) badge(tabId, tab.url);
  if (info.status === "complete") inject(tabId, tab.url);
});

// The registered script is the normal path; this covers pages it missed.
// content.js ignores a second copy.
async function inject(tabId, url) {
  if (!matchSite(hostOf(url || ""), await getSites())) return;
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ["content.css"] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  } catch (e) {
    console.error("Nổi Chữ không chèn được vào " + url + ": " + (e.message || e));
  }
}
chrome.tabs.onActivated.addListener(({ tabId }) => chrome.tabs.get(tabId).then((t) => badge(tabId, t.url)).catch(() => {}));

// ---- ocr --------------------------------------------------------------------

const cache = new Map(); // image url -> result
function remember(key, value) {
  cache.set(key, value);
  if (cache.size > 500) cache.delete(cache.keys().next().value);
}

async function helperOcr(blob) {
  const r = await fetch(HELPER + "/ocr", { method: "POST", headers: { "X-Noi-Chu": "1" }, body: blob });
  if (!r.ok) throw new Error("helper " + r.status);
  return r.json();
}

let ruleId = 1000;

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Image hosts differ: some refuse requests without the reader's page as Referer,
// others refuse any Referer at all. Try what the page itself does first.
async function fetchOnce(src, referer) {
  if (++ruleId > 9000) ruleId = 1000;
  const id = ruleId;
  const header = referer
    ? { header: "referer", operation: "set", value: referer }
    : { header: "referer", operation: "remove" };
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [{
      id,
      priority: 1,
      action: { type: "modifyHeaders", requestHeaders: [header] },
      condition: { regexFilter: "^" + escapeRegex(src) + "$", tabIds: [chrome.tabs.TAB_ID_NONE], resourceTypes: ["xmlhttprequest"] },
    }],
  });
  try {
    const r = await fetch(src, { credentials: "include" });
    if (!r.ok) throw new Error("image " + r.status);
    const blob = await r.blob();
    if (!blob.type.startsWith("image/") && blob.type !== "application/octet-stream") throw new Error("not an image");
    return blob;
  } finally {
    chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] });
  }
}

async function fetchImage(src, pageUrl, policy) {
  const order = policy === "no-referrer" ? [null, pageUrl] : [pageUrl, null];
  try {
    return await fetchOnce(src, order[0]);
  } catch {
    return fetchOnce(src, order[1]);
  }
}

// Neighbours get fetched again as the next page's main image; keep a few around.
const blobs = new Map();
function getImage(src, pageUrl, policy) {
  if (!blobs.has(src)) {
    const p = fetchImage(src, pageUrl, policy);
    p.catch(() => blobs.delete(src));
    blobs.set(src, p);
    if (blobs.size > 16) blobs.delete(blobs.keys().next().value);
  }
  return blobs.get(src);
}

const SEAM = 0.4; // how much of a neighbouring strip to add, as a fraction of its height

// Webtoon sites cut a chapter into strips at fixed heights, often straight through
// a speech bubble. Read each strip with the end of the one above and the start of
// the one below attached, and keep the bubbles that begin inside this strip.
async function ocrWithSeams(cur, prev, next) {
  const img = await createImageBitmap(cur);
  const W = img.width, H = img.height;
  const parts = [];
  for (const b of [prev, next]) {
    if (!b) { parts.push(null); continue; }
    try {
      const n = await createImageBitmap(b);
      if (n.width < W / 2) { parts.push(null); continue; } // a lazy-load placeholder
      const scale = W / n.width;
      parts.push({ bmp: n, take: Math.round(n.height * SEAM), scale });
    } catch {
      parts.push(null);
    }
  }
  const [above, below] = parts;
  if (!above && !below) return helperOcr(cur);

  const top = above ? Math.round(above.take * above.scale) : 0;
  const bottom = below ? Math.round(below.take * below.scale) : 0;
  const canvas = new OffscreenCanvas(W, top + H + bottom);
  const ctx = canvas.getContext("2d");
  if (above) ctx.drawImage(above.bmp, 0, above.bmp.height - above.take, above.bmp.width, above.take, 0, 0, W, top);
  ctx.drawImage(img, 0, top);
  if (below) ctx.drawImage(below.bmp, 0, 0, below.bmp.width, below.take, 0, top + H, W, bottom);

  const res = await helperOcr(await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 }));
  return {
    w: W,
    h: H,
    blocks: res.blocks
      .filter((b) => b.box[1] >= top && b.box[1] < top + H)
      .map((b) => ({ ...b, box: [b.box[0], b.box[1] - top, b.box[2], b.box[3] - top] })),
  };
}

// Several pages on screen at once share one shot; Chrome allows two a second.
let lastShot = null; // { key, time, bmp: Promise<ImageBitmap> }

function screenshot(tab, key) {
  if (lastShot && lastShot.key === key && Date.now() - lastShot.time < 400) return lastShot.bmp;
  const bmp = chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 92 })
    .then((url) => fetch(url)).then((r) => r.blob()).then(createImageBitmap);
  bmp.catch(() => { lastShot = null; });
  lastShot = { key, time: Date.now(), bmp };
  return bmp;
}

async function capture(tab, rect, key) {
  const shot = await screenshot(tab, key);
  const k = shot.width / rect.vw; // real pixels per css pixel (dpr and zoom)
  const sx = Math.round(rect.x * k), sy = Math.round(rect.y * k);
  const sw = Math.round(rect.w * k), sh = Math.round(rect.h * k);
  const canvas = new OffscreenCanvas(sw, sh);
  canvas.getContext("2d").drawImage(shot, sx, sy, sw, sh, 0, 0, sw, sh);
  return canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 });
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    switch (msg.type) {
      case "ocr-url": {
        const key = [msg.src, msg.prev, msg.next].join("|");
        if (cache.has(key)) return cache.get(key);
        const page = sender.tab?.url || msg.src;
        let blob;
        try { blob = await getImage(msg.src, page, msg.policy); }
        catch { return { fetchFailed: true }; }
        const side = (src) => (src ? getImage(src, page, msg.policy).catch(() => null) : null);
        const res = await ocrWithSeams(blob, await side(msg.prev), await side(msg.next));
        remember(key, res);
        return res;
      }
      case "ocr-data": {
        const blob = await (await fetch(msg.data)).blob();
        return helperOcr(blob);
      }
      case "ocr-capture":
        return helperOcr(await capture(sender.tab, msg.rect, `${sender.tab.id} ${msg.view}`));
      case "ping":
        try {
          const r = await fetch(HELPER + "/ping", { headers: { "X-Noi-Chu": "1" } });
          return { ok: r.ok, running: true };
        } catch {
          return { ok: false, running: false };
        }
    }
  })().then(reply, (e) => reply({ error: String(e.message || e) }));
  return true;
});
