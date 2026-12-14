chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === "inject") {
    injectScripts(msg.tabId)
      .then(() => sendResponse({ ok: true }))
      .catch(e => sendResponse({ ok: false, error: errText(e) }));
    return true;
  }

  const tabId = sender.tab?.id ?? -1;

  if (msg.action === "pdfStart") {
    pdfStore.set(tabId, { filename: msg.filename, chunks: [], size: msg.size });
    sendResponse({ ok: true });
    return true;
  }

  if (msg.action === "pdfChunk") {
    const st = pdfStore.get(tabId);
    if (st) st.chunks.push(msg.data);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.action === "pdfEnd") {
    handleSave(tabId)
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ success: false, error: errText(e) }));
    return true;
  }

  // 兜底：下载内容脚本在页面内创建的 blob URL（不依赖后台生命周期）
  if (msg.action === "saveUrl") {
    downloadUrl(msg.url, msg.filename)
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ success: false, error: errText(e) }));
    return true;
  }

  // 兜底：向页面主世界注入下载器（同源 blob URL，download 文件名才会生效）
  if (msg.action === "preparePageDownload") {
    installPageDownloader(sender.tab?.id)
      .then(() => sendResponse({ ok: true }))
      .catch(e => sendResponse({ ok: false, error: errText(e) }));
    return true;
  }

  return false;
});

function errText(e) {
  if (!e) return "未知错误";
  if (typeof e === "string") return e || "未知错误";
  return e.message || String(e) || "未知错误";
}

async function injectScripts(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["pdf.js", "content.js"]
  });

  await chrome.scripting.insertCSS({
    target: { tabId },
    files: ["styles.css"]
  });
}

async function installPageDownloader(tabId) {
  if (typeof tabId !== "number" || tabId < 0) {
    throw new Error("无法获取当前标签页");
  }

  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    func: pageDownloader
  });
}

// 在页面主世界运行：接收内容脚本传来的 Blob，创建同源 blob URL 并触发下载。
// 内容脚本（隔离世界）创建的 blob URL 会被浏览器视为跨源，download 文件名不生效，
// 这里改由页面自己创建，文件名才会被采纳。
function pageDownloader() {
  if (window.__fdThesisPageDownloader) return;
  window.__fdThesisPageDownloader = true;

  window.addEventListener("message", (e) => {
    const d = e.data;
    if (!d || d.__fdThesisDownload !== true || !d.blob) return;

    try {
      const url = URL.createObjectURL(d.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = d.filename || "";
      a.rel = "noopener";
      a.style.display = "none";
      (document.body || document.documentElement).appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 120000);

      window.postMessage({ __fdThesisDownloadResult: true, ok: true }, "*");
    } catch (err) {
      window.postMessage(
        {
          __fdThesisDownloadResult: true,
          ok: false,
          error: String((err && err.message) || err)
        },
        "*"
      );
    }
  });
}

const pdfStore = new Map();

async function handleSave(tabId) {
  const st = pdfStore.get(tabId);
  if (!st) throw new Error("PDF 数据丢失（后台已重启），请重新下载");
  pdfStore.delete(tabId);

  let bin;
  try {
    bin = atob(st.chunks.join(""));
  } catch (e) {
    throw new Error("PDF 数据不完整（分块丢失），请重新下载");
  }

  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

  const blob = new Blob([bytes], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);

  try {
    return await downloadUrl(url, st.filename);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}

function downloadUrl(url, filename) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download({ url, filename, saveAs: false }, (downloadId) => {
      const lastErr = chrome.runtime.lastError;
      if (lastErr) {
        reject(new Error(`下载启动失败：${lastErr.message || "浏览器未提供错误信息"}`));
        return;
      }

      if (typeof downloadId !== "number") {
        reject(new Error("下载启动失败：未返回下载 ID"));
        return;
      }

      function onChanged(delta) {
        if (delta.id !== downloadId) return;

        if (delta.state?.current === "complete") {
          chrome.downloads.onChanged.removeListener(onChanged);
          chrome.downloads.show(downloadId);
          resolve({ success: true, downloadId });
        }

        if (delta.state?.current === "interrupted") {
          chrome.downloads.onChanged.removeListener(onChanged);
          const reason = delta.error?.current ? `（${delta.error.current}）` : "";
          reject(new Error(`下载被中断${reason}`));
        }
      }

      chrome.downloads.onChanged.addListener(onChanged);
    });
  });
}
