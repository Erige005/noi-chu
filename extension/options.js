const $list = document.getElementById("list");
const $domain = document.getElementById("domain");
const $error = document.getElementById("error");

async function render() {
  const sites = await getSites();
  $list.replaceChildren(...sites.map((d) => {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = d;
    const del = document.createElement("button");
    del.textContent = "xoá";
    del.onclick = async () => setSites((await getSites()).filter((x) => x !== d));
    li.append(name, del);
    return li;
  }));
  if (!sites.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "Chưa có trang nào.";
    $list.append(li);
  }
}

document.getElementById("add").addEventListener("submit", async (e) => {
  e.preventDefault();
  const d = normalizeDomain($domain.value);
  if (!d) {
    $error.textContent = "Tên miền không hợp lệ.";
    return;
  }
  const asking = askAccess(d);
  $error.textContent = "";
  $domain.value = "";
  await setSites([...(await getSites()), d]);
  await asking;
});

chrome.storage.onChanged.addListener((changes, area) => { if (area === "sync" && changes.sites) render(); });
render();
