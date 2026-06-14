# 🎚️ 簡易混音器 Simple Mixer（Chrome Extension）

對**目前分頁播放的音訊**進行即時混音處理的 Chrome 擴充功能，內建四種效果：
**Compressor（動態壓縮）**、**Equalizer（10 段等化器）**、**Reverb（殘響）**、**Delay（延遲/回音）**。

適用於 YouTube、Spotify Web、SoundCloud 等任何在分頁中播放聲音的網站。

---

## ✨ 功能

| 效果 | 控制項 | 說明 |
|------|--------|------|
| **Pitch · 調Key** | 移調 −12 ~ +12 半音 | 變調不變速；以 SoundTouch（WSOLA）跑在 AudioWorklet，0 半音時乾淨旁通 |
| **Equalizer** | 10 段增益（±12 dB）＋預設集 | 31Hz–16kHz peaking 濾波器；內建 Flat / Bass Boost / Treble / 人聲 / V 型 預設 |
| **Compressor** | 型號 + Threshold / Ratio / Attack / Release / Makeup | 4 款致敬型號：VCA / FET / Opto / Bus Glue |
| **Delay** | 型號 + 時間 / 回授 / 混合量 | 4 款致敬型號：Digital / Tape / Analog / Ping-Pong |
| **Reverb** | 型號 + 混合量 / 殘響長度 | 4 款致敬型號：Room / Hall / Plate / Spring |
| **Master** | 輸出音量 / Bypass | Bypass 可即時 A/B 比較有無效果 |

- **經典致敬型號**：每個 Compressor / Delay / Reverb 都可在標題列切換「致敬款」（character / inspired-by，非位元級複製，命名採通用詞）。
  - **Compressor**：FET（快狠帶諧波）、Opto（慢而滑順）、VCA（乾淨有力）、Bus Glue（輕壓黏合）—— 以 knee/attack/release + `WaveShaper` 飽和塑造個性，切換型號會把特性套到滑桿。
  - **Delay**：Tape（LFO wow/flutter + 回授低通 + 磁帶飽和）、Analog（暗、頻寬受限）、Ping-Pong（立體聲交叉回授）、Digital（乾淨）。
  - **Reverb**：Plate（明亮高密度）、Hall、Room（含早期反射）、Spring —— 以不同輪廓合成脈衝響應。
- **可收合分區介面**：每個效果是一個可展開/收合的區塊，一次專注一區、易於總覽。
- **即時輸出音量表**：頂部顯示峰值電平（接近破音轉黃/紅），即時確認效果運作。
- **EQ 頻響曲線**：把 10 段增益畫成一條曲線，調 EQ 從盲調變直覺。
- **顯示擷取中的分頁**：狀態列顯示正在處理的分頁 favicon 與標題。
- 每個效果都有**獨立啟用開關**，停用時該區塊會變灰，設定值仍保留。
- 輸出端內建**限幅器（limiter）**，避免 EQ 增益或音量推太高造成破音。
- 預設值刻意「不染色」（EQ 全 0 dB、Delay/Reverb 混合 0%、Compressor ratio 1），開啟時聲音與原始一致，再依需求調整。
- 設定會自動保存（`chrome.storage.local`），下次開啟自動還原。
- 關閉彈出視窗後，音訊處理仍**持續運作**（狀態存於 `chrome.storage.session`，service worker 被回收也不會與實際脫鉤）。

---

## 📦 安裝（載入未封裝項目）

本擴充功能為**原生 JavaScript、免建置**，無需 npm 或打包工具：

1. 開啟 Chrome，前往 `chrome://extensions`
2. 開啟右上角的「**開發人員模式**」
3. 點「**載入未封裝項目**」，選擇本專案資料夾 `equalizer/`
4. 工具列出現 🎚️ 圖示即安裝成功

---

## ▶️ 使用方式

