// audio-graph.js — 純 Web Audio 邏輯（被 offscreen.js 與 popup.js 以 ES module 匯入）
// 不在 module 載入時建立任何 AudioContext，方便 popup 只取用常數而不啟動音訊。

/** 10 段圖形等化器的中心頻率（Hz）。 */
export const EQ_FREQUENCIES = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

/** EQ 預設集（10 段增益，dB）。 */
export const EQ_PRESETS = {
  flat:   [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass:   [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  treble: [0, 0, 0, 0, 0, 1, 2, 4, 5, 6],
  vocal:  [-2, -1, 0, 2, 4, 4, 3, 1, 0, -1],
  vshape: [5, 4, 2, 0, -2, -2, 0, 2, 4, 5],
};

// ---- 經典款「致敬」型號（character / inspired-by，非位元級複製）----

/** Compressor 型號：preset 套到滑桿，knee/drive 為隱藏個性參數。 */
export const COMP_MODELS = {
  vca:  { label: "VCA",      knee: 6,  drive: 0.0,  preset: { threshold: -18, ratio: 4, attack: 0.003, release: 0.1 } },
  fet:  { label: "FET",      knee: 0,  drive: 0.35, preset: { threshold: -16, ratio: 8, attack: 0.0005, release: 0.08 } },
  opto: { label: "Opto",     knee: 30, drive: 0.12, preset: { threshold: -22, ratio: 3, attack: 0.02, release: 0.4 } },
  bus:  { label: "Bus Glue", knee: 12, drive: 0.05, preset: { threshold: -20, ratio: 2, attack: 0.01, release: 0.25 } },
};

/** Delay 型號：以回授內音色濾波 + 飽和 + LFO 調變 + 立體聲乒乓塑造個性。 */
export const DELAY_MODELS = {
  digital:  { label: "Digital",   toneHz: 20000, drive: 0,    lfoDepth: 0,      lfoRate: 0,   pingpong: false },
  tape:     { label: "Tape",      toneHz: 3500,  drive: 0.4,  lfoDepth: 0.0025, lfoRate: 0.6, pingpong: false },
  analog:   { label: "Analog",    toneHz: 2200,  drive: 0.2,  lfoDepth: 0.0008, lfoRate: 0.3, pingpong: false },
  pingpong: { label: "Ping-Pong", toneHz: 8000,  drive: 0.05, lfoDepth: 0,      lfoRate: 0,   pingpong: true },
};

/** Reverb 型號：preset 套到滑桿（衰減/預延遲/高低切/寬度），early/spring 影響 IR 合成。 */
export const REVERB_MODELS = {
  room:   { label: "Room",   early: true,  preset: { decay: 2.6, preDelay: 0.008, highCut: 9000,  lowCut: 120, width: 0.7 } },
  hall:   { label: "Hall",                 preset: { decay: 2.0, preDelay: 0.025, highCut: 7500,  lowCut: 90,  width: 1.0 } },
  plate:  { label: "Plate",                preset: { decay: 1.6, preDelay: 0.004, highCut: 14000, lowCut: 200, width: 0.85 } },
  spring: { label: "Spring", spring: true, preset: { decay: 3.0, preDelay: 0.0,   highCut: 6000,  lowCut: 300, width: 0.5 } },
};

/** 預設值刻意「不染色」：EQ 全 0dB、delay/reverb 混合 0%、compressor ratio 1。 */
export const DEFAULT_SETTINGS = {
  master: { gain: 1.0, bypass: false },
  enabled: { pitch: true, compressor: true, eq: true, delay: true, reverb: true },
  pitch: { semitones: 0 }, // 調Key：-12 ~ +12 半音
  compressor: { model: "vca", threshold: -24, ratio: 1, attack: 0.01, release: 0.25, makeup: 0 },
  eq: EQ_FREQUENCIES.map(() => 0), // 10 個增益值（dB）
  delay: { model: "digital", time: 0.3, feedback: 0.3, mix: 0 },
  reverb: { model: "hall", mix: 0, seconds: 2.0, preDelay: 0.025, highCut: 7500, lowCut: 90, decay: 2.0, width: 1.0 },
};

/** 深拷貝並把使用者設定合併到預設值之上，避免缺欄位。 */
export function mergeSettings(saved) {
  const base = structuredClone(DEFAULT_SETTINGS);
  if (!saved) return base;
  return {
    master: { ...base.master, ...(saved.master || {}) },
    enabled: { ...base.enabled, ...(saved.enabled || {}) },
    pitch: { ...base.pitch, ...(saved.pitch || {}) },
    compressor: { ...base.compressor, ...(saved.compressor || {}) },
    eq: Array.isArray(saved.eq) ? base.eq.map((v, i) => saved.eq[i] ?? v) : base.eq,
    delay: { ...base.delay, ...(saved.delay || {}) },
    reverb: { ...base.reverb, ...(saved.reverb || {}) },
  };
}

/** tanh 軟削波曲線；drive 0 時回傳 null（透明）。 */
function makeSaturationCurve(drive) {
  if (!drive || drive <= 0) return null;
  const n = 1024;
  const curve = new Float32Array(n);
  const k = 1 + drive * 12;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(k * x) / Math.tanh(k);
  }
  return curve;
}

/** 合成殘響脈衝響應：衰減白噪音 + 固定擴散平滑；音色交由 wet 路徑的高/低切濾波即時控制。 */
export function createReverbImpulse(ctx, profile = REVERB_MODELS.hall, seconds = 2, decay = 2) {
  const rate = ctx.sampleRate;
  const len = Math.max(1, Math.floor(seconds * rate));
  const buf = ctx.createBuffer(2, len, rate);
  const smooth = 0.6; // 固定內部擴散密度
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let prev = 0;
    for (let i = 0; i < len; i++) {
      const t = i / len;
      const white = Math.random() * 2 - 1;
      prev = smooth * white + (1 - smooth) * prev; // 一階低通增加密度
      d[i] = prev * Math.pow(1 - t, decay); // decay 控制尾巴衰減速度
    }
    if (profile.early) {
      // 房間早期反射
      [0.007, 0.013, 0.021, 0.031, 0.043].forEach((et) => {
        const idx = Math.floor(et * rate);
        if (idx < len) d[idx] += (Math.random() * 2 - 1) * 0.6;
      });
    }
    if (profile.spring) {
      // 彈簧的金屬週期感（粗略近似）
      const period = Math.max(1, Math.floor(rate / 120));
      for (let i = period; i < len; i += period) {
        d[i] += (Math.random() * 2 - 1) * 0.3 * Math.pow(1 - i / len, 2);
      }
    }
  }
  return buf;
}

