(function () {
  "use strict";

  if (window.__FUDAN_THESIS_DL_LOADED__) return;
  window.__FUDAN_THESIS_DL_LOADED__ = true;

  const LOG_PREFIX = "[Fudan-Thesis-Download]";
  const log = (...args) => console.log(LOG_PREFIX, ...args);
  const warn = (...args) => console.warn(LOG_PREFIX, ...args);
  const err = (...args) => console.error(LOG_PREFIX, ...args);

  // ========== 自动模式（详情页一键触发，阅读页在后台标签中运行） ==========
  let autoMode = false;
  let autoOpenerTabId = null;
  let currentAutoFilename = "";

  function sendBg(msg) {
    try {
      const p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.catch === "function") p.catch(() => {});
      return p;
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function reportAuto(patch) {
    if (!autoMode) return;
    sendBg({ action: "autoProgress", openerTabId: autoOpenerTabId, ...patch });
  }

  // ========== jumpServlet 地址捕获（复旦为 /read/jumpServlet，兼容任意前缀/VPN） ==========
  let capturedJumpUrl = null;

  function captureJumpUrl(raw) {
    try {
      const u = new URL(raw, location.href);
      if (u.pathname.includes("jumpServlet") && u.searchParams.get("fid")) {
        capturedJumpUrl = u.href;
      }
    } catch (e) { /* ignore */ }
  }

  const _xo = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    captureJumpUrl(url);
    return _xo.call(this, method, url, ...rest);
  };
  const _fo = window.fetch;
  window.fetch = function (input, ...rest) {
    if (typeof input === "string") captureJumpUrl(input);
    else if (input && input.url) captureJumpUrl(input.url);
    return _fo.call(this, input, ...rest);
  };

  // ========== 并行限流器 ==========
  class ParallelRateLimiter {
    constructor(maxParallel) {
      this.queue = [];
      this.running = 0;
      this.maxParallel = maxParallel;
    }

    add(fn) {
      return new Promise((resolve, reject) => {
        const wrapped = async () => {
          this.running++;
          try {
            resolve(await fn());
          } catch (e) {
            reject(e);
          } finally {
            this.running--;
            this._next();
          }
        };
        if (this.running < this.maxParallel) {
          wrapped();
        } else {
          this.queue.push(wrapped);
        }
      });
    }

    _next() {
      if (this.queue.length > 0 && this.running < this.maxParallel) {
        this.queue.shift()();
      }
    }
  }

  // ========== 指数退避重试 ==========
  async function retry(fn, maxAttempts = 5, baseDelay = 1000) {
    let attempt = 0;
    while (true) {
      try {
        return await fn();
      } catch (error) {
        if (error && error.__stop__) throw error;
        attempt++;
        if (attempt >= maxAttempts) {
          err(`重试 ${maxAttempts} 次后仍失败:`, error);
          throw error;
        }
        const delay = baseDelay * Math.pow(2, attempt) + Math.random() * 1000;
        warn(`第 ${attempt} 次尝试失败（${error && error.message}），${Math.round(delay)}ms 后重试...`);
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }

  // ========== 页面检测 ==========
  function detectThesisPage() {
    const url = location.href;
    return url.includes("pdfindex") ||
      url.includes("jumpServlet") ||
      /[?&]fid=[0-9a-fA-F]{8,}/.test(url) ||
      (!!document.querySelector("#fid") && !!document.querySelector("#totalPages")) ||
      !!document.querySelector(".fwr_page_box");
  }

  // ========== 详情页检测（thesis.fudan.edu.cn/detail?keyid=…） ==========
  function isDetailPage() {
    const host = location.hostname.toLowerCase();
    if (!/(\.|^)fudan\.edu\.cn$/.test(host) && host !== "175.186.248.53") return false;
    const path = location.pathname.replace(/\/+$/, "");
    if (!/\/detail$/i.test(path)) return false;
    const q = new URLSearchParams(location.search);
    return q.has("keyid") || q.has("learnid");
  }

  function cleanText(s) {
    return String(s || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  }

  function extractYear(s) {
    const m = String(s || "").match(/(19|20)\d{2}/);
    return m ? m[0] : "";
  }

  // ========== 详情页可用于命名的字段 ==========
  const NAME_FIELDS = [
    { key: "year", label: "答辩年份" },
    { key: "author", label: "作者" },
    { key: "studentType", label: "学生类型" },
    { key: "degree", label: "学位" },
    { key: "advisor", label: "导师姓名" },
    { key: "titleCn", label: "中文题目" },
    { key: "unit", label: "培养单位" },
    { key: "dept", label: "院系" },
    { key: "major", label: "专业" },
    { key: "titleEn", label: "外文题目" },
    { key: "studentId", label: "学号" }
  ];
  const DEFAULT_PATTERN = ["year", "advisor", "titleCn"];
  const PATTERN_STORAGE_KEY = "fdThesisNamePattern";

  // 字段匹配：先用中文标签匹配，再用 fieldname 兜底；数组顺序即优先级
  const FIELD_MATCHERS = [
    {
      key: "titleEn",
      match: (label, name) =>
        (/外文|英文/.test(label) && /题名|题目|标题/.test(label)) ||
        /^(entitle|titleen|foreigntitle|engtitle|en_title)$/i.test(name)
    },
    {
      key: "titleCn",
      match: (label, name) =>
        (!/外文|英文/.test(label) && /题名|题目|标题/.test(label)) ||
        /^(title|doctitle|cname)$/i.test(name)
    },
    {
      key: "studentId",
      match: (label, name) => /学号/.test(label) || /^(xh|studentid|studentno|stuid)$/i.test(name)
    },
    {
      key: "advisor",
      match: (label, name) =>
        /导师|指导教师/.test(label) || /^(teacher|teachername|advisor|tutor)$/i.test(name)
    },
    {
      key: "author",
      match: (label, name) =>
        (/作者|姓名/.test(label) && !/导师/.test(label)) ||
        /^(author|writer|xm)$/i.test(name)
    },
    {
      key: "studentType",
      match: (label, name) =>
        /学生类型|学生类别|培养类型|学习形式/.test(label) || /^(stutype|studenttype)$/i.test(name)
    },
    {
      key: "degree",
      match: (label, name) =>
        (/学位/.test(label) && !/日期|时间/.test(label)) || /^(degree|xw|xwmc)$/i.test(name)
    },
    {
      key: "unit",
      match: (label, name) => /培养单位|培养机构/.test(label) || /^(unit|unitname|pyunit)$/i.test(name)
    },
    {
      key: "dept",
      match: (label, name) =>
        /院系|学院|系所|二级单位/.test(label) || /^(dept|department|college|faculty)$/i.test(name)
    },
    {
      key: "major",
      match: (label, name) => /专业/.test(label) || /^(major|specialty|zy|zname)$/i.test(name)
    },
    { key: "defenseDate", match: label => /答辩/.test(label) }
  ];

  function normalizeListValue(v) {
    return v.replace(/[;；,，、/\\|\s]+/g, "、").replace(/^、+|、+$/g, "").trim();
  }

  // pairs: [{ label, fieldname, value }] → 各字段取值
  function extractFields(pairs) {
    const fields = { defenseDate: "" };
    NAME_FIELDS.forEach(f => { fields[f.key] = ""; });

    for (const p of pairs) {
      const label = cleanText(p.label || "");
      const name = String(p.fieldname || "");
      let value = p.value;
      if (Array.isArray(value)) value = value.join("；");
      value = cleanText(String(value ?? "").replace(/<[^>]*>/g, " "));
      if (!value) continue;

      for (const m of FIELD_MATCHERS) {
        if (fields[m.key]) continue;
        if (!m.match(label, name)) continue;
        fields[m.key] = m.key === "author" || m.key === "advisor"
          ? normalizeListValue(value)
          : value;
        break;
      }
    }

    if (!fields.defenseDate) {
      const g = pairs.find(p => /授予日期|授予时间/.test(cleanText(p.label || "")));
      if (g) {
        let value = g.value;
        if (Array.isArray(value)) value = value.join("；");
        fields.defenseDate = cleanText(String(value ?? "").replace(/<[^>]*>/g, " "));
      }
    }

    fields.year = extractYear(fields.defenseDate);
    return fields;
  }

  // 从详情页已渲染的 DOM 中读取字段
  function extractFieldsFromDOM() {
    const pairs = [];

    const titleEl = document.querySelector(
      ".search-detail-page .title-box .title, .search-detail-page .title"
    );
    if (titleEl) pairs.push({ label: "题名", fieldname: "title", value: titleEl.textContent });

    document.querySelectorAll(".paper-detail-list > li").forEach(li => {
      const label = cleanText(li.querySelector("label")?.textContent || "")
        .replace(/[：:]+$/, "")
        .trim();
      const value = cleanText(li.querySelector(".text")?.textContent || "");
      if (label && value) pairs.push({ label, fieldname: "", value });
    });

    return extractFields(pairs);
  }

  // 兜底：直接调用站点详情接口（/md/papersearch/keySearch）补全字段
  async function fetchDetailFields() {
    const keyid = new URLSearchParams(location.search).get("keyid");
    if (!keyid) return null;

    const res = await fetch(`/md/papersearch/keySearch?keyid=${encodeURIComponent(keyid)}`, {
      method: "POST",
      credentials: "include",
      headers: { Accept: "application/json" }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (!json || json.code !== 200 || !json.data) return null;

    const data = json.data;
    const pairs = [];
    if (data.doctitle) pairs.push({ label: "题名", fieldname: "title", value: data.doctitle });
    (Array.isArray(data.fieldBeans) ? data.fieldBeans : []).forEach(f => {
      pairs.push({
        label: f.fielddesc || f.fieldname || "",
        fieldname: f.fieldname || "",
        value: f.value
      });
    });

    return extractFields(pairs);
  }

  // 文件名：按已选字段顺序拼接，各段之间用 - 连接，缺失字段跳过
  function buildAutoFilename(fields, pattern) {
    const keys = Array.isArray(pattern) && pattern.length ? pattern : DEFAULT_PATTERN;
    const parts = keys.map(k => (fields[k] || "").trim()).filter(Boolean);

    let name = parts.join("-")
      .replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_")
      .replace(/\s+/g, " ")
      .replace(/^[.\s]+/, "")
      .replace(/[.\s]+$/, "")
      .trim();

    if (!name) name = `Fudan-Thesis-${Date.now()}`;
    if (name.length > 180) name = name.slice(0, 180);
    return name + ".pdf";
  }

  // ========== 命名方式（字段组合）持久化 ==========
  function sanitizePattern(list) {
    const valid = new Set(NAME_FIELDS.map(f => f.key));
    const out = [];
    (Array.isArray(list) ? list : []).forEach(k => {
      if (valid.has(k) && !out.includes(k)) out.push(k);
    });
    return out.length ? out : DEFAULT_PATTERN.slice();
  }

  let currentPattern = DEFAULT_PATTERN.slice();
  let currentFields = {};
  let patternLoaded = false;

  function loadPattern() {
    return new Promise(resolve => {
      const fallback = () => {
        try {
          const raw = window.localStorage.getItem(PATTERN_STORAGE_KEY);
          resolve(sanitizePattern(raw ? JSON.parse(raw) : null));
        } catch (e) {
          resolve(DEFAULT_PATTERN.slice());
        }
      };

      try {
        if (chrome.storage && chrome.storage.local) {
          chrome.storage.local.get([PATTERN_STORAGE_KEY], res => {
            if (chrome.runtime.lastError) {
              fallback();
              return;
            }
            resolve(sanitizePattern(res && res[PATTERN_STORAGE_KEY]));
          });
          return;
        }
      } catch (e) { /* ignore */ }

      fallback();
    });
  }

  function savePattern(pattern) {
    currentPattern = sanitizePattern(pattern);
    try {
      if (chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ [PATTERN_STORAGE_KEY]: currentPattern });
      }
    } catch (e) { /* ignore */ }
    try {
      window.localStorage.setItem(PATTERN_STORAGE_KEY, JSON.stringify(currentPattern));
    } catch (e) { /* ignore */ }
    return currentPattern;
  }

  async function ensurePattern() {
    if (!patternLoaded) {
      currentPattern = await loadPattern();
      patternLoaded = true;
    }
    return currentPattern;
  }

  function fieldLabel(key) {
    const f = NAME_FIELDS.find(x => x.key === key);
    return f ? f.label : key;
  }

  // ========== 参数提取 ==========
  function getThesisParams() {
    let fid = null;
    let totalPage = 0;

    const fidEl = document.querySelector("#fid");
    if (fidEl) fid = fidEl.value;
    if (!fid) {
      const match = location.href.match(/[?&]fid=([^&]+)/);
      if (match) fid = match[1];
    }
    if (!fid && capturedJumpUrl) {
      try {
        fid = new URL(capturedJumpUrl, location.href).searchParams.get("fid");
      } catch (e) { /* ignore */ }
    }

    const totalPagesEl = document.querySelector("#totalPages");
    if (totalPagesEl) {
      const text = totalPagesEl.textContent || totalPagesEl.innerText || "";
      const match = text.match(/(\d+)\s*[^0-9]*$/);
      if (match) totalPage = parseInt(match[1], 10);
    }

    return { fid, totalPage };
  }

  // ========== VPN URL 处理 ==========
  function isVPN() {
    return /webvpn|pacvpn|wpn\.|(^|\.)vpn/.test(location.hostname);
  }

  function processVPNUrl(imageUrl) {
    const baseVPN = location.href.split("pdfindex")[0];
    for (const marker of ["pdfboxServlet", "jumpServlet"]) {
      const tail = imageUrl.split(marker)[1];
      if (tail) {
        let processed = `${baseVPN}${marker}${tail}`;
        if (!processed.includes("vpn=1")) {
          processed += (processed.includes("?") ? "&" : "?") + "vpn=1";
        }
        return processed;
      }
    }
    try {
      const u = new URL(imageUrl, location.href);
      const seg = u.pathname.split("/").pop();
      let processed = `${baseVPN}${seg}${u.search}`;
      if (!processed.includes("vpn=1")) {
        processed += (processed.includes("?") ? "&" : "?") + "vpn=1";
      }
      return processed;
    } catch (e) {
      return imageUrl;
    }
  }

  // ========== jumpServlet 地址构建 ==========
  function buildJumpUrl(fid) {
    const enc = encodeURIComponent(fid);
    if (capturedJumpUrl) {
      try {
        const u = new URL(capturedJumpUrl, location.href);
        u.searchParams.set("fid", fid);
        return u.href;
      } catch (e) { /* ignore */ }
    }
    const href = location.href;
    if (href.includes("pdfindex")) {
      return `${href.split("pdfindex")[0]}jumpServlet?fid=${enc}`;
    }
    const dir = location.pathname.replace(/[^/]*$/, "");
    return `${location.origin}${dir}jumpServlet?fid=${enc}`;
  }

  // ========== 论文标题提取 ==========
  function extractThesisTitle() {
    const genericTitles = ["首页", "论文阅读", "在线阅读", "pdfindex", "index", ""];

    const titleSelectors = [
      ".thesis-title", ".doc-title", ".paper-title", ".article-title",
      "#title", "#docTitle", "#paperTitle", "#articleTitle",
      ".toolbar-title", ".header-title", ".viewer-title",
      ".fwr_title", "#fwr_title", "h1", "h2"
    ];
    for (const sel of titleSelectors) {
      const el = document.querySelector(sel);
      if (el) {
        const text = el.textContent.trim();
        if (text && !genericTitles.includes(text) && text.length > 2 && text.length < 200) {
          log("标题来源: DOM 元素", sel, "->", text);
          return text;
        }
      }
    }

    const docTitle = document.title.trim();
    if (docTitle && !genericTitles.includes(docTitle) && docTitle.length > 2) {
      log("标题来源: document.title ->", docTitle);
      return docTitle;
    }

    try {
      const openerTitle = window.opener?.document?.title?.trim();
      if (openerTitle && !genericTitles.includes(openerTitle) && openerTitle.length > 2) {
        log("标题来源: opener.document.title ->", openerTitle);
        return openerTitle;
      }
    } catch (e) { /* 跨域限制 */ }

    const urlParams = new URLSearchParams(location.search);
    for (const key of ["title", "name", "t", "docName"]) {
      const val = urlParams.get(key);
      if (val && val.length > 2) {
        log("标题来源: URL 参数", key, "->", val);
        return decodeURIComponent(val);
      }
    }

    const { fid } = getThesisParams();
    const fallback = fid ? `Fudan-Thesis-${fid}` : `Fudan-Thesis-${Date.now()}`;
    log("标题来源: 兜底 ->", fallback);
    return fallback;
  }

  // ========== 页内 UI ==========
  let ui = null;
  let filenameEdited = false;
  let stopped = false;

  function createFloatingUI() {
    const existing = document.getElementById("fd-thesis-dl-panel");
    if (existing) existing.remove();

    const panel = document.createElement("div");
    panel.id = "fd-thesis-dl-panel";
    panel.innerHTML = `
      <div class="fd-dl-header">
        <span class="fd-dl-title">复旦论文下载</span>
        <button class="fd-dl-close" title="关闭">&times;</button>
      </div>
      <div class="fd-dl-body">
        <div class="fd-dl-info" id="fd-dl-info"></div>
        <input class="fd-dl-filename" id="fd-dl-filename" placeholder="文件名（可修改）" spellcheck="false">
        <div class="fd-dl-status" id="fd-dl-status">就绪</div>
        <div class="fd-dl-progress-bar">
          <div class="fd-dl-progress-fill" id="fd-dl-progress-fill"></div>
        </div>
        <div class="fd-dl-actions">
          <button class="fd-dl-btn" id="fd-dl-start">开始下载</button>
          <button class="fd-dl-btn-stop" id="fd-dl-stop" disabled>停止</button>
        </div>
      </div>
    `;
    document.body.appendChild(panel);

    panel.querySelector(".fd-dl-close").addEventListener("click", () => {
      panel.style.display = "none";
    });

    const startBtn = panel.querySelector("#fd-dl-start");
    const stopBtn = panel.querySelector("#fd-dl-stop");
    const filenameInput = panel.querySelector("#fd-dl-filename");

    filenameInput.addEventListener("input", () => { filenameEdited = true; });
    startBtn.addEventListener("click", () => startDownload());
    stopBtn.addEventListener("click", () => {
      stopped = true;
      stopBtn.disabled = true;
    });

    return {
      panel,
      setStatus(text) {
        document.getElementById("fd-dl-status").textContent = text;
        reportAuto({ status: text });
      },
      setProgress(pct) {
        document.getElementById("fd-dl-progress-fill").style.width = pct + "%";
        reportAuto({ progress: pct });
      },
      setInfo(text) {
        document.getElementById("fd-dl-info").textContent = text;
        reportAuto({ info: text });
      },
      setFilename(text) {
        if (!filenameEdited) document.getElementById("fd-dl-filename").value = text;
      },
      forceFilename(text) {
        filenameEdited = true;
        document.getElementById("fd-dl-filename").value = String(text || "").replace(/\.pdf$/i, "");
      },
      getFilename() { return document.getElementById("fd-dl-filename").value.trim(); },
      setButtonEnabled(enabled) {
        startBtn.disabled = !enabled;
        startBtn.textContent = enabled ? "开始下载" : "下载中...";
      },
      setStopEnabled(enabled) { stopBtn.disabled = !enabled; },
      setButtonCompleted() {
        startBtn.disabled = true;
        startBtn.textContent = "✓ 下载完成";
        startBtn.classList.add("fd-dl-btn-done");
      }
    };
  }

  function createDownloadButton() {
    const btnList = document.querySelector("#btnList");
    const thumbtab = document.querySelector("#thumbtab");
    if (btnList && thumbtab) {
      try {
        const btn = thumbtab.cloneNode(true);
        btn.innerHTML = `
          <div class="panel-bg" style="background: url('data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22%23333%22><path d=%22M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z%22/></svg>') center center / 20px no-repeat;"></div>
          <span class="panel-name">下载</span>
        `;
        btnList.appendChild(btn);
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          showPanel();
        });
        log("侧边栏下载按钮已添加");
        return true;
      } catch (e) {
        warn("添加侧边栏按钮失败:", e);
      }
    }
    return false;
  }

  function createFloatingButton() {
    const btn = document.createElement("div");
    btn.id = "fd-thesis-dl-fab";
    btn.innerHTML = `<svg viewBox="0 0 24 24" width="28" height="28" fill="white"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>`;
    btn.title = "下载论文 PDF";
    btn.addEventListener("click", showPanel);
    document.body.appendChild(btn);
    log("悬浮下载按钮已添加");
  }

  function showPanel() {
    if (!ui) ui = createFloatingUI();
    ui.panel.style.display = "block";

    const { fid, totalPage } = getThesisParams();
    if (fid) {
      ui.setInfo(`论文 ID: ${fid}${totalPage > 0 ? ` | 共 ${totalPage} 页` : ""}`);
      ui.setStatus("就绪，点击开始下载");
      ui.setFilename(extractThesisTitle());
    } else {
      ui.setInfo("⚠ 未检测到论文参数，请确认当前页面是论文阅读页");
      ui.setStatus("无法识别");
    }
  }

  // ========== 下载流程 ==========
  const limiter = new ParallelRateLimiter(3);

  function checkStop() {
    if (stopped) {
      const e = new Error("已停止");
      e.__stop__ = true;
      throw e;
    }
  }

  async function startDownload(opts = {}) {
    if (!ui) ui = createFloatingUI();

    const { fid, totalPage } = getThesisParams();

    if (!fid) {
      ui.setStatus("错误：无法获取论文参数");
      if (!autoMode) alert("无法获取论文参数 (fid)。\n请确认当前页面是论文在线阅读页。");
      return { ok: false, error: "无法获取论文参数 (fid)" };
    }

    if (opts.filename) ui.forceFilename(opts.filename);

    stopped = false;
    ui.setButtonEnabled(false);
    ui.setStopEnabled(true);
    log(`开始下载: fid=${fid}, totalPage=${totalPage}`);

    let filename = "";
    try {
      ui.setStatus("解析图片链接...");
      const urls = await fetchImageUrls(fid, totalPage);
      refineFilename(urls[0]);

      ui.setStatus("下载页面图片...");
      const pages = await downloadImages(urls);

      checkStop();
      ui.setStatus("生成 PDF...");
      ui.setInfo("正在拼接 PDF...");
      ui.setProgress(95);
      const pdfBytes = buildPdf(pages);

      const rawName = ui.getFilename() || `Fudan-Thesis-${fid}`;
      const safeName = rawName.replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_").trim() || `Fudan-Thesis-${fid}`;
      filename = safeName.endsWith(".pdf") ? safeName : safeName + ".pdf";

      ui.setInfo("正在保存: " + filename);
      const response = await savePdf(pdfBytes, filename);
      if (response?.success) {
        ui.setStatus("下载完成！");
        ui.setProgress(100);
        ui.setInfo(
          response.via === "anchor" || response.via === "page"
            ? filename + "  — 已在浏览器下载列表中"
            : filename + "  — 已在文件管理器中显示"
        );
        ui.setButtonCompleted();
        log("PDF 已保存", response.via || "downloads");
        return { ok: true, filename, via: response.via || "downloads" };
      } else {
        throw new Error(response?.error || "保存失败");
      }
    } catch (error) {
      if (error && error.__stop__) {
        ui.setStatus("已停止");
        ui.setInfo("");
        ui.setButtonEnabled(true);
        return { ok: false, stopped: true, error: "已停止" };
      }
      err("下载失败:", error);
      ui.setStatus("下载失败: " + error.message);
      if (!autoMode) alert("下载过程中出错：\n" + error.message);
      ui.setButtonEnabled(true);
      return { ok: false, filename, error: error.message || String(error) };
    } finally {
      ui.setStopEnabled(false);
    }
  }

  function refineFilename(firstUrl) {
    if (!firstUrl) return;
    const m = firstUrl.match(/[?&]pdfname=([^&]+)/);
    if (m) {
      const name = decodeURIComponent(m[1]).split(".")[0];
      if (name) ui.setFilename(name);
    }
  }

  async function fetchImageUrls(fid, totalPage) {
    const baseUrl = buildJumpUrl(fid);
    const map = new Map();
    const sep = baseUrl.includes("?") ? "&" : "?";

    if (totalPage > 0) {
      const tasks = [];
      let finished = 0;

      for (let page = 0; page < totalPage; page += 2) {
        tasks.push(() => retry(async () => {
          checkStop();
          const res = await fetch(`${baseUrl}${sep}page=${page}`);
          if (!res.ok) throw new Error(`HTTP ${res.status} (page=${page})`);
          const json = await res.json();
          finished += 2;
          ui.setProgress(Math.min(50, Math.round(finished / totalPage * 50)));
          ui.setInfo(`解析链接: ${Math.min(finished, totalPage)}/${totalPage}`);
          return json.list || [];
        }));
      }

      const results = await Promise.all(tasks.map(t => limiter.add(t)));
      for (const item of results.flat()) map.set(String(item.id), item.src);

      const missing = [];
      for (let i = 1; i <= totalPage; i++) {
        if (!map.has(String(i))) missing.push(i);
      }
      if (missing.length) warn(`部分页面缺失: ${missing.join(",")}`);
    } else {
      // 兜底：逐批增量拉取（与命令行脚本一致）
      let pageIdx = 0;
      while (true) {
        checkStop();
        const res = await retry(async () => {
          const r = await fetch(`${baseUrl}${sep}page=${pageIdx}`);
          if (!r.ok) throw new Error(`HTTP ${r.status} (page=${pageIdx})`);
          return r;
        });
        const text = await res.text();
        if (!text) break;
        let data;
        try {
          data = JSON.parse(text);
        } catch (e) {
          break;
        }
        let done = true;
        for (const item of data.list || []) {
          if (!map.has(String(item.id))) {
            map.set(String(item.id), item.src);
            done = false;
          }
        }
        pageIdx = map.size;
        ui.setProgress(Math.min(50, map.size * 2));
        ui.setInfo(`解析链接: ${map.size} 页`);
        if (done) break;
      }
    }

    const sorted = [...map.entries()]
      .sort((a, b) => parseInt(a[0], 10) - parseInt(b[0], 10))
      .map(entry => entry[1]);

    if (sorted.length === 0) {
      throw new Error("未获取到任何页面，请确认已登录且 fid 正确");
    }
    log(`已解析 ${sorted.length} 个图片链接`);
    return sorted;
  }

  // ========== 去除图片链接中的 watermark 参数（下载无水印页面） ==========
  function stripWatermark(imageUrl) {
    if (!imageUrl) return imageUrl;
    try {
      const u = new URL(imageUrl, location.href);
      const keys = [...u.searchParams.keys()].filter(k => k.toLowerCase() === "watermark");
      if (!keys.length) return imageUrl;
      keys.forEach(k => u.searchParams.delete(k));
      return u.href;
    } catch (e) {
      // URL 解析失败时按字符串兜底处理
      return imageUrl
        .replace(/([?&])watermark=[^&]*&?/gi, (m, sep) => (m.endsWith("&") ? sep : ""))
        .replace(/[?&]$/, "");
    }
  }

  async function downloadImages(urls) {
    let finished = 0;
    const total = urls.length;

    let stripped = 0;
    const targets = urls.map(url => {
      let fetchUrl = stripWatermark(url);
      if (fetchUrl !== url) stripped++;
      if (isVPN()) fetchUrl = stripWatermark(processVPNUrl(fetchUrl));
      return fetchUrl;
    });
    log(`已去除 watermark 参数: ${stripped}/${total} 个链接`);
    if (total > 0) log("示例图片链接:", urls[0], "->", targets[0]);

    const tasks = targets.map(fetchUrl => () => retry(async () => {
      checkStop();

      const res = await fetch(fetchUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status} 获取页面图片`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const page = await toPdfPage(bytes);

      finished++;
      ui.setProgress(50 + Math.round(finished / total * 40));
      ui.setInfo(`下载页面: ${finished}/${total}`);
      return page;
    }));

    return Promise.all(tasks.map(t => limiter.add(t)));
  }

  // ========== PDF 保存（分块传给 background，避免消息体积限制） ==========
  function bytesToB64(bytes) {
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  // 首选：分块交给 background 用 chrome.downloads 保存（避免消息体积限制）
  async function saveViaBackground(pdfBytes, filename) {
    const CHUNK = 1024 * 1024;
    await chrome.runtime.sendMessage({ action: "pdfStart", filename, size: pdfBytes.length });
    for (let i = 0; i < pdfBytes.length; i += CHUNK) {
      const chunk = pdfBytes.subarray(i, Math.min(i + CHUNK, pdfBytes.length));
      await chrome.runtime.sendMessage({ action: "pdfChunk", data: bytesToB64(chunk) });
    }
    return await chrome.runtime.sendMessage({ action: "pdfEnd" });
  }

  // 兜底 1：把页面内创建的 blob URL 交给 background 下载（不依赖后台生命周期）
  async function saveViaBlobUrl(url, filename) {
    return await chrome.runtime.sendMessage({ action: "saveUrl", url, filename });
  }

  // 兜底 2：在页面内用 <a download> 直接触发浏览器下载
  function saveViaAnchor(url, filename) {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // 兜底 3：把 Blob 交给页面主世界，由页面创建同源 blob URL 后触发下载。
  // 隔离世界创建的 blob URL 会被浏览器视为跨源，download 文件名不生效（退化为 UUID），
  // 因此优先走这里保住论文标题文件名。
  async function saveViaPage(blob, filename) {
    const prep = await chrome.runtime.sendMessage({ action: "preparePageDownload" });
    if (!prep?.ok) throw new Error(prep?.error || "无法注入页面下载脚本");

    return await new Promise((resolve, reject) => {
      function onMessage(e) {
        const d = e.data;
        if (!d || d.__fdThesisDownloadResult !== true) return;
        window.removeEventListener("message", onMessage);
        clearTimeout(timer);
        if (d.ok) resolve({ success: true, via: "page" });
        else reject(new Error(d.error || "页面下载失败"));
      }

      const timer = setTimeout(() => {
        window.removeEventListener("message", onMessage);
        reject(new Error("页面下载超时"));
      }, 15000);

      window.addEventListener("message", onMessage);
      window.postMessage({ __fdThesisDownload: true, blob, filename }, "*");
    });
  }

  async function savePdf(pdfBytes, filename) {
    const errors = [];

    try {
      const res = await saveViaBackground(pdfBytes, filename);
      if (res?.success) return res;
      errors.push(`后台保存：${res?.error || "未返回成功结果"}`);
    } catch (e) {
      errors.push(`后台保存：${e && e.message ? e.message : String(e)}`);
    }

    const blob = new Blob([pdfBytes], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    try {
      try {
        const res = await saveViaBlobUrl(url, filename);
        if (res?.success) return res;
        errors.push(`页面 Blob 保存：${res?.error || "未返回成功结果"}`);
      } catch (e) {
        errors.push(`页面 Blob 保存：${e && e.message ? e.message : String(e)}`);
      }

      try {
        return await saveViaPage(blob, filename);
      } catch (e) {
        errors.push(`页面主世界下载：${e && e.message ? e.message : String(e)}`);
      }

      // 最后兜底：内容脚本内直接点击 <a download>（文件名可能退化为 blob UUID）
      try {
        saveViaAnchor(url, filename);
        return { success: true, via: "anchor" };
      } catch (e) {
        errors.push(`页面内下载：${e && e.message ? e.message : String(e)}`);
      }
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 120000);
    }

    return { success: false, error: errors.join("；") };
  }

  // ========== 阅读体验优化：图片加载失败自动重试 + 预加载 ==========
  function optimizeImgLoading() {
    const observer = new MutationObserver(mutations => {
      for (const mutation of mutations) {
        if (mutation.type !== "childList") continue;
        mutation.addedNodes.forEach(node => {
          if (node.nodeName !== "IMG") return;
          if (!node.parentElement?.classList.contains("loadingBg")) return;

          node.addEventListener("load", function () {
            if (this.naturalWidth > this.naturalHeight) {
              this.style.height = "min(100%, 90vw / 1.414)";
              this.style.width = "auto";
            }
          });

          const originalSrc = node.src;
          if (originalSrc) {
            node.setAttribute("data-original-src", originalSrc);
            setTimeout(() => retryImageLoad(node), 1500);
          }
        });
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });
    setupPreloading();
  }

  function retryImageLoad(img, attempt = 0) {
    const maxRetries = 8;
    if (img.complete && img.naturalWidth > 0) return;
    if (attempt >= maxRetries) {
      err(`图片加载失败（已重试 ${maxRetries} 次）: ${img.id}`);
      return;
    }

    const delay = 1000 * Math.pow(2, attempt) + Math.random() * 1000;
    warn(`图片重试 ${attempt + 1}/${maxRetries}（${Math.round(delay)}ms 后）: ${img.id}`);

    setTimeout(() => {
      img.style.display = "";
      const parent = img.closest(".loadingBg");
      if (parent) parent.style.display = "block";
      img.style.opacity = "0";
      img.onload = () => { img.style.opacity = "1"; };

      const originalSrc = img.getAttribute("data-original-src");
      if (!originalSrc) return;
      const sep = originalSrc.includes("?") ? "&" : "?";
      img.src = `${originalSrc}${sep}_r=${Date.now()}`;

      setTimeout(() => retryImageLoad(img, attempt + 1), Math.max(delay, 2000));
    }, delay);
  }

  function setupPreloading() {
    const root = document.querySelector("#jspPane");
    if (!root) return;

    const observer = new IntersectionObserver(
      (entries, obs) => {
        entries.forEach(entry => {
          if (!entry.isIntersecting) return;
          const pages = document.getElementsByClassName("fwr_page_box");
          const index = Array.from(pages).indexOf(entry.target) + 1;
          obs.unobserve(entry.target);
          if (index % 3 !== 1) return;
          if (typeof omg === "function") {
            log(`预加载页面 ${index + 3}-${index + 5}`);
            omg(index + 3);
          }
        });
      },
      { root, rootMargin: "0px", threshold: 0 }
    );

    document.querySelectorAll(".fwr_page_box:nth-child(3n+1)")
      .forEach(page => observer.observe(page));
  }

  // ========== 自动模式：阅读页在后台标签中执行下载 ==========
  async function runAutoDownload(filename, openerTabId) {
    autoMode = true;
    autoOpenerTabId = openerTabId ?? null;

    if (!ui) ui = createFloatingUI();
    ui.panel.style.display = "block";

    // 等待阅读页参数（fid）就绪
    const deadline = Date.now() + 30000;
    while (!getThesisParams().fid && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 500));
    }

    const res = await startDownload({ filename });
    sendBg({
      action: "autoDone",
      openerTabId: autoOpenerTabId,
      ok: !!res?.ok,
      filename: res?.filename || filename || "",
      error: res?.error || "",
      stopped: !!res?.stopped
    });
  }

  // ========== 详情页 UI 与一键下载流程 ==========
  let autoPanel = null;
  let autoRunning = false;
  let autoWatchdog = null;

  function resetAutoWatchdog() {
    if (autoWatchdog) clearTimeout(autoWatchdog);
    autoWatchdog = setTimeout(() => {
      if (!autoRunning) return;
      autoRunning = false;
      if (autoPanel) {
        autoPanel.setStatus("后台任务长时间无响应，已停止等待（可重试，或改用阅读页下载）");
        autoPanel.setRunning(false);
      }
    }, 240000);
  }

  function createAutoPanel() {
    const existing = document.getElementById("fd-thesis-dl-panel");
    if (existing) existing.remove();

    const panel = document.createElement("div");
    panel.id = "fd-thesis-dl-panel";
    panel.innerHTML = `
      <div class="fd-dl-header">
        <span class="fd-dl-title">复旦论文下载 · 详情页</span>
        <button class="fd-dl-close" title="关闭">&times;</button>
      </div>
      <div class="fd-dl-body">
        <div class="fd-dl-name-row">
          <span class="fd-dl-name-label">命名方式</span>
          <button class="fd-dl-btn-mini" id="fd-auto-settings-toggle" type="button">设置</button>
        </div>
        <div class="fd-dl-settings" id="fd-auto-settings">
          <div class="fd-dl-hint">点击字段加入或移除，命名顺序即点击顺序</div>
          <div class="fd-dl-chips" id="fd-auto-chips"></div>
          <div class="fd-dl-sel-title">已选顺序</div>
          <div class="fd-dl-sel-list" id="fd-auto-selected"></div>
          <div class="fd-dl-settings-actions">
            <button class="fd-dl-btn-mini" id="fd-auto-pattern-reset" type="button">恢复默认</button>
          </div>
          <div class="fd-dl-preview" id="fd-auto-preview"></div>
        </div>
        <div class="fd-dl-info" id="fd-auto-info"></div>
        <div class="fd-dl-status" id="fd-auto-status">就绪</div>
        <div class="fd-dl-progress-bar">
          <div class="fd-dl-progress-fill" id="fd-auto-progress-fill"></div>
        </div>
        <div class="fd-dl-actions">
          <button class="fd-dl-btn" id="fd-auto-start">一键下载全文</button>
          <button class="fd-dl-btn-stop" id="fd-auto-stop" disabled>停止</button>
        </div>
      </div>
    `;
    document.body.appendChild(panel);

    panel.querySelector(".fd-dl-close").addEventListener("click", () => {
      panel.style.display = "none";
    });

    const startBtn = panel.querySelector("#fd-auto-start");
    const stopBtn = panel.querySelector("#fd-auto-stop");
    const settingsBox = panel.querySelector("#fd-auto-settings");
    const settingsToggle = panel.querySelector("#fd-auto-settings-toggle");
    const resetBtn = panel.querySelector("#fd-auto-pattern-reset");

    startBtn.addEventListener("click", () => startAutoDownload());
    stopBtn.addEventListener("click", () => {
      stopBtn.disabled = true;
      sendBg({ action: "autoStop" });
    });
    settingsToggle.addEventListener("click", () => {
      const open = !settingsBox.classList.contains("open");
      if (open) refreshFields();
      settingsBox.classList.toggle("open", open);
      settingsToggle.textContent = open ? "收起" : "设置";
    });
    resetBtn.addEventListener("click", () => {
      savePattern(DEFAULT_PATTERN);
      renderSettings();
      updateFilenameDisplay();
    });

    return {
      panel,
      show() { panel.style.display = "block"; },
      openSettings(open) {
        settingsBox.classList.toggle("open", open);
        settingsToggle.textContent = open ? "收起" : "设置";
      },
      setInfo(text) { document.getElementById("fd-auto-info").textContent = text; },
      setStatus(text) { document.getElementById("fd-auto-status").textContent = text; },
      setProgress(pct) {
        const v = Math.max(0, Math.min(100, Number(pct) || 0));
        document.getElementById("fd-auto-progress-fill").style.width = v + "%";
      },
      setRunning(running) {
        startBtn.disabled = running;
        startBtn.classList.remove("fd-dl-btn-done");
        startBtn.textContent = running ? "下载中..." : "一键下载全文";
        stopBtn.disabled = !running;
      },
      setCompleted() {
        startBtn.disabled = false;
        startBtn.textContent = "✓ 下载完成";
        startBtn.classList.add("fd-dl-btn-done");
        stopBtn.disabled = true;
      },
      applyUpdate(msg) {
        const parts = [msg.status, msg.info].filter(Boolean);
        if (parts.length) this.setStatus(parts.join(" · "));
        if (typeof msg.progress === "number") this.setProgress(msg.progress);
      }
    };
  }

  // ========== 命名方式设置界面 ==========
  function refreshFields() {
    currentFields = extractFieldsFromDOM();
    renderSettings();
    updateFilenameDisplay();
    return currentFields;
  }

  function updateFilenameDisplay() {
    const filename = buildAutoFilename(currentFields, currentPattern);
    currentAutoFilename = filename;
    if (autoPanel) autoPanel.setInfo("文件名：" + filename);
    const pv = document.getElementById("fd-auto-preview");
    if (pv) pv.textContent = "预览：" + filename;
    return filename;
  }

  function renderSettings() {
    const chipsEl = document.getElementById("fd-auto-chips");
    const selEl = document.getElementById("fd-auto-selected");
    if (!chipsEl || !selEl) return;

    const apply = next => {
      savePattern(next);
      renderSettings();
      updateFilenameDisplay();
    };

    chipsEl.innerHTML = "";
    NAME_FIELDS.forEach(f => {
      const selected = currentPattern.includes(f.key);
      const value = currentFields[f.key] || "";
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "fd-dl-chip" + (selected ? " selected" : "") + (value ? "" : " missing");
      chip.textContent = f.label;
      chip.title = value ? `${f.label}：${value}` : `${f.label}：详情页未找到该字段`;
      chip.addEventListener("click", () => {
        apply(selected ? currentPattern.filter(k => k !== f.key) : [...currentPattern, f.key]);
      });
      chipsEl.appendChild(chip);
    });

    selEl.innerHTML = "";
    currentPattern.forEach((key, idx) => {
      const value = currentFields[key] || "";
      const row = document.createElement("div");
      row.className = "fd-dl-sel-item";

      const name = document.createElement("span");
      name.className = "fd-dl-sel-name";
      name.textContent = fieldLabel(key) + (value ? `：${value}` : "（未找到）");
      row.appendChild(name);

      const miniBtn = (text, title, handler) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "fd-dl-mini-btn";
        b.textContent = text;
        b.title = title;
        b.addEventListener("click", handler);
        return b;
      };

      row.appendChild(miniBtn("↑", "上移", () => {
        if (idx === 0) return;
        const next = currentPattern.slice();
        [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
        apply(next);
      }));
      row.appendChild(miniBtn("↓", "下移", () => {
        if (idx === currentPattern.length - 1) return;
        const next = currentPattern.slice();
        [next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
        apply(next);
      }));
      row.appendChild(miniBtn("×", "移除", () => {
        apply(currentPattern.filter(k => k !== key));
      }));

      selEl.appendChild(row);
    });

    const pv = document.getElementById("fd-auto-preview");
    if (pv) pv.textContent = "预览：" + buildAutoFilename(currentFields, currentPattern);
  }

  async function openAutoSettings() {
    if (!autoPanel) autoPanel = createAutoPanel();
    autoPanel.show();
    await ensurePattern();
    refreshFields();
    autoPanel.openSettings(true);
  }

  function createDetailFloatingButton() {
    const existing = document.getElementById("fd-thesis-dl-fab");
    if (existing) existing.remove();
    const oldGear = document.getElementById("fd-thesis-dl-gear");
    if (oldGear) oldGear.remove();

    const btn = document.createElement("div");
    btn.id = "fd-thesis-dl-fab";
    btn.innerHTML = `<svg viewBox="0 0 24 24" width="28" height="28" fill="white"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>`;
    btn.title = "一键下载全文 PDF";
    btn.addEventListener("click", () => startAutoDownload());
    document.body.appendChild(btn);

    // 命名方式设置入口（不触发下载）
    const gear = document.createElement("div");
    gear.id = "fd-thesis-dl-gear";
    gear.textContent = "命名设置";
    gear.title = "设置下载文件的命名方式";
    gear.addEventListener("click", () => openAutoSettings());
    document.body.appendChild(gear);

    log("详情页悬浮下载按钮已添加");
  }

  // 查找站点底部「查看全文」/「下载全文」按钮
  function findViewFullTextButton() {
    const box = document.querySelector(".detail-action-button-box") || document;
    const buttons = [...box.querySelectorAll("button, .el-button")];
    const byText = buttons.find(b => /查看全文|下载全文/.test(b.textContent || ""));
    if (byText) return byText;
    return box.querySelector(".el-button.download:not([disabled])");
  }

  async function startAutoDownload() {
    if (autoRunning) return;
    if (!autoPanel) autoPanel = createAutoPanel();
    autoPanel.show();

    // 命名方式通常已在页面初始化时加载；仅在未加载时等待（用户手势有效期约 5 秒，足够）
    if (!patternLoaded) await ensurePattern();

    const btn = findViewFullTextButton();
    if (!btn) {
      autoPanel.setStatus("未找到「查看全文」按钮");
      autoPanel.setInfo("请确认已登录，且该论文允许在线阅读");
      return;
    }

    let fields = extractFieldsFromDOM();
    currentFields = fields;
    let filename = buildAutoFilename(fields, currentPattern);
    currentAutoFilename = filename;
    const incomplete = currentPattern.some(k => !fields[k]);

    autoPanel.setInfo("文件名：" + filename);
    autoPanel.setStatus("正在后台打开全文阅读页...");
    autoPanel.setProgress(0);
    autoRunning = true;
    autoPanel.setRunning(true);
    resetAutoWatchdog();

    // 先让后台接管新标签页，再同步点击站点按钮（保留用户手势，避免弹窗被拦截）
    sendBg({ action: "autoArm", filename, pending: incomplete });
    try {
      btn.click();
    } catch (e) {
      warn("点击「查看全文」失败:", e);
    }

    if (incomplete) {
      try {
        const apiFields = await fetchDetailFields();
        if (apiFields) {
          const merged = { ...apiFields };
          for (const [k, v] of Object.entries(fields)) {
            if (v) merged[k] = v;
          }
          fields = merged;
          currentFields = fields;
          const better = buildAutoFilename(fields, currentPattern);
          if (better !== filename) {
            filename = better;
            currentAutoFilename = filename;
            autoPanel.setInfo("文件名：" + filename);
          }
        }
        sendBg({ action: "autoUpdateJob", filename });
      } catch (e) {
        warn("详情接口补全字段失败:", e);
        sendBg({ action: "autoUpdateJob", filename });
      }
    }
  }

  function initDetailPage() {
    if (window.top !== window) return;
    if (document.getElementById("fd-thesis-dl-fab")) return;
    log("检测到论文详情页:", location.href);
    createDetailFloatingButton();
    ensurePattern().catch(() => {});
  }

  // SPA 路由切换：搜索页 → 详情页时补挂悬浮按钮
  let detailWatchTimer = null;
  function watchForDetailPage() {
    if (detailWatchTimer || window.top !== window) return;
    detailWatchTimer = setInterval(() => {
      if (!isDetailPage()) return;
      clearInterval(detailWatchTimer);
      detailWatchTimer = null;
      initDetailPage();
    }, 1000);
  }

  // ========== 消息监听（来自 popup / background） ==========
  chrome.runtime?.onMessage?.addListener((msg, sender, sendResponse) => {
    if (msg.action === "ping") {
      sendResponse({ alive: true, isThesisPage: detectThesisPage(), isDetailPage: isDetailPage() });
    } else if (msg.action === "activate") {
      if (isDetailPage()) {
        openAutoSettings();
      } else {
        showPanel();
      }
      sendResponse({ ok: true });
    } else if (msg.action === "getStatus") {
      const { fid, totalPage } = getThesisParams();
      sendResponse({
        isThesisPage: detectThesisPage(),
        isDetailPage: isDetailPage(),
        fid,
        totalPage,
        url: location.href
      });
    } else if (msg.action === "autoDownload") {
      // 只有真正的论文阅读页框架才响应，避免同页其它 iframe 抢答
      if (!detectThesisPage()) return false;
      runAutoDownload(msg.filename || "", msg.openerTabId ?? null);
      sendResponse({ ok: true });
    } else if (msg.action === "stopDownload") {
      stopped = true;
      sendResponse({ ok: true });
    } else if (msg.action === "autoProgress") {
      if (autoPanel) autoPanel.applyUpdate(msg);
      if (autoRunning) resetAutoWatchdog();
      sendResponse({ ok: true });
    } else if (msg.action === "autoResult") {
      autoRunning = false;
      if (autoWatchdog) {
        clearTimeout(autoWatchdog);
        autoWatchdog = null;
      }
      if (autoPanel) {
        if (msg.ok) {
          autoPanel.setStatus("下载完成：" + (msg.filename || currentAutoFilename));
          autoPanel.setProgress(100);
          autoPanel.setCompleted();
        } else if (msg.stopped) {
          autoPanel.setStatus("已停止");
          autoPanel.setRunning(false);
        } else {
          autoPanel.setStatus("下载失败：" + (msg.error || "未知错误"));
          autoPanel.setRunning(false);
        }
      }
      sendResponse({ ok: true });
    }
    return true;
  });

  // ========== 初始化 ==========
  function init() {
    log("插件已加载，当前页面:", location.href);

    if (isDetailPage()) {
      initDetailPage();
      return;
    }

    if (!detectThesisPage()) {
      log("当前页面不是论文阅读页，等待手动激活");
      watchForDetailPage();
      return;
    }

    log("检测到论文阅读页面");
    const { fid, totalPage } = getThesisParams();
    log(`论文参数: fid=${fid}, totalPage=${totalPage}`);

    createDownloadButton();
    createFloatingButton();
    optimizeImgLoading();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
