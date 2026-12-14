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
