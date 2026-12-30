(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const number = new Intl.NumberFormat("zh-CN");
  const switchInput = $("discord-enabled");
  const model = $("usage-model");
  const costInputs = ["input", "output", "cached"];
  let days = {};
  let prices = {};

  function displayDiscord(enabled) {
    switchInput.checked = enabled === true;
    $("discord-state").textContent = switchInput.checked ? "开启" : "关闭";
  }

  async function initDiscord() {
    try {
      const stored = await chrome.storage.local.get({ discordTranslationEnabled: false });
      displayDiscord(stored.discordTranslationEnabled);
      switchInput.disabled = false;
    } catch {
      $("discord-status").textContent = "无法读取 Discord 翻译设置。";
    }
  }

  switchInput.addEventListener("change", async () => {
    const enabled = switchInput.checked;
    switchInput.disabled = true;
    try {
      await chrome.storage.local.set({ discordTranslationEnabled: enabled });
      displayDiscord(enabled);
      $("discord-status").textContent = "";
    } catch {
      displayDiscord(!enabled);
      $("discord-status").textContent = "保存失败，请重试。";
    } finally {
      switchInput.disabled = false;
    }
  });

  function money(amount, currency) {
    const format = new Intl.NumberFormat("zh-CN", {
      style: "currency", currency, currencyDisplay: "narrowSymbol",
      minimumFractionDigits: 2, maximumFractionDigits: 4
    });
    return amount > 0 && amount < 0.0001 ? "< " + format.format(0.0001) : format.format(amount);
  }

  function renderUsage() {
    const usage = AIUsage.summarize(days, prices, $("usage-period").value, $("usage-scope").value);
    const total = usage.input + usage.output;
    $("usage-total").textContent = number.format(total);
    const costs = Object.entries(usage.costs);
    $("usage-cost").textContent = costs.length
      ? costs.map(([currency, amount]) => money(amount, currency)).join(" + ")
      : usage.requests ? "待填写单价" : "—";
    $("usage-distribution").hidden = !total;
    $("usage-input-bar").style.flexBasis = (total ? 100 * usage.input / total : 0) + "%";
    $("usage-breakdown").textContent = usage.requests
      ? `输入 ${number.format(usage.input)} · 输出 ${number.format(usage.output)} · ${number.format(usage.requests)} 次请求`
      : "";
    const note = [];
    if (!usage.requests) note.push("这段时间还没有用量记录。");
    if (usage.estimated) note.push(`${number.format(usage.estimated)} 次请求的 Token 为估算。`);
    if (usage.unpriced) note.push(`${number.format(usage.unpriced)} 次请求缺少模型单价。`);
    if (costs.length) note.push("费用按已知单价估算。");
    $("usage-note").textContent = note.join("");
  }

  function showRates() {
    const rate = model.value && (prices[model.value] || AIUsage.preset(model.value));
    $("usage-currency").value = rate?.currency || "USD";
    for (const field of costInputs) $("usage-price-" + field).value = rate?.[field] ?? "";
    $("usage-price-status").textContent = "";
  }

  async function loadModels() {
    const settings = AIProviders.resolve(await chrome.storage.sync.get({ provider: "deepseek" }));
    let current;
    try { current = AIUsage.profile(settings); } catch {}
    const keys = new Set(current ? [current] : []);
    for (const buckets of Object.values(days)) {
      for (const key of Object.keys(buckets)) keys.add(JSON.parse(key)[1]);
    }
    const selection = model.value;
    model.replaceChildren(...[...keys].map(key => {
      const [provider, name, endpoint] = JSON.parse(key);
      const label = `${AIProviders.providers[provider]?.name || provider} · ${name}`;
      const option = new Option(label, key);
      option.title = endpoint;
      return option;
    }));
    if (keys.has(selection)) model.value = selection;
    $("usage-price-form").querySelector("button").disabled = !model.value;
    showRates();
  }

  $("usage-scope").addEventListener("change", renderUsage);
  $("usage-period").addEventListener("change", renderUsage);
  model.addEventListener("change", showRates);
  $("usage-price-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (!model.value) return;
    const button = event.submitter;
    const key = model.value;
    const rate = { currency: $("usage-currency").value };
    for (const field of costInputs) {
      const input = $("usage-price-" + field);
      if (input.value !== "") rate[field] = input.valueAsNumber;
    }
    if (![rate.input, rate.output, rate.cached ?? 0].every(value => Number.isFinite(value) && value >= 0)) return;
    button.disabled = true;
    try {
      const { aiUsagePrices } = await chrome.storage.local.get({ aiUsagePrices: {} });
      prices = { ...aiUsagePrices, [key]: rate };
      await chrome.storage.local.set({ aiUsagePrices: prices });
      renderUsage();
      $("usage-price-status").textContent = "单价已保存。";
    } catch {
      $("usage-price-status").textContent = "保存单价失败，请重试。";
    } finally {
      button.disabled = false;
    }
  });

  async function initUsage() {
    const stored = await chrome.storage.local.get({ aiUsageDays: {}, aiUsagePrices: {} });
    days = stored.aiUsageDays || {};
    prices = stored.aiUsagePrices || {};
    renderUsage();
    await loadModels();
  }

  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes.discordTranslationEnabled) displayDiscord(changes.discordTranslationEnabled.newValue);
    if (area === "local" && changes.aiUsagePrices) {
      prices = changes.aiUsagePrices.newValue || {};
      renderUsage();
    }
    if (area === "local" && changes.aiUsageDays) {
      days = changes.aiUsageDays.newValue || {};
      renderUsage();
      if (!document.activeElement.closest("#usage-price-form")) loadModels().catch(() => {});
    }
    if (area === "sync" && (changes.providers || changes.provider || changes.model)) loadModels().catch(() => {});
  });
  initDiscord();
  initUsage().catch(() => { $("usage-note").textContent = "无法读取用量记录。"; });
})();