const SMOOTH = 0.02; // setTargetAtTime 時間常數，避免參數跳變爆音
const dbToGain = (db) => Math.pow(10, db / 20);

// 即時移調改用 SoundTouch（WSOLA）跑在 AudioWorklet（pitch-worklet.js）。
// 名稱：'pitch-shifter'；需先在 AudioContext 上 await audioWorklet.addModule(...) 才能建立節點。
export const PITCH_WORKLET_NAME = "pitch-shifter";
export const PITCH_WORKLET_FILE = "pitch-worklet.js";

/**
 * 整條混音器音效鏈。
 * source → EQ(10) → Compressor → Sat → Makeup → Delay(立體聲，可乒乓) → Reverb → master → Limiter → dest
 * Mixer 持有完整 settings（含 enabled 與各效果 model），統一計算實際套用值。
 */
export class Mixer {
  constructor(ctx, source) {
    this.ctx = ctx;
    this.source = source;
    this.settings = structuredClone(DEFAULT_SETTINGS);
    this._build();
  }

  _build() {
    const ctx = this.ctx;

    // --- EQ：10 段 peaking BiquadFilter 串聯 ---
    this.eqBands = EQ_FREQUENCIES.map((freq) => {
      const f = ctx.createBiquadFilter();
      f.type = "peaking";
      f.frequency.value = freq;
      f.Q.value = 1.0;
      f.gain.value = 0;
      return f;
    });
    for (let i = 0; i < this.eqBands.length - 1; i++) this.eqBands[i].connect(this.eqBands[i + 1]);
    const eqOut = this.eqBands[this.eqBands.length - 1];

    // --- Compressor + 飽和（型號個性）+ Makeup ---
    this.compressor = ctx.createDynamicsCompressor();
    this.compSat = ctx.createWaveShaper();
    this.compSat.curve = null;
    this.makeupGain = ctx.createGain();
    eqOut.connect(this.compressor).connect(this.compSat).connect(this.makeupGain);

    // --- Delay 區塊（立體聲雙延遲線，可切乒乓）---
    this.delayBus = ctx.createGain();
    this.makeupGain.connect(this.delayBus);
    this.delayDry = ctx.createGain();
    this.delayDry.gain.value = 1;
    this.delayOut = ctx.createGain();
    this.delayBus.connect(this.delayDry).connect(this.delayOut);

    this.delayWetIn = ctx.createGain(); // wet 送出匯流排
    this.delayBus.connect(this.delayWetIn);
    this.delayL = ctx.createDelay(2.0);
    this.delayR = ctx.createDelay(2.0);
    this.toneL = ctx.createBiquadFilter();
    this.toneR = ctx.createBiquadFilter();
    this.toneL.type = this.toneR.type = "lowpass";
    this.toneL.frequency.value = this.toneR.frequency.value = 20000;
    this.fbL = ctx.createGain();
    this.fbR = ctx.createGain();
    this.panL = ctx.createStereoPanner();
    this.panR = ctx.createStereoPanner();
    this.panL.pan.value = -1;
    this.panR.pan.value = 1;
    this.wetSum = ctx.createGain();
    this.delaySat = ctx.createWaveShaper();
    this.delaySat.curve = null;
    this.delayWet = ctx.createGain();
    this.delayWet.gain.value = 0;

    // 固定連線：延遲線 → 回授濾波/增益、→ 聲相 → wetSum
    this.delayL.connect(this.toneL).connect(this.fbL);
    this.delayR.connect(this.toneR).connect(this.fbR);
    this.delayL.connect(this.panL).connect(this.wetSum);
    this.delayR.connect(this.panR).connect(this.wetSum);
    this.wetSum.connect(this.delaySat).connect(this.delayWet).connect(this.delayOut);

    // LFO 調變 delayTime（磁帶 wow/flutter）
    this.lfo = ctx.createOscillator();
    this.lfoGain = ctx.createGain();
    this.lfoGain.gain.value = 0;
    this.lfo.frequency.value = 0.5;
    this.lfo.connect(this.lfoGain);
    this.lfoGain.connect(this.delayL.delayTime);
    this.lfoGain.connect(this.delayR.delayTime);
    this.lfo.start();

    this._routeDelay(false); // 初始為一般（非乒乓）

    // --- Reverb 區塊（dry 直通 + wet：preDelay → 低切 → 高切 → convolver → M/S 寬度）---
    this.reverbBus = ctx.createGain();
    this.delayOut.connect(this.reverbBus);
    this.reverbDry = ctx.createGain();
    this.reverbDry.gain.value = 1;
    this.reverbOut = ctx.createGain();
    this.reverbBus.connect(this.reverbDry).connect(this.reverbOut);

    this.reverbPreDelay = ctx.createDelay(0.5);
    this.reverbLowCut = ctx.createBiquadFilter();
    this.reverbLowCut.type = "highpass";
    this.reverbLowCut.frequency.value = 90;
    this.reverbHighCut = ctx.createBiquadFilter();
    this.reverbHighCut.type = "lowpass";
    this.reverbHighCut.frequency.value = 7500;
    this.convolver = ctx.createConvolver();
    this.reverbBus
      .connect(this.reverbPreDelay)
      .connect(this.reverbLowCut)
      .connect(this.reverbHighCut)
      .connect(this.convolver);

    // 立體聲寬度（M/S）：L = mid + w·side, R = mid − w·side
    this.reverbSplit = ctx.createChannelSplitter(2);
    this.reverbMid = ctx.createGain();
    this.reverbMid.gain.value = 0.5;
    this.reverbSideA = ctx.createGain();
    this.reverbSideA.gain.value = 0.5;
    this.reverbSideB = ctx.createGain();
    this.reverbSideB.gain.value = -0.5;
    this.reverbSide = ctx.createGain();
    this.reverbSideW = ctx.createGain(); // +width
    this.reverbSideWneg = ctx.createGain(); // −width
    this.reverbSideWneg.gain.value = -1;
    this.reverbMerge = ctx.createChannelMerger(2);
    this.reverbWet = ctx.createGain();
    this.reverbWet.gain.value = 0;

    this.convolver.connect(this.reverbSplit);
    this.reverbSplit.connect(this.reverbMid, 0);
    this.reverbSplit.connect(this.reverbMid, 1);
    this.reverbSplit.connect(this.reverbSideA, 0);
    this.reverbSplit.connect(this.reverbSideB, 1);
    this.reverbSideA.connect(this.reverbSide);
    this.reverbSideB.connect(this.reverbSide);
    this.reverbSide.connect(this.reverbSideW);
    this.reverbSide.connect(this.reverbSideWneg);
    this.reverbMid.connect(this.reverbMerge, 0, 0);
    this.reverbMid.connect(this.reverbMerge, 0, 1);
    this.reverbSideW.connect(this.reverbMerge, 0, 0);
    this.reverbSideWneg.connect(this.reverbMerge, 0, 1);
    this.reverbMerge.connect(this.reverbWet).connect(this.reverbOut);
    this._regenReverb();

    // --- Master + 輸出限幅器（防破音）+ 音量表分接 ---
    this.masterGain = ctx.createGain();
    this.reverbOut.connect(this.masterGain);
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -1.0;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.003;
    this.limiter.release.value = 0.1;
    this.masterGain.connect(this.limiter).connect(ctx.destination);
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 256;
    this.limiter.connect(this.analyser);

    // 移調器置於最前端：source → Pitch → EQ → …
    this._buildPitch();
    this.pitchOut.connect(this.eqBands[0]);
    this.source.connect(this.pitchIn);
  }