1. 在任一分頁開始播放聲音（例如 YouTube 影片）
2. 點擊工具列的 🎚️ 圖示開啟控制面板
3. 按「**開始**」擷取該分頁音訊（圖示會顯示綠色 `ON` 徽章）
4. 拉動各效果滑桿即可**即時**聽到變化
5. 按「**停止**」結束處理，聲音回到未處理狀態

> 💡 開始擷取後若覺得沒聲音，請確認分頁本身正在播放，且系統音量正常。

---

## 🏗️ 架構

Manifest V3 無法在 service worker 直接使用 `AudioContext`，且彈出視窗一關閉就會被銷毀。
因此音訊處理放在常駐的 **offscreen document**，確保面板關閉後效果仍持續。

```
[點擊圖示 → popup 開啟，按「開始」]
        │
        ▼
service-worker.js
  ├─ 確保 offscreen document 存在
  ├─ chrome.tabCapture.getMediaStreamId({ targetTabId })
  └─ 傳 streamId 給 offscreen
        ▼
offscreen.js（常駐音訊處理）
  ├─ getUserMedia 擷取分頁音訊
  └─ AudioContext + 音效鏈 → 喇叭
        ▲
        │ 即時參數更新（chrome.runtime.sendMessage）
popup.js  ←→ chrome.storage.local（保存設定）
```

**音效鏈順序**：
```
source → EQ(10 段 BiquadFilter) → Compressor → Makeup → Delay(dry/wet)
       → Reverb(dry/wet) → masterGain → Limiter → destination
```

### 檔案結構

```
equalizer/
├── manifest.json          MV3 設定（權限、action、background、icons）
├── service-worker.js      管理 offscreen 與 tabCapture、維護 capture 狀態與徽章
├── offscreen.html         載入 offscreen.js 的最小頁面
├── offscreen.js           getUserMedia → Mixer → 喇叭、處理參數訊息
├── lib/
│   └── audio-graph.js     核心：Mixer class 與音效鏈建立/更新邏輯
├── popup.html             控制面板結構
├── popup.css              深色混音面板樣式
├── popup.js               UI 邏輯、設定還原、即時傳參數
├── icons/                 16 / 48 / 128 px 圖示
└── README.md
```

---

## 🔐 權限說明

| 權限 | 用途 |
|------|------|
| `tabCapture` | 擷取目前分頁的音訊 |
| `offscreen` | 建立常駐的音訊處理環境 |
| `storage` | 保存與還原效果設定 |
| `activeTab` | 取得使用者目前操作的分頁以進行擷取 |

本擴充功能**不會**蒐集、上傳或外傳任何音訊或個人資料，所有處理皆在本機完成。

---

## ⚠️ 已知限制

- **DRM 保護內容**（如部分 Netflix、Disney+）可能無法擷取，屬瀏覽器限制，非本擴充缺陷。
- 一次僅擷取**一個分頁**；要切換到其他分頁處理，請先「停止」再於新分頁「開始」。
- 擷取期間，分頁原始音訊會由本擴充接管後再送回喇叭，這是 `tabCapture` 的正常行為。

---

## 🛠️ 開發與除錯

- 修改程式碼後，到 `chrome://extensions` 點該擴充功能的「**重新載入**」即可生效。
- 除錯主控台：
  - **Service worker**：擴充功能卡片上的「Service Worker」連結
  - **Offscreen / Popup**：分別於對應視窗按右鍵 →「檢查」
- 核心音訊邏輯集中在 `lib/audio-graph.js` 的 `Mixer` class，與 Chrome API 解耦，方便單獨調整或測試。

---

## 📦 第三方

- **調Key 移調**使用 [SoundTouchJS](https://github.com/cutterbl/SoundTouchJS)（SoundTouch，作者 Olli Parviainen 等），授權 **LGPL-2.1**。原始程式已內聯於 `pitch-worklet.js` 並保留版權聲明。

## 📄 授權

MIT（不含上述第三方部分）
