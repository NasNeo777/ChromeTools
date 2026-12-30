(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const number = new Intl.NumberFormat("zh-CN");
  const switchInput = $("discord-enabled");
  const model = $("usage-model");
  const costInputs = ["input", "output", "cached"];
  const currencyNames = { CNY: "人民币", USD: "美元", HKD: "港币", EUR: "欧元", JPY: "日元",
    GBP: "英镑", SGD: "新加坡元", CAD: "加拿大元", AUD: "澳大利亚元" };
  const displayCurrency = $("usage-display-currency");
  for (const [code, name] of Object.entries(currencyNames)) {
    displayCurrency.add(new Option(code, code));
    $("usage-currency").add(new Option(name + " · " + code, code));
  }
  let days = {};
  let prices = {};
  let exchange;
  let exchangeStatus;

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

  async function fetchExchange() {
    exchangeStatus = "loading";
    try {
      const url = new URL("https://api.frankfurter.dev/v2/providers/ecb/rates");
      const quotes = Object.keys(currencyNames).filter(code => code !== "EUR");
      url.search = new URLSearchParams({ base: "EUR", quotes: quotes.join(",") });
      const response = await fetch(url, {
        credentials: "omit", redirect: "error", signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) throw new Error("Exchange rate request failed");
      const rows = await response.json();
      const rates = { EUR: 1 };
      const dates = new Set();
      for (const row of rows) {
        if (row.base !== "EUR" || !quotes.includes(row.quote) ||
            !Number.isFinite(row.rate) || row.rate <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) continue;
        rates[row.quote] = row.rate;
        dates.add(row.date);
      }
      if (dates.size !== 1 || !quotes.every(code => rates[code])) throw new Error("Incomplete exchange rates");
      exchange = { rates, date: [...dates][0], fetched: Date.now() };
      exchangeStatus = "ready";
      await chrome.storage.local.set({ aiUsageExchange: exchange }).catch(() => {});
    } catch {
      exchangeStatus = "error";
    }
    renderUsage();
  }

  function displayCost(costs, requests) {
    if (!costs.length) return { label: requests ? "待填写单价" : "—" };
    const currency = displayCurrency.value;
    const original = costs.map(([code, amount]) =>
      money(amount, code) + (costs.length > 1 ? " " + code : "")).join(" + ");
    if (currency === "original" || costs.every(([code]) => code === currency)) return { label: original };
    if (!exchangeStatus && Date.now() - (exchange?.fetched || 0) >= 12 * 60 * 60 * 1000) {
      fetchExchange();
    }
    const rates = exchange?.rates;
    if (!rates?.[currency] || !costs.every(([code]) => rates[code])) {
      return { label: original, note: exchangeStatus === "loading" ? "正在查询汇率…" : "汇率暂不可用，当前显示原币。" };
    }
    const converted = costs.reduce((total, [code, amount]) => total + amount / rates[code] * rates[currency], 0);
    return { label: money(converted, currency), note: `换算使用 ${exchange.date} 的参考汇率。` };
  }

  function renderUsage() {
    const usage = AIUsage.summarize(days, prices, $("usage-period").value, $("usage-scope").value);
    const total = usage.input + usage.output;
    $("usage-total").textContent = number.format(total);
    const costs = Object.entries(usage.costs);
    const cost = displayCost(costs, usage.requests);
    $("usage-cost").textContent = cost.label;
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
    if (cost.note) note.push(cost.note);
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
  displayCurrency.addEventListener("change", () => {
    if (exchangeStatus === "error") exchangeStatus = undefined;
    chrome.storage.local.set({ aiUsageDisplayCurrency: displayCurrency.value }).catch(() => {});
    renderUsage();
  });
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
    const stored = await chrome.storage.local.get({
      aiUsageDays: {}, aiUsagePrices: {}, aiUsageDisplayCurrency: "original", aiUsageExchange: null
    });
    days = stored.aiUsageDays || {};
    prices = stored.aiUsagePrices || {};
    exchange = stored.aiUsageExchange;
    displayCurrency.value = Object.hasOwn(currencyNames, stored.aiUsageDisplayCurrency) ? stored.aiUsageDisplayCurrency : "original";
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
