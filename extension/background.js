importScripts("sites.js");

const HELPER = "http://127.0.0.1:47853";
const SCRIPT_ID = "noi-chu";

// ---- sites ------------------------------------------------------------------

function hostOf(url) {
  return /^https?:\/\//.test(url) ? normalizeDomain(url) : "";
}

async function syncScripts() {
  const sites = await getSites();
  const old = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
  if (old.length) await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
  if (!sites.length) return;
  await chrome.scripting.registerContentScripts([{
    id: SCRIPT_ID,
    matches: sites.flatMap((d) => [`*://${d}/*`, `*://*.${d}/*`]),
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

chrome.runtime.onInstalled.addListener(syncScripts);
chrome.runtime.onStartup.addListener(syncScripts);
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "sync" || !changes.sites) return;
  await syncScripts();
  await applyToTabs(changes.sites.oldValue || [], changes.sites.newValue || []);
});
chrome.tabs.onUpdated.addListener((tabId, info, tab) => { if (info.url || info.status) badge(tabId, tab.url); });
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

// Many image hosts refuse requests without the reader's page as Referer.
async function fetchImage(src, pageUrl) {
  if (++ruleId > 9000) ruleId = 1000;
  const id = ruleId;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [{
      id,
      priority: 1,
      action: { type: "modifyHeaders", requestHeaders: [{ header: "referer", operation: "set", value: pageUrl }] },
      condition: { requestDomains: [new URL(src).hostname], tabIds: [chrome.tabs.TAB_ID_NONE], resourceTypes: ["xmlhttprequest"] },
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

async function capture(tab, rect, dpr) {
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  const shot = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const k = shot.width / (rect.vw); // real pixels per css pixel (dpr and zoom)
  const sx = Math.round(rect.x * k), sy = Math.round(rect.y * k);
  const sw = Math.round(rect.w * k), sh = Math.round(rect.h * k);
  const canvas = new OffscreenCanvas(sw, sh);
  canvas.getContext("2d").drawImage(shot, sx, sy, sw, sh, 0, 0, sw, sh);
  return canvas.convertToBlob({ type: "image/png" });
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    switch (msg.type) {
      case "ocr-url": {
        if (cache.has(msg.src)) return cache.get(msg.src);
        let blob;
        try { blob = await fetchImage(msg.src, sender.tab?.url || msg.src); }
        catch { return { fetchFailed: true }; }
        const res = await helperOcr(blob);
        remember(msg.src, res);
        return res;
      }
      case "ocr-data": {
        const blob = await (await fetch(msg.data)).blob();
        return helperOcr(blob);
      }
      case "ocr-capture":
        return helperOcr(await capture(sender.tab, msg.rect, msg.dpr));
      case "ping":
        try {
          const r = await fetch(HELPER + "/ping", { headers: { "X-Noi-Chu": "1" } });
          return { ok: r.ok };
        } catch {
          return { ok: false };
        }
    }
  })().then(reply, (e) => reply({ error: String(e.message || e) }));
  return true;
});
