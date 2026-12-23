(() => {
  if (window.__amplifyInjected) return;
  window.__amplifyInjected = true;

  const RAMP_TIME = 0.05;
  const FFT_SIZE = 64;
  const BYPASS = { type: "highpass", frequency: 0, q: 1, gain: 0 };

  let audioCtx = null;
  const boostedElements = new WeakMap();
  let currentGain = 1.0;
  let currentEQ = [BYPASS, BYPASS];
  let eqActive = false;
  let normalizeEnabled = false;

  // Debug log: off unless turned on from the popup's "Debug log" page.
  let debug = false;
  function log(event, data) {
    if (debug) chrome.runtime.sendMessage({ action: "log", event, data }, () => void chrome.runtime.lastError);
  }
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.debug) debug = !!changes.debug.newValue;
  });

  function getAudioContext() {
    if (!audioCtx || audioCtx.state === "closed") audioCtx = new AudioContext();
    if (audioCtx.state === "suspended") audioCtx.resume();
    return audioCtx;
  }

  function smoothSetGain(gainNode, value) {
    const ctx = getAudioContext();
    const now = ctx.currentTime;
    gainNode.gain.cancelScheduledValues(now);
    gainNode.gain.setValueAtTime(gainNode.gain.value, now);
    gainNode.gain.linearRampToValueAtTime(value, now + RAMP_TIME);
  }

  function applyFilterSettings(filter, cfg) {
    if (!cfg || !cfg.type) return;
    filter.type = cfg.type;
    filter.frequency.value = cfg.frequency || 0;
    filter.Q.value = cfg.q || 1;
    filter.gain.value = cfg.gain || 0;
  }

  // Browsers refuse to start audio processing in a frame the user has not
  // touched yet, so hooking waits for a click, a key press or audible playback.
  const GESTURES = ["mousedown", "pointerup", "keydown", "touchend"];
  const MEDIA_EVENTS = ["play", "playing", "volumechange"];
  const waiting = new WeakSet();
  let watchingGestures = false;

  function wantsHook() {
    return currentGain !== 1.0 || normalizeEnabled || eqActive;
  }

  function canStartAudio(el) {
    const activation = navigator.userActivation;
    if (!activation || activation.hasBeenActive) return true;
    return !el.paused && !el.muted;
  }

  function onGesture() {
    if (!navigator.userActivation.hasBeenActive) return;
    GESTURES.forEach((type) => window.removeEventListener(type, onGesture, true));
    watchingGestures = false;
    if (wantsHook()) hookAll();
  }

  function hookWhenAllowed(el) {
    if (!watchingGestures) {
      watchingGestures = true;
      GESTURES.forEach((type) => window.addEventListener(type, onGesture, true));
    }
    if (waiting.has(el)) return;
    waiting.add(el);
    log("hook-waiting", { tag: el.tagName });
    const retry = () => {
      if (!canStartAudio(el)) return;
      MEDIA_EVENTS.forEach((type) => el.removeEventListener(type, retry));
      waiting.delete(el);
      if (wantsHook()) boostElement(el);
    };
    MEDIA_EVENTS.forEach((type) => el.addEventListener(type, retry));
  }

  function boostElement(el) {
    if (boostedElements.has(el)) return boostedElements.get(el);
    if (!canStartAudio(el)) {
      hookWhenAllowed(el);
      return null;
    }
    try {
      const ctx = getAudioContext();
      const source = ctx.createMediaElementSource(el);
      const gainNode = ctx.createGain();
      gainNode.gain.value = currentGain;
      const biquad1 = ctx.createBiquadFilter();
      const biquad2 = ctx.createBiquadFilter();
      applyFilterSettings(biquad1, currentEQ[0]);
      applyFilterSettings(biquad2, currentEQ[1]);
      const compressor = ctx.createDynamicsCompressor();
      if (normalizeEnabled) {
        compressor.threshold.value = -24; compressor.knee.value = 30;
        compressor.ratio.value = 12; compressor.attack.value = 0.003;
        compressor.release.value = 0.25;
      } else {
        compressor.threshold.value = 0; compressor.ratio.value = 1;
      }
      const analyser = ctx.createAnalyser();
      analyser.fftSize = FFT_SIZE;
      source.connect(gainNode);
      gainNode.connect(biquad1);
      biquad1.connect(biquad2);
      biquad2.connect(compressor);
      compressor.connect(analyser);
      analyser.connect(ctx.destination);
      const state = { source, gainNode, biquad1, biquad2, compressor, analyser };
      boostedElements.set(el, state);
      // A context made before the first click starts suspended; wake it on play.
      el.addEventListener("play", () => log("play", { audio: getAudioContext().state }));
      log("hooked", { tag: el.tagName, audio: ctx.state, gain: currentGain });
      return state;
    } catch (e) {
      log("hook-failed", { tag: el.tagName, error: `${e.name}: ${e.message}` });
      return null;
    }
  }

  function hookAll() {
    document.querySelectorAll("video, audio").forEach(el => {
      if (!boostedElements.has(el)) boostElement(el);
    });
  }

  function forEachState(fn) {
    document.querySelectorAll("video, audio").forEach(el => {
      const state = boostedElements.get(el);
      if (state) fn(state);
    });
  }

  function setVolume(multiplier) {
    currentGain = multiplier;
    if (multiplier !== 1.0) hookAll();
    forEachState(s => smoothSetGain(s.gainNode, multiplier));
  }

  function setEQ(eq) {
    currentEQ = Array.isArray(eq) ? eq : [BYPASS, BYPASS];
    eqActive = currentEQ[0].type !== "highpass" || currentEQ[0].frequency !== 0 ||
               currentEQ[1].type !== "highpass" || currentEQ[1].frequency !== 0;
    if (eqActive) hookAll();
    forEachState(s => {
      applyFilterSettings(s.biquad1, eq[0]);
      applyFilterSettings(s.biquad2, eq[1]);
    });
  }

  function setNormalize(enabled) {
    normalizeEnabled = enabled;
    if (enabled) hookAll();
    forEachState(s => {
      if (enabled) {
        s.compressor.threshold.value = -24; s.compressor.knee.value = 30;
        s.compressor.ratio.value = 12; s.compressor.attack.value = 0.003;
        s.compressor.release.value = 0.25;
      } else {
        s.compressor.threshold.value = 0; s.compressor.ratio.value = 1;
      }
    });
  }

  function getAnalyserData() {
    let data = null;
    document.querySelectorAll("video, audio").forEach(el => {
      if (data) return;
      const state = boostedElements.get(el);
      if (state && state.analyser) {
        const bufferLength = state.analyser.frequencyBinCount;
        const dataArray = new Uint8Array(bufferLength);
        state.analyser.getByteFrequencyData(dataArray);
        data = { dataArray: Array.from(dataArray), bufferLength };
      }
    });
    return data;
  }

  // A frame that loads after the page (an embedded player) has missed every
  // earlier message, so it asks for the tab's state once it has a player.
  const videos = document.getElementsByTagName("video");
  const audios = document.getElementsByTagName("audio");
  let asked = false;
  let changedWhileAsking = false;

  function askTabState() {
    asked = true;
    changedWhileAsking = false;
    log("ask");
    chrome.runtime.sendMessage({ action: "getTabState" }, (resp) => {
      if (chrome.runtime.lastError || !resp) {
        log("ask-failed", { error: chrome.runtime.lastError && chrome.runtime.lastError.message });
        return;
      }
      if (changedWhileAsking) { askTabState(); return; }
      log("state", { volume: resp.volume, muted: resp.muted, eq: resp.eqPreset, normalize: resp.normalize });
      if (Array.isArray(resp.eq)) setEQ(resp.eq);
      setNormalize(!!resp.normalize);
      setVolume(resp.muted ? 0 : resp.volume / 100);
    });
  }

  function askOnceThereIsMedia() {
    if (!asked && (videos.length > 0 || audios.length > 0)) askTabState();
  }

  const observer = new MutationObserver(() => {
    askOnceThereIsMedia();
    if (currentGain !== 1.0 || normalizeEnabled || eqActive) {
      hookAll();
    }
  });
  observer.observe(document.body || document.documentElement, {
    childList: true, subtree: true
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.action === "setVolume" || msg.action === "setEQ" || msg.action === "setNormalize") {
      changedWhileAsking = true;
      log("push", { action: msg.action, value: msg.action === "setEQ" ? undefined : msg.value ?? msg.enabled });
    }
    if (msg.action === "setVolume") {
      setVolume(msg.value / 100);
      sendResponse({ ok: true });
    }
    if (msg.action === "setEQ") {
      setEQ(msg.eq);
      sendResponse({ ok: true });
    }
    if (msg.action === "setNormalize") {
      setNormalize(msg.enabled);
      sendResponse({ ok: true });
    }
    // With all_frames, only the frame that owns media answers read queries,
    // otherwise the empty top frame wins the race and the popup shows "No audio".
    const hasMedia = document.querySelector("video, audio") !== null;
    if (msg.action === "getAnalyserData") {
      if (!hasMedia) return false;
      sendResponse(getAnalyserData());
    }
    if (msg.action === "getMediaInfo") {
      if (!hasMedia) return false;
      const meta = navigator.mediaSession && navigator.mediaSession.metadata;
      const media = document.querySelector("video, audio");
      sendResponse({
        title: (meta && meta.title) || document.title || null,
        artist: (meta && meta.artist) || null,
        paused: media ? media.paused : true
      });
    }
    if (msg.action === "getStatus") {
      sendResponse({
        injected: true,
        active: document.querySelectorAll("video, audio").length > 0,
        gain: currentGain,
        mediaCount: document.querySelectorAll("video, audio").length
      });
    }
  });

  // Read the debug switch first so the first "ask" is recorded too.
  chrome.storage.local.get({ debug: false }, (d) => {
    debug = !chrome.runtime.lastError && !!(d && d.debug);
    askOnceThereIsMedia();
  });
})();
