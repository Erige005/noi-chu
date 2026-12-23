// Shared by the popup and the options page.

function normalizeDomain(input) {
  let s = input.trim().toLowerCase();
  if (!s) return "";
  if (!/^[a-z]+:\/\//.test(s)) s = "http://" + s;
  try {
    const host = new URL(s).hostname.replace(/^www\./, "");
    return /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(host) || host === "localhost" ? host : "";
  } catch {
    return "";
  }
}

async function getSites() {
  const { sites = [] } = await chrome.storage.sync.get("sites");
  return sites;
}

async function setSites(sites) {
  await chrome.storage.sync.set({ sites: [...new Set(sites)].sort() });
}

function originsFor(domain) {
  return [`*://${domain}/*`, `*://*.${domain}/*`];
}

// Chrome can withhold site access ("On click"). Asking must happen inside the click.
function askAccess(domain) {
  return chrome.permissions.request({ origins: originsFor(domain) });
}

function matchSite(host, sites) {
  return sites.find((d) => host === d || host.endsWith("." + d)) || null;
}
