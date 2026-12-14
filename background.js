chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === "inject") {
    injectScripts(msg.tabId)
      .then(() => sendResponse({ ok: true }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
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
      .catch(e => sendResponse({ success: false, error: e.message }));
    return true;
  }

  return false;
});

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
  if (!st) throw new Error("PDF 数据丢失，请重新下载");
  pdfStore.delete(tabId);

  const bin = atob(st.chunks.join(""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

  const blob = new Blob([bytes], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);

  try {
    return await new Promise((resolve, reject) => {
      chrome.downloads.download(
        { url, filename: st.filename, saveAs: false },
        (downloadId) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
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
              reject(new Error("下载被中断"));
            }
          }

          chrome.downloads.onChanged.addListener(onChanged);
        }
      );
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}