  /**
   * 移調：dry 直通 + wet 走 SoundTouch AudioWorklet。
   * 需先在此 AudioContext 上 await ctx.audioWorklet.addModule(pitch-worklet.js)；
   * 若 worklet 不可用，pitchNode 為 null，移調停用但其他效果不受影響。
   */
  _buildPitch() {
    const ctx = this.ctx;
    this.pitchIn = ctx.createGain();
    this.pitchOut = ctx.createGain();
    this.pitchDry = ctx.createGain();
    this.pitchDry.gain.value = 1;
    this.pitchWet = ctx.createGain();
    this.pitchWet.gain.value = 0;
    this.pitchIn.connect(this.pitchDry).connect(this.pitchOut);
    this.pitchWet.connect(this.pitchOut);

    try {
      this.pitchNode = new AudioWorkletNode(ctx, PITCH_WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: "explicit",
      });
      this.pitchIn.connect(this.pitchNode).connect(this.pitchWet);
    } catch (e) {
      this.pitchNode = null; // 未 addModule 或不支援
    }
  }

  _applyPitch() {
    const semis = this.settings.pitch.semitones;
    const active = this.settings.enabled.pitch && semis !== 0 && !!this.pitchNode;
    if (this.pitchNode) this.pitchNode.port.postMessage({ semitones: active ? semis : 0 });
    this._set(this.pitchWet.gain, active ? 1 : 0);
    this._set(this.pitchDry.gain, active ? 0 : 1);
  }

  /** 設定延遲回授路由：乒乓為 L/R 交叉，一般為各自自我回授。 */
  _routeDelay(pingpong) {
    this.delayWetIn.disconnect();
    this.fbL.disconnect();
    this.fbR.disconnect();
    if (pingpong) {
      this.delayWetIn.connect(this.delayL);
      this.fbL.connect(this.delayR);
      this.fbR.connect(this.delayL);
    } else {
      this.delayWetIn.connect(this.delayL);
      this.delayWetIn.connect(this.delayR);
      this.fbL.connect(this.delayL);
      this.fbR.connect(this.delayR);
    }
  }

  _regenReverb() {
    const r = this.settings.reverb;
    const m = REVERB_MODELS[r.model] || REVERB_MODELS.hall;
    this.convolver.buffer = createReverbImpulse(this.ctx, m, r.seconds, r.decay);
  }

  /** 回傳目前輸出的峰值振幅（0~1）。 */
  getLevel() {
    if (!this._levelBuf) this._levelBuf = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(this._levelBuf);
    let peak = 0;
    for (let i = 0; i < this._levelBuf.length; i++) {
      const a = Math.abs(this._levelBuf[i]);
      if (a > peak) peak = a;
    }
    return peak;
  }

  _set(audioParam, value) {
    audioParam.setTargetAtTime(value, this.ctx.currentTime, SMOOTH);
  }

  _write(effect, param, value) {
    if (effect === "eq") this.settings.eq[param] = value;
    else this.settings[effect][param] = value;
  }

  _applyCompModel() {
    const m = COMP_MODELS[this.settings.compressor.model] || COMP_MODELS.vca;
    this._set(this.compressor.knee, m.knee);
    const drive = this.settings.enabled.compressor ? m.drive : 0;
    this.compSat.curve = makeSaturationCurve(drive);
  }

  _applyDelayModel() {
    const m = DELAY_MODELS[this.settings.delay.model] || DELAY_MODELS.digital;
    this._set(this.toneL.frequency, m.toneHz);
    this._set(this.toneR.frequency, m.toneHz);
    this.delaySat.curve = makeSaturationCurve(m.drive);
    this._set(this.lfoGain.gain, m.lfoDepth);
    this._set(this.lfo.frequency, m.lfoRate || 0.0001);
    this._routeDelay(m.pingpong);
  }

  _applyParam(effect, param) {
    const s = this.settings;
    const en = s.enabled;
    switch (effect) {
      case "master":
        if (param === "gain") this._set(this.masterGain.gain, s.master.gain);
        else if (param === "bypass") this._applyBypass();
        break;
      case "pitch":
        this._applyPitch();
        break;
      case "compressor":
        if (param === "model") this._applyCompModel();
        else if (param === "makeup") this._set(this.makeupGain.gain, en.compressor ? dbToGain(s.compressor.makeup) : 1);
        else if (param === "ratio") this._set(this.compressor.ratio, en.compressor ? s.compressor.ratio : 1);
        else if (this.compressor[param] instanceof AudioParam) this._set(this.compressor[param], s.compressor[param]);
        break;
      case "eq":
        this._set(this.eqBands[param].gain, en.eq ? s.eq[param] : 0);
        break;
      case "delay":
        if (param === "model") this._applyDelayModel();
        else if (param === "time") {
          this._set(this.delayL.delayTime, s.delay.time);
          this._set(this.delayR.delayTime, s.delay.time);
        } else if (param === "feedback") {
          const v = en.delay ? s.delay.feedback : 0;
          this._set(this.fbL.gain, v);
          this._set(this.fbR.gain, v);
        } else if (param === "mix") {
          this._set(this.delayWet.gain, en.delay ? s.delay.mix : 0);
        }
        break;
      case "reverb":
        if (param === "mix") this._set(this.reverbWet.gain, en.reverb ? s.reverb.mix : 0);
        else if (param === "preDelay") this._set(this.reverbPreDelay.delayTime, s.reverb.preDelay);
        else if (param === "highCut") this._set(this.reverbHighCut.frequency, s.reverb.highCut);
        else if (param === "lowCut") this._set(this.reverbLowCut.frequency, s.reverb.lowCut);
        else if (param === "width") {
          this._set(this.reverbSideW.gain, s.reverb.width);
          this._set(this.reverbSideWneg.gain, -s.reverb.width);
        } else if (param === "seconds" || param === "decay" || param === "model") {
          this._regenReverb();
        }
        break;
    }
  }

  _applyBypass() {
    this.source.disconnect();
    this.source.connect(this.settings.master.bypass ? this.masterGain : this.pitchIn);
  }

  /** 切換單一效果啟用狀態，並重新套用該效果受影響的參數。 */
  setEnabled(effect, on) {
    this.settings.enabled[effect] = !!on;
    if (effect === "pitch") {
      this._applyPitch();
      return;
    }
    const affected = {
      compressor: ["ratio", "makeup", "model"],
      eq: this.settings.eq.map((_, i) => i),
      delay: ["feedback", "mix"],
      reverb: ["mix"],
    }[effect];
    affected?.forEach((p) => this._applyParam(effect, p));
  }

  /** offscreen 分派的統一入口。 */
  update(effect, param, value) {
    if (effect === "enabled") {
      this.setEnabled(param, value);
      return;
    }
    this._write(effect, param, value);
    this._applyParam(effect, param);
  }

  /** 一次套用整組設定（capture 啟動或重設時用）。 */
  applySettings(s) {
    this.settings = mergeSettings(s);
    this._applyParam("master", "gain");
    this._applyPitch();
    ["model", "threshold", "ratio", "attack", "release", "makeup"].forEach((p) =>
      this._applyParam("compressor", p)
    );
    this.settings.eq.forEach((_, i) => this._applyParam("eq", i));
    ["model", "time", "feedback", "mix"].forEach((p) => this._applyParam("delay", p));
    ["preDelay", "highCut", "lowCut", "width"].forEach((p) => this._applyParam("reverb", p));
    this._applyParam("reverb", "model"); // 重建 IR（已含 seconds + decay）
    this._applyParam("reverb", "mix");
    this._applyBypass();
  }

  /** 拆除所有連線。 */
  disconnect() {
    try {
      this.source.disconnect();
    } catch {}
  }
}
