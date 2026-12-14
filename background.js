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

  // ========== 详情页一键下载：任务编排 ==========
  if (msg.action === "autoArm") {
    armJob(msg, sender)
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: errText(e) }));
    return true;
  }

  if (msg.action === "autoUpdateJob") {
    updateJob(msg, sender);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.action === "autoStop") {
    stopJob(sender);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.action === "autoProgress") {
    forwardProgress(msg, sender);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.action === "autoDone") {
    finishJob(msg, sender);
    sendResponse({ ok: true });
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

// ========== 详情页一键下载：后台编排 ==========
// 详情页点击悬浮按钮 → 自动点击站点「查看全文」→ 站点 window.open 新标签页
// → 这里接管该标签页（切回详情页保持前台）、等阅读页就绪后触发下载并回传进度。

const autoJobs = new Map(); // openerTabId -> job
const recentTabs = [];      // 最近创建的标签页（消息与事件可能乱序到达）

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function sendToTab(tabId, msg) {
  if (typeof tabId !== "number" || tabId < 0) return;
  try {
    // 只发给主框架，避免同页 iframe 抢答
    const p = chrome.tabs.sendMessage(tabId, msg, { frameId: 0 });
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch (e) { /* 标签页已关闭或未注入 */ }
}

chrome.tabs.onCreated.addListener(tab => {
  recentTabs.push({ id: tab.id, openerTabId: tab.openerTabId ?? null, time: Date.now() });
  if (recentTabs.length > 20) recentTabs.shift();

  for (const job of autoJobs.values()) {
    if (job.readerTabId != null || job.finished) continue;
    const openedByDetailTab = tab.openerTabId === job.openerTabId;
    const unownedButRecent = tab.openerTabId == null && Date.now() - job.armedAt < 10000;
    if (openedByDetailTab || unownedButRecent) {
      attachReader(job, tab.id);
      break;
    }
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  for (const [key, job] of autoJobs) {
    if (job.readerTabId === tabId && !job.finished) {
      job.finished = true;
      autoJobs.delete(key);
      sendToTab(job.openerTabId, { action: "autoResult", ok: false, error: "阅读页标签被关闭" });
    } else if (key === tabId) {
      // 详情页被关闭：任务作废
      job.finished = true;
      autoJobs.delete(key);
    }
  }
});

async function armJob(msg, sender) {
  const openerTabId = sender.tab?.id;
  if (typeof openerTabId !== "number" || openerTabId < 0) {
    throw new Error("无法获取详情页标签页");
  }

  const job = {
    openerTabId,
    filename: msg.filename || "",
    pending: !!msg.pending,
    readerTabId: null,
    armedAt: Date.now(),
    finished: false,
    cancelled: false
  };
  autoJobs.set(openerTabId, job);

  // 新标签页可能先于本消息创建
  const now = Date.now();
  const exact = [...recentTabs]
    .reverse()
    .find(t => t.openerTabId === openerTabId && now - t.time < 20000);
  const loose = !exact
    ? [...recentTabs].reverse().find(t => t.openerTabId == null && now - t.time < 10000)
    : null;
  const buffered = exact || loose;

  if (buffered) {
    attachReader(job, buffered.id);
  } else {
    waitForReaderTab(job).catch(e => failJob(job, errText(e)));
  }

  return { ok: true };
}

async function waitForReaderTab(job) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (job.readerTabId != null || job.finished || job.cancelled) return;
    await sleep(500);
  }
  if (job.readerTabId == null && !job.finished) {
    throw new Error("未检测到「查看全文」打开的新标签页（可能被浏览器弹窗拦截）");
  }
}

function attachReader(job, tabId) {
  if (job.readerTabId != null || job.finished || job.cancelled) return;
  job.readerTabId = tabId;

  // 阅读页放到后台，焦点还给详情页
  chrome.tabs.update(job.openerTabId, { active: true }).catch(() => {});
  sendToTab(job.openerTabId, {
    action: "autoProgress",
    status: "已打开全文阅读页（后台运行），等待页面就绪...",
    progress: 0
  });

  waitReaderReady(job).catch(e => failJob(job, errText(e)));
}

async function waitReaderReady(job) {
  const deadline = Date.now() + 120000;
  const mainFrameDeadline = Date.now() + 15000;
  let useMainFrame = true;
  let lastError = "阅读页未响应";

  while (Date.now() < deadline) {
    if (job.finished || job.cancelled) return;

    const opts = useMainFrame ? { frameId: 0 } : undefined;
    try {
      const st = opts
        ? await chrome.tabs.sendMessage(job.readerTabId, { action: "getStatus" }, opts)
        : await chrome.tabs.sendMessage(job.readerTabId, { action: "getStatus" });

      if (st && st.isThesisPage && st.fid) {
        const filename = await waitForFilename(job, 15000);
        if (job.finished || job.cancelled) return;
        const payload = {
          action: "autoDownload",
          filename,
          openerTabId: job.openerTabId
        };
        if (opts) await chrome.tabs.sendMessage(job.readerTabId, payload, opts);
        else await chrome.tabs.sendMessage(job.readerTabId, payload);
        return;
      }
      lastError = st && st.isThesisPage === false ? "阅读页尚未识别为论文页" : "阅读页尚未就绪";
    } catch (e) {
      const text = errText(e);
      lastError = /Could not establish connection|Receiving end does not exist/i.test(text)
        ? "扩展脚本未注入该阅读页（域名可能不在权限范围内）"
        : text;
    }

    // 主框架迟迟未识别为论文页时，放宽到全部框架（阅读器可能嵌在 iframe 中）
    if (useMainFrame && Date.now() > mainFrameDeadline) useMainFrame = false;
    await sleep(1000);
  }

  throw new Error(`阅读页未就绪：${lastError}`);
}

async function waitForFilename(job, timeout) {
  const deadline = Date.now() + timeout;
  while (job.pending && Date.now() < deadline) {
    await sleep(300);
  }
  return job.filename || "";
}

function updateJob(msg, sender) {
  const job = autoJobs.get(sender.tab?.id ?? -1);
  if (!job) return;
  if (msg.filename) job.filename = msg.filename;
  job.pending = false;
}

function stopJob(sender) {
  const job = autoJobs.get(sender.tab?.id ?? -1);
  if (!job) return;
  job.cancelled = true;
  job.finished = true;
  autoJobs.delete(job.openerTabId);

  if (job.readerTabId != null) {
    // 停止指令广播到该标签页的所有框架（下载可能跑在 iframe 中）
    try {
      const p = chrome.tabs.sendMessage(job.readerTabId, { action: "stopDownload" });
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (e) { /* ignore */ }
  }
  sendToTab(job.openerTabId, { action: "autoResult", ok: false, stopped: true, error: "已停止" });
}

function findOpenerByReader(readerTabId) {
  for (const job of autoJobs.values()) {
    if (job.readerTabId === readerTabId) return job.openerTabId;
  }
  return null;
}

function forwardProgress(msg, sender) {
  const openerTabId = msg.openerTabId ?? findOpenerByReader(sender.tab?.id);
  if (typeof openerTabId !== "number") return;
  sendToTab(openerTabId, {
    action: "autoProgress",
    status: msg.status,
    info: msg.info,
    progress: msg.progress
  });
}

function finishJob(msg, sender) {
  const readerTabId = sender.tab?.id;
  const openerTabId = msg.openerTabId ?? findOpenerByReader(readerTabId);

  for (const [key, job] of autoJobs) {
    if (job.readerTabId === readerTabId) {
      job.finished = true;
      autoJobs.delete(key);
    }
  }

  if (typeof openerTabId === "number") {
    sendToTab(openerTabId, {
      action: "autoResult",
      ok: !!msg.ok,
      filename: msg.filename,
      error: msg.error,
      stopped: !!msg.stopped
    });
  }

  if (msg.ok && typeof readerTabId === "number") {
    setTimeout(() => {
      try {
        const p = chrome.tabs.remove(readerTabId);
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch (e) { /* ignore */ }
    }, 1500);
  }
}

function failJob(job, error) {
  if (job.finished) return;
  job.finished = true;
  autoJobs.delete(job.openerTabId);
  sendToTab(job.openerTabId, { action: "autoResult", ok: false, error });
}
