// popup.js — UI 邏輯：還原設定、即時傳參數給 offscreen、控制開始/停止、視覺回饋。

import {
  EQ_FREQUENCIES,
  EQ_PRESETS,
  COMP_MODELS,
  REVERB_MODELS,
  DEFAULT_SETTINGS,
  mergeSettings,
} from "./lib/audio-graph.js";

const MODEL_TABLES = { compressor: COMP_MODELS, reverb: REVERB_MODELS };

const STORAGE_KEY = "mixerSettings";

let settings = mergeSettings(null);
let capturing = false;

// ---------- 設定存取 ----------
function readSetting(effect, param) {
  if (effect === "eq") return settings.eq[Number(param)];
  if (effect === "enabled") return settings.enabled[param];
  return settings[effect][param];
}
function writeSetting(effect, param, value) {
  if (effect === "eq") settings.eq[Number(param)] = value;
  else if (effect === "enabled") settings.enabled[param] = value;
  else settings[effect][param] = value;
}

let saveTimer = null;
function saveDebounced() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    chrome.storage.local.set({ [STORAGE_KEY]: settings });
  }, 200);
}

// ---------- 數值轉換與顯示 ----------
function uiToStore(input) {
  const scale = parseFloat(input.dataset.scale || "1");
  return parseFloat(input.value) / scale;
}
function storeToUi(input, storeVal) {
  const scale = parseFloat(input.dataset.scale || "1");
  return storeVal * scale;
}
function displayText(input) {
  const v = parseFloat(input.value);
  switch (input.dataset.unit) {
    case "s":
      return v.toFixed(2) + " s";
    case ":1":
      return v.toFixed(1) + ":1";
    case "dB":
      return (v > 0 ? "+" : "") + (Number.isInteger(v) ? v : v.toFixed(1)) + " dB";
    case "%":
      return Math.round(v) + "%";
    case "ms":
      return Math.round(v) + " ms";
    case "st":
      return (v > 0 ? "+" : "") + v + " 半音";
    case "Hz":
      return v >= 1000 ? (v / 1000).toFixed(1) + " kHz" : Math.round(v) + " Hz";
    default:
      return String(v);
  }
}
function updateDisplay(input) {
  const span = document.querySelector(`[data-val-for="${input.id}"]`);
  if (span) span.textContent = displayText(input);
}

// ---------- 與 offscreen 溝通 ----------
function sendParam(effect, param, value) {
  chrome.runtime
    .sendMessage({ target: "offscreen", type: "updateParam", effect, param, value })
    .catch(() => {}); // capture 未啟動或 offscreen 不存在時忽略
}

// ---------- EQ 頻響曲線 ----------
const eqOffline = new OfflineAudioContext(1, 1, 48000);
let eqFreqs = null;
let eqMagTmp = null;
let eqPhaseTmp = null;

function drawEqCurve() {
  const canvas = document.getElementById("eqCurve");
  const g = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;
  g.clearRect(0, 0, W, H);

  if (!eqFreqs) {
    eqFreqs = new Float32Array(W);
    for (let x = 0; x < W; x++) eqFreqs[x] = 20 * Math.pow(1000, x / (W - 1)); // 20Hz~20kHz 對數
    eqMagTmp = new Float32Array(W);
    eqPhaseTmp = new Float32Array(W);
  }

  const totalMag = new Float32Array(W).fill(1);
  const enabled = settings.enabled.eq;
  EQ_FREQUENCIES.forEach((freq, i) => {
    const f = eqOffline.createBiquadFilter();
    f.type = "peaking";
    f.frequency.value = freq;
    f.Q.value = 1.0;
    f.gain.value = enabled ? settings.eq[i] : 0;
    f.getFrequencyResponse(eqFreqs, eqMagTmp, eqPhaseTmp);
    for (let x = 0; x < W; x++) totalMag[x] *= eqMagTmp[x];
  });

  const dbRange = 15; // ±15dB 對應整個高度
  const yFor = (db) => H / 2 - (db / dbRange) * (H / 2);

  // 0dB 基準線
  g.strokeStyle = "rgba(255,255,255,0.12)";
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(0, yFor(0));
  g.lineTo(W, yFor(0));
  g.stroke();

  // 曲線
  g.strokeStyle = enabled ? "#22c55e" : "#5a606a";
  g.lineWidth = 2;
  g.beginPath();
  for (let x = 0; x < W; x++) {
    const db = 20 * Math.log10(totalMag[x]);
    const y = Math.max(0, Math.min(H, yFor(db)));
    if (x === 0) g.moveTo(x, y);
    else g.lineTo(x, y);
  }
  g.stroke();
}

