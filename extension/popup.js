const $host = document.getElementById("host");
const $state = document.getElementById("state");
const $toggle = document.getElementById("toggle");
const $helper = document.getElementById("helper");

async function render() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const host = normalizeDomain(tab?.url?.startsWith("http") ? tab.url : "");
  if (!host) {
    $host.textContent = "Trang này không dùng được";
    $state.textContent = "";
    $toggle.hidden = true;
    return;
  }
  const sites = await getSites();
  const site = matchSite(host, sites);
  const allowed = site && await chrome.permissions.contains({ origins: originsFor(site) });
  $host.textContent = host;
  $toggle.hidden = false;
  if (site && !allowed) {
    $state.textContent = "đang bật, nhưng Chrome chưa cho chạy trên trang này";
    $toggle.textContent = "cho phép";
    $toggle.onclick = async () => {
      if (await askAccess(site)) chrome.tabs.reload(tab.id);
      render();
    };
    return;
  }
  $state.textContent = site ? (site === host ? "đang bật" : `đang bật (theo ${site})`) : "đang tắt";
  $toggle.textContent = site ? "tắt trên trang này" : "bật trên trang này";
  $toggle.onclick = async () => {
    if (site) {
      await setSites(sites.filter((d) => d !== site));
    } else {
      // Ask first, while the click still counts; save the site whatever the answer,
      // since the popup may close while Chrome's prompt is open.
      const asking = askAccess(host);
      await setSites([...sites, host]);
      await asking;
    }
    render();
  };
}

async function checkHelper() {
  const r = await chrome.runtime.sendMessage({ type: "ping" }).catch(() => null);
  $helper.textContent = r?.ok
    ? "helper đang chạy"
    : r?.running
      ? "helper đang chạy nhưng Apple Vision không đọc được chữ. Khởi động lại máy thường hết."
      : "helper chưa chạy. Cài bằng install.sh trong repo.";
}

render();
checkHelper();
