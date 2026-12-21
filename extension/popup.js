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
  $host.textContent = host;
  $state.textContent = site ? (site === host ? "đang bật" : `đang bật (theo ${site})`) : "đang tắt";
  $toggle.hidden = false;
  $toggle.textContent = site ? "tắt trên trang này" : "bật trên trang này";
  $toggle.onclick = async () => {
    await setSites(site ? sites.filter((d) => d !== site) : [...sites, host]);
    render();
  };
}

async function checkHelper() {
  const r = await chrome.runtime.sendMessage({ type: "ping" }).catch(() => null);
  $helper.textContent = r?.ok
    ? "helper đang chạy"
    : "helper chưa chạy. Cài bằng install.sh trong repo.";
}

render();
checkHelper();