// ---------- 輸出音量表 ----------
let meterTimer = null;
let meterBusy = false;

function drawMeter(level) {
  const canvas = document.getElementById("meter");
  const g = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;
  g.clearRect(0, 0, W, H);
  const lvl = Math.min(1, level || 0);
  let color = "#22c55e";
  if (lvl > 0.9) color = "#ef4444";
  else if (lvl > 0.7) color = "#eab308";
  g.fillStyle = color;
  g.fillRect(0, 0, lvl * W, H);
}

function startMeter() {
  stopMeter();
  meterTimer = setInterval(async () => {
    if (meterBusy) return;
    meterBusy = true;
    try {
      const r = await chrome.runtime.sendMessage({ target: "offscreen", type: "getLevel" });
      drawMeter(r?.level ?? 0);
    } catch {
      drawMeter(0);
    } finally {
      meterBusy = false;
    }
  }, 33); // ~30fps
}
function stopMeter() {
  if (meterTimer) {
    clearInterval(meterTimer);
    meterTimer = null;
  }
  drawMeter(0);
}

// ---------- 建立 EQ ----------
function formatFreq(hz) {
  return hz >= 1000 ? hz / 1000 + "k" : String(hz);
}
function buildEq() {
  const container = document.getElementById("eqBands");
  EQ_FREQUENCIES.forEach((freq, i) => {
    const id = `eq-${i}`;
    const band = document.createElement("div");
    band.className = "eq-band";
    band.innerHTML = `
      <input type="range" id="${id}" data-effect="eq" data-param="${i}" data-unit="dB"
             min="-12" max="12" step="0.5" />
      <span class="gain" data-val-for="${id}"></span>
      <span class="freq">${formatFreq(freq)}</span>`;
    container.appendChild(band);
  });
}

// ---------- 停用效果變灰 ----------
function setSectionDisabled(effect, disabled) {
  const section = document.querySelector(`[data-effect-section="${effect}"]`);
  if (section) section.classList.toggle("fx-off", disabled);
}

// ---------- 事件綁定 ----------
function onRangeInput(e) {
  const input = e.target;
  const effect = input.dataset.effect;
  const param = effect === "eq" ? Number(input.dataset.param) : input.dataset.param;
  const value = uiToStore(input);
  writeSetting(effect, param, value);
  updateDisplay(input);

  if (effect === "eq") {
    document.getElementById("eqPreset").value = "custom"; // 手動調 → 標示自訂
    drawEqCurve();
  }

  const debounceMs = parseInt(input.dataset.debounceMs || "0", 10);
  if (debounceMs > 0) {
    clearTimeout(input._sendTimer);
    input._sendTimer = setTimeout(() => sendParam(effect, param, value), debounceMs);
  } else {
    sendParam(effect, param, value);
  }
  saveDebounced();
}

function onCheckboxChange(e) {
  const input = e.target;
  const effect = input.dataset.effect;
  const param = input.dataset.param;
  const value = input.checked;
  writeSetting(effect, param, value);
  sendParam(effect, param, value);
  if (effect === "enabled") {
    setSectionDisabled(param, !value);
    if (param === "eq") drawEqCurve();
  }
  saveDebounced();
}

function onPreset(e) {
  const arr = EQ_PRESETS[e.target.value];
  if (!arr) return; // 「自訂」不套用
  settings.eq = arr.slice();
  EQ_FREQUENCIES.forEach((_, i) => {
    const input = document.getElementById(`eq-${i}`);
    input.value = settings.eq[i];
    updateDisplay(input);
    sendParam("eq", i, settings.eq[i]);
  });
  drawEqCurve();
  saveDebounced();
}

// 切換效果型號（Compressor / Delay / Reverb）
function onModelChange(e) {
  const sel = e.target;
  const effect = sel.dataset.modelFor;
  const model = sel.value;
  settings[effect].model = model;
  sendParam(effect, "model", model);

  // Compressor / Reverb 型號會把該款的特性套到滑桿（可再手動微調）
  const preset = MODEL_TABLES[effect]?.[model]?.preset;
  if (preset) {
    Object.entries(preset).forEach(([p, v]) => {
      settings[effect][p] = v;
      const input = document.querySelector(`input[data-effect="${effect}"][data-param="${p}"]`);
      if (input) {
        input.value = storeToUi(input, v);
        updateDisplay(input);
      }
      sendParam(effect, p, v);
    });
  }
  saveDebounced();
}

