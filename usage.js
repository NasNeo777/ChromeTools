/* Token accounting shared by the service worker and popup. */
(function (root) {
  "use strict";

  // Standard public rates per million tokens. DeepSeek uses peak rates for the estimate.
  const presets = {
    "deepseek/deepseek-flash": [0.3, 1.2, 0.006],
    "deepseek/deepseek-v4-pro": [1.32, 3.96, 0.044],
    "kimi/kimi-k3.2-flash": [2, 8, 0.04, 2, "CNY"],
    "kimi/kimi-k3.1-pro": [13, 68, 1.3, 13, "CNY"],
    "kimi/kimi-k3.1-pro-highspeed": [26, 136, 1.3, 26, "CNY"],
    "mimo/mimo-v2.6-flash": [1, 2, 0.02, 1, "CNY"],
    "mimo/mimo-v2.6-pro": [3, 6, 0.025, 3, "CNY"],
    "mimo/mimo-v2.6-pro-ultraspeed": [30, 60, 0.25, 30, "CNY"],
    "openai/gpt-6-luna": [0.1, 0.5, 0.01, 0.125],
    "openai/gpt-6.2-sol": [2, 10, 0.1, 2.5],
    "openai/gpt-6.3-astra": [8, 40, 0.4, 10],
    "openai/gpt-5.4-mini": [0.75, 4.5, 0.075],
    "openai/gpt-4.1-mini": [0.4, 1.6, 0.1],
    "openai/gpt-4.1": [2, 8, 0.5],
    "openai/gpt-5-mini": [0.25, 2, 0.025],
    "claude/claude-sonnet-5-6": [2, 10, 0.1, 2.5],
    "claude/claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125],
    "claude/claude-opus-5-6": [4, 20, 0.2, 5],
    "claude/claude-sonnet-4-6": [3, 15, 0.3, 3.75],
    "claude/claude-opus-4-6": [5, 25, 0.5, 6.25]
  };
  const usageFields = ["input", "output", "cached", "cacheWrite", "requests", "estimated"];
  let pending = Promise.resolve();

  const tally = () => Object.fromEntries(usageFields.map(field => [field, 0]));
  const count = number => Number.isSafeInteger(number) && number >= 0 ? number : undefined;

  function day(date, offset = 0) {
    const local = new Date(date);
    local.setDate(local.getDate() + offset);
    return [local.getFullYear(), local.getMonth() + 1, local.getDate()]
      .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, "0")).join("-");
  }

  function profile(settings) {
    const provider = root.AIProviders.providers[settings.provider];
    const endpoint = root.AIProviders.endpoint(settings.baseUrl, provider.protocol);
    return JSON.stringify([settings.provider, settings.model, endpoint]);
  }

  function preset(key) {
    const [provider, model, endpoint] = JSON.parse(key);
    const settings = root.AIProviders.providers[provider];
    if (!settings.baseUrl || endpoint !== root.AIProviders.endpoint(settings.baseUrl, settings.protocol)) return null;
    const rates = presets[provider + "/" + model];
    if (!rates) return null;
    const [input, output, cached, cacheWrite = input, currency = "USD"] = rates;
    return { currency, input, output, cached, cacheWrite };
  }

  // Fallback for compatible endpoints without usage metadata. This is a rough text estimate.
  function textWeight(text) {
    if (typeof text !== "string") return 0;
    const nonAscii = text.match(/[^\x00-\x7f]/gu) || [];
    return (text.length - nonAscii.join("").length) / 4 + nonAscii.length;
  }

  function measure(messages, protocol) {
    const reported = {};
    let outputWeight = 0;
    return {
      ingest(event) {
        const usage = { ...event.message?.usage, ...(event.usage ?? event.choices?.[0]?.usage) };
        for (const [key, value] of Object.entries(usage)) {
          if (value != null) reported[key] = value;
        }
        const delta = event.choices?.[0]?.delta || event.delta || {};
        outputWeight += textWeight(delta.content ?? delta.text) + textWeight(delta.reasoning_content ?? delta.thinking ?? delta.reasoning);
      },
      totals() {
        const native = protocol === "anthropic";
        const input = count(native ? reported.input_tokens : reported.prompt_tokens);
        const output = count(native ? reported.output_tokens : reported.completion_tokens);
        const cached = count(native ? reported.cache_read_input_tokens :
          reported.prompt_cache_hit_tokens ?? reported.prompt_tokens_details?.cached_tokens) ?? 0;
        const prompt = input ?? Math.ceil(messages.reduce((sum, msg) => sum + textWeight(msg.content) + 4, 0));
        const cacheWrite = native ? count(reported.cache_creation_input_tokens) ?? 0 :
          Math.min(prompt - Math.min(prompt, cached), count(reported.prompt_tokens_details?.cache_write_tokens ??
            reported.prompt_tokens_details?.cache_creation_input_tokens) ?? 0);
        return {
          input: native ? prompt + cached + cacheWrite : prompt,
          output: output ?? Math.ceil(outputWeight),
          cached: native ? cached : Math.min(prompt, cached),
          cacheWrite,
          requests: 1,
          estimated: input === undefined || output === undefined ? 1 : 0
        };
      }
    };
  }

  function record(settings, source, date, totals) {
    const job = pending.then(async () => {
      const { aiUsageDays } = await chrome.storage.local.get({ aiUsageDays: {} });
      const oldest = day(date, -89);
      for (const key of Object.keys(aiUsageDays)) {
        if (key < oldest) delete aiUsageDays[key];
      }
      const buckets = aiUsageDays[day(date)] ||= {};
      const key = JSON.stringify([source, profile(settings)]);
      const bucket = buckets[key] ||= tally();
      for (const field of usageFields) bucket[field] += totals[field];
      await chrome.storage.local.set({ aiUsageDays });
    });
    pending = job.catch(() => {});
    return job;
  }

  function summarize(days, prices, period, scope, date = new Date()) {
    const today = day(date);
    const start = period === "month" ? today.slice(0, 8) + "01" : day(date, period === "week" ? -6 : 0);
    const summary = { ...tally(), start, today, costs: {}, unpriced: 0 };
    for (const [dateKey, buckets] of Object.entries(days)) {
      if (dateKey < start || dateKey > today) continue;
      for (const [key, bucket] of Object.entries(buckets)) {
        const [source, model] = JSON.parse(key);
        if (scope === "discord" && source !== scope) continue;
        for (const field of usageFields) summary[field] += bucket[field];
        const rate = prices[model] || preset(model);
        if (rate) {
          const ordinaryInput = bucket.input - bucket.cached - bucket.cacheWrite;
          const amount = ordinaryInput * rate.input + bucket.output * rate.output +
            bucket.cached * (rate.cached ?? rate.input) + bucket.cacheWrite * (rate.cacheWrite ?? rate.input);
          summary.costs[rate.currency] = (summary.costs[rate.currency] || 0) + amount / 1e6;
        } else {
          summary.unpriced += bucket.requests;
        }
      }
    }
    return summary;
  }

  root.AIUsage = { profile, preset, measure, record, summarize };
  if (typeof module !== "undefined") module.exports = root.AIUsage;
})(globalThis);
