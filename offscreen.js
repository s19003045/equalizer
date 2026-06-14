// offscreen.js — 常駐音訊處理環境
// 接收 streamId → getUserMedia 擷取分頁音訊 → 建立 Mixer 音效鏈 → 送回喇叭。

// 注意：offscreen document 不提供 chrome.storage，設定一律由 service worker 透過訊息夾帶。
import { Mixer, PITCH_WORKLET_FILE } from "./lib/audio-graph.js";

let ctx = null;
let mixer = null;
let stream = null;
let sourceNode = null;

async function handleStart(streamId, settings) {
  await handleStop(); // 清掉前一次擷取（若有）

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    });

    ctx = new AudioContext();
    // 載入 SoundTouch 移調 worklet（失敗則移調停用，其他效果照常）
    try {
      await ctx.audioWorklet.addModule(chrome.runtime.getURL(PITCH_WORKLET_FILE));
    } catch (e) {
      console.warn("pitch worklet 載入失敗，移調功能停用：", e);
    }
    sourceNode = ctx.createMediaStreamSource(stream);
    mixer = new Mixer(ctx, sourceNode);
    mixer.applySettings(settings); // applySettings 內部會 mergeSettings，settings 為 undefined 也安全
    await ctx.resume();

    // 分頁關閉或音訊軌結束時通知 SW 重置狀態
    stream.getAudioTracks().forEach((track) => {
      track.addEventListener("ended", () => {
        chrome.runtime.sendMessage({ target: "sw", type: "captureEnded" }).catch(() => {});
        handleStop();
      });
    });
  } catch (e) {
    await handleStop(); // 失敗時清乾淨，不留半開串流
    throw e;
  }
}

async function handleStop() {
  if (mixer) {
    mixer.disconnect();
    mixer = null;
  }
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  sourceNode = null;
  if (ctx) {
    await ctx.close().catch(() => {});
    ctx = null;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return; // 只處理給 offscreen 的訊息

  switch (msg.type) {
    case "start":
      handleStart(msg.streamId, msg.settings)
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      return true; // 非同步回應

    case "stop":
      handleStop().then(() => sendResponse({ ok: true }));
      return true;

    case "updateParam":
      // capture 尚未啟動時 mixer 為 null，直接忽略（設定已存於 storage）
      mixer?.update(msg.effect, msg.param, msg.value);
      break;

    case "applySettings":
      // 一次套用整組設定（例如 popup 按「重設」）
      mixer?.applySettings(msg.settings);
      break;

    case "getLevel":
      // popup 的音量表輪詢；同步回應目前峰值
      sendResponse({ level: mixer ? mixer.getLevel() : 0 });
      break;
  }
});
