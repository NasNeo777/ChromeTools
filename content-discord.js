(() => {
  "use strict";

  const storageKey = "discordTranslationEnabled";
  const excluded = [
    "script", "style", "noscript", "template", "svg", "code", "pre", "input", "textarea", "select",
    '[contenteditable]:not([contenteditable="false"])', '[role="textbox"]', '[role="combobox"]',
    "[hidden]", '[aria-hidden="true"]', '[class*="hiddenSpoiler"]', '[class*="spoilerContent"][class*="hidden"]',
    "#ds-tool-bar", "#ds-function-menu", ".ds-panel", ".ds-discord-guide"
  ].join(",");
  const originals = new Map();
  const cache = new Map();
  const observer = new MutationObserver(schedule);
  let enabled = false;
  let timer;
  let activePort;
  let notice;
  let paused = false;

  function create(tag, text, className) {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    if (className) element.className = className;
    if (tag === "button") element.type = "button";
    return element;
  }

  function showNotice(title, description, primary, action, secondary) {
    notice?.remove();
    const panel = create("section", "", "ds-discord-guide");
    panel.setAttribute("aria-label", title);
    const icon = create("img", "", "ds-discord-guide-icon");
    icon.src = chrome.runtime.getURL("icons/icon48.png");
    icon.alt = "";
    const heading = create("h2", title);
    const detail = create("p", description);
    detail.setAttribute("role", "status");
    const actions = create("div", "", "ds-discord-guide-actions");
    const activate = create("button", primary, "ds-discord-primary");
    const dismiss = create("button", secondary);
    activate.addEventListener("click", async () => {
      activate.disabled = true;
      try {
        await action();
        panel.remove();
      } catch {
        detail.textContent = "操作失败，请重试。";
        activate.disabled = false;
      }
    });
    dismiss.addEventListener("click", () => panel.remove());
    actions.append(activate, dismiss);
    panel.append(icon, heading, detail, actions);
    document.body.append(panel);
    notice = panel;
  }

  function showGuide() {
    showNotice(
      "自动翻译 Discord",
      "开启后，当前可见的 Discord 界面和聊天文字会自动发送给你配置的 AI 服务商翻译，可能消耗 API 额度。你可以在扩展设置中关闭。",
      "开启自动翻译",
      async () => {
        await chrome.storage.local.set({ [storageKey]: true });
        setEnabled(true);
      },
      "暂不开启"
    );
  }

  function cancelRequest() {
    const port = activePort;
    activePort = null;
    port?.disconnect();
  }

  function reset() {
    cancelRequest();
    clearTimeout(timer);
    timer = undefined;
    for (const [node, { source, translation }] of originals) {
      if (node.data === translation) node.data = source;
    }
    originals.clear();
    cache.clear();
    paused = false;
    notice?.remove();
  }

  function schedule() {
    if (enabled && !paused && !timer && !activePort && !document.hidden) {
      timer = setTimeout(scan, 150);
    }
  }

  function visible(node, range, clipping) {
    const parent = node.parentElement;
    if (!parent || getComputedStyle(parent).visibility !== "visible" ||
        parent.checkVisibility?.({ opacityProperty: true, contentVisibilityAuto: true }) === false) return false;
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0 && rect.right > 0 &&
        rect.left < innerWidth && rect.bottom > 0 && rect.top < innerHeight)) return false;
    for (let ancestor = parent; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
      if (!clipping.has(ancestor)) {
        const style = getComputedStyle(ancestor);
        const x = style.overflowX !== "visible" && style.display !== "inline";
        const y = style.overflowY !== "visible" && style.display !== "inline";
        clipping.set(ancestor, x || y ? { x, y, bounds: ancestor.getBoundingClientRect() } : null);
      }
      const clip = clipping.get(ancestor);
      if (clip?.x && (rect.right <= clip.bounds.left || rect.left >= clip.bounds.right) ||
          clip?.y && (rect.bottom <= clip.bounds.top || rect.top >= clip.bounds.bottom)) return false;
    }
    return true;
  }

  function scan() {
    timer = undefined;
    if (document.hidden || !enabled || paused) return;
    for (const [node, record] of originals) {
      if (!node.isConnected) {
        if (node.data === record.translation) node.data = record.source;
        originals.delete(node);
      } else if (node.data !== record.translation) {
        originals.delete(node);
      }
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          return node.matches(excluded) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    const range = document.createRange();
    const clipping = new WeakMap();
    const batch = new Set();
    let size = 0;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (originals.has(node)) continue;
      const source = node.data;
      const text = source.trim();
      if (!/\p{L}/u.test(text) || text.length > 6000 || /^https?:\/\/\S+$/i.test(text) || !visible(node, range, clipping)) continue;
      if (cache.has(text)) {
        const translation = cache.get(text);
        if (translation !== text) {
          const translated = source.replace(text, () => translation);
          originals.set(node, { source, translation: translated });
          node.data = translated;
        }
      } else if (!batch.has(text) && batch.size < 40 && size + text.length <= 6000) {
        batch.add(text);
        size += text.length;
      }
    }
    if (batch.size) requestTranslation([...batch]);
  }

  function pause(error) {
    paused = true;
    showNotice("Discord 翻译已暂停", error, "重试", () => {
      paused = false;
      schedule();
    }, "关闭提示");
  }

  function requestTranslation(texts) {
    try {
      const port = chrome.runtime.connect({ name: "discord-translate" });
      activePort = port;
      port.onMessage.addListener(message => {
        if (activePort !== port) return;
        cancelRequest();
        if (message.type !== "done") {
          pause(message.error);
          return;
        }
        texts.forEach((text, index) => cache.set(text, message.translations[index]));
        schedule();
      });
      port.onDisconnect.addListener(() => {
        if (activePort !== port) return;
        activePort = null;
        pause("翻译连接已断开，请重试。");
      });
      port.postMessage({ texts });
    } catch {
      cancelRequest();
      pause("翻译无法启动，请刷新页面后重试。");
    }
  }

  function setEnabled(value) {
    if (enabled === value) return;
    enabled = value;
    if (enabled) {
      notice?.remove();
      observer.observe(document.body, {
        childList: true, subtree: true, characterData: true, attributes: true,
        attributeFilter: ["class", "style", "hidden", "aria-hidden"]
      });
      window.addEventListener("scroll", schedule, { capture: true, passive: true });
      window.addEventListener("resize", schedule);
      schedule();
    } else {
      observer.disconnect();
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      reset();
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[storageKey]) setEnabled(changes[storageKey].newValue === true);
    if (area === "sync" && enabled && (changes.language || changes.provider || changes.providers ||
        changes.apiKey || changes.model)) {
      reset();
      schedule();
    }
  });

  async function init() {
    const stored = await chrome.storage.local.get({ [storageKey]: false, discordGuideSeen: false });
    setEnabled(stored[storageKey] === true);
    if (enabled || stored.discordGuideSeen || document.hidden) return;
    const claimed = await chrome.runtime.sendMessage({ type: "DISCORD_CLAIM_GUIDE" });
    if (claimed && !enabled) showGuide();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (enabled) schedule();
    else init().catch(() => {});
  });
  init().catch(() => {});
})();
