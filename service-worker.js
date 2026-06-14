// service-worker.js — 管理 offscreen document 與 tabCapture 生命週期
// capture 狀態存於 chrome.storage.session，避免 worker 被回收後「失憶」導致狀態與實際不符。

const STATE_KEY = "captureState";
const SETTINGS_KEY = "mixerSettings"; // offscreen 無法讀 storage，改由 SW 代讀後夾帶

async function getState() {
  const d = await chrome.storage.session.get(STATE_KEY);
  return d[STATE_KEY] || { active: false, tabId: null, title: "", favIconUrl: "" };
}
async function setState(state) {
  await chrome.storage.session.set({ [STATE_KEY]: state });
  setBadge(state.active);
}

async function ensureOffscreen() {
  const has = await chrome.offscreen.hasDocument();
  if (!has) {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["USER_MEDIA", "AUDIO_PLAYBACK"],
      justification: "即時處理分頁音訊（混音器效果）並送回喇叭。",
    });
  }
}

function setBadge(active) {
  chrome.action.setBadgeText({ text: active ? "ON" : "" });
  chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
}

async function startCapture({ tabId, title = "", favIconUrl = "" }) {
  if (!tabId) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id;
    title = tab?.title || "";
    favIconUrl = tab?.favIconUrl || "";
  }
  if (!tabId) throw new Error("找不到目前分頁");

  await ensureOffscreen();
  // 關鍵：先請 offscreen 釋放任何既有擷取串流，否則同一分頁殘留的串流會讓
  // getMediaStreamId 立即丟出 "Cannot capture a tab with an active stream."
  await chrome.runtime.sendMessage({ target: "offscreen", type: "stop" }).catch(() => {});

  const { [SETTINGS_KEY]: settings } = await chrome.storage.local.get(SETTINGS_KEY);
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  const resp = await chrome.runtime.sendMessage({ target: "offscreen", type: "start", streamId, tabId, settings });
  if (!resp?.ok) throw new Error(resp?.error || "offscreen 啟動失敗");

  await setState({ active: true, tabId, title, favIconUrl });
  return { ok: true, tabId };
}

async function stopCapture() {
  await chrome.runtime.sendMessage({ target: "offscreen", type: "stop" }).catch(() => {});
  await setState({ active: false, tabId: null });
  return { ok: true };
}

// getStatus 以實際 offscreen 是否存在來校正持久化狀態
async function queryStatus() {
  const st = await getState();
  if (st.active && !(await chrome.offscreen.hasDocument())) {
    await setState({ active: false, tabId: null });
    return { ok: true, active: false, tabId: null };
  }
  return { ok: true, ...st };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== "sw") return; // 只處理給 SW 的訊息

  switch (msg.type) {
    case "start":
      startCapture(msg)
        .then(sendResponse)
        .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      return true; // 非同步回應

    case "stop":
      stopCapture().then(sendResponse);
      return true;

    case "getStatus":
      queryStatus().then(sendResponse);
      return true;

    case "captureEnded":
      // offscreen 偵測到音訊軌結束（例如分頁關閉）
      setState({ active: false, tabId: null });
      break;
  }
});