function wireControls() {
  document.querySelectorAll("input[data-effect]").forEach((input) => {
    if (input.type === "checkbox") input.addEventListener("change", onCheckboxChange);
    else input.addEventListener("input", onRangeInput);
  });
  document.getElementById("eqPreset").addEventListener("change", onPreset);
  document.querySelectorAll("select[data-model-for]").forEach((sel) =>
    sel.addEventListener("change", onModelChange)
  );
}

function wireAccordion() {
  document.querySelectorAll(".acc-toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sec = btn.closest(".acc");
      const expanded = btn.getAttribute("aria-expanded") === "true";
      btn.setAttribute("aria-expanded", String(!expanded));
      sec.classList.toggle("collapsed", expanded);
      if (!expanded && sec.dataset.effectSection === "eq") drawEqCurve(); // 展開時重畫
    });
  });
}

function applySettingsToUI() {
  document.querySelectorAll("input[data-effect]").forEach((input) => {
    const stored = readSetting(input.dataset.effect, input.dataset.param);
    if (input.type === "checkbox") {
      input.checked = !!stored;
    } else {
      input.value = storeToUi(input, stored);
      updateDisplay(input);
    }
  });
  ["pitch", "compressor", "eq", "delay", "reverb"].forEach((eff) =>
    setSectionDisabled(eff, !settings.enabled[eff])
  );
  document.getElementById("compModel").value = settings.compressor.model;
  document.getElementById("delayModel").value = settings.delay.model;
  document.getElementById("reverbModel").value = settings.reverb.model;
  drawEqCurve();
}

// ---------- 開始 / 停止 / 狀態 ----------
function setActiveUI(active, info) {
  capturing = active;
  const btn = document.getElementById("toggleBtn");
  const line = document.getElementById("statusline");
  const text = document.getElementById("statusText");
  const fav = document.getElementById("capFav");
  const meter = document.getElementById("meter");

  btn.textContent = active ? "停止" : "開始";
  btn.classList.toggle("active", active);
  line.classList.remove("error");

  if (active) {
    line.classList.add("on");
    text.textContent = info?.title ? `處理中：${info.title}` : "處理中";
    if (info?.favIconUrl) {
      fav.src = info.favIconUrl;
      fav.classList.remove("hidden");
    } else {
      fav.classList.add("hidden");
    }
    meter.classList.remove("hidden");
    startMeter();
  } else {
    line.classList.remove("on");
    text.textContent = "▶ 按「開始」擷取目前分頁音訊";
    fav.classList.add("hidden");
    meter.classList.add("hidden");
    stopMeter();
  }
}

function setStatusError(msg) {
  const line = document.getElementById("statusline");
  line.classList.remove("on");
  line.classList.add("error");
  document.getElementById("statusText").textContent = msg || "啟動失敗";
  document.getElementById("capFav").classList.add("hidden");
}

async function refreshStatus() {
  try {
    const res = await chrome.runtime.sendMessage({ target: "sw", type: "getStatus" });
    setActiveUI(!!res?.active, res);
  } catch {
    setActiveUI(false);
  }
}

async function onToggle() {
  const btn = document.getElementById("toggleBtn");
  btn.disabled = true;
  try {
    if (capturing) {
      await chrome.runtime.sendMessage({ target: "sw", type: "stop" });
      setActiveUI(false);
    } else {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const res = await chrome.runtime.sendMessage({
        target: "sw",
        type: "start",
        tabId: tab?.id,
        title: tab?.title,
        favIconUrl: tab?.favIconUrl,
      });
      if (res?.ok) setActiveUI(true, { title: tab?.title, favIconUrl: tab?.favIconUrl });
      else setStatusError(res?.error);
    }
  } catch (e) {
    setStatusError(String(e?.message || e));
  } finally {
    btn.disabled = false;
  }
}

function onReset() {
  settings = structuredClone(DEFAULT_SETTINGS);
  applySettingsToUI();
  document.getElementById("eqPreset").value = "flat";
  saveDebounced();
  chrome.runtime
    .sendMessage({ target: "offscreen", type: "applySettings", settings })
    .catch(() => {});
}

// ---------- 初始化 ----------
async function init() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  settings = mergeSettings(data[STORAGE_KEY]);
  buildEq();
  wireControls();
  wireAccordion();
  applySettingsToUI();
  await refreshStatus();
  document.getElementById("toggleBtn").addEventListener("click", onToggle);
  document.getElementById("resetBtn").addEventListener("click", onReset);
}

init();
