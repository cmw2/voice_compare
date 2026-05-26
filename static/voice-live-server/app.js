const DEBUG = true;

const LOG_COLORS = {
  WS: "#2196F3",
  EVENT: "#4CAF50",
  SEND: "#FF9800",
  AUDIO: "#9C27B0",
  MIC: "#E91E63",
  TURN: "#00BCD4",
  TOOL: "#795548",
  ERROR: "#F44336",
  STATE: "#607D8B",
  CONN: "#3F51B5",
};

function dbg(category, ...args) {
  if (!DEBUG) {
    return;
  }
  const ts = new Date().toISOString().slice(11, 23);
  console.log(`%c[${ts}][${category}]`, `color: ${LOG_COLORS[category] || "#888"}; font-weight: bold`, ...args);
}

const MODE = "voice-live-server";
const MODE_LABEL = "Mode 1";
const INPUT_SAMPLE_RATE = 24000;
const OUTPUT_SAMPLE_RATE = 24000;
const CAPTURE_BUFFER_SIZE = 2048;
const CAPTURE_WORKLET_PATH = "/assets/pcm-capture-processor.js";
const INITIAL_GREETING_PROMPT = "Greet the user briefly in 1-2 short sentences. Introduce yourself as Rosie and ask what you can help with.";
const MIC_CONSTRAINTS = {
  audio: {
    echoCancellation: true, // Both browser and server echo cancellation for server-mediated pipeline
    noiseSuppression: false, // Server-side azure_deep_noise_suppression handles this
    autoGainControl: true,
  },
};
const COMPARISON_METRICS = [
  { key: "eos_to_first_audio_ms", label: "EOS→First Audio" },
  { key: "tool_duration_ms", label: "Tool" },
  { key: "pre_tool_transport_ms", label: "Pre-tool" },
];
const OPENAI_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"];
const AZURE_NEURAL_VOICES = [
  "en-US-AvaNeural",
  "en-US-AndrewNeural",
  "en-US-EmmaNeural",
  "en-US-BrianNeural",
  "en-US-JennyNeural",
  "en-US-AriaNeural",
];
const AZURE_HD_VOICES = [
  "en-US-Ava:DragonHDLatestNeural",
  "en-US-Andrew:DragonHDLatestNeural",
  "en-US-Emma:DragonHDLatestNeural",
  "en-US-Brian:DragonHDLatestNeural",
];
const NATIVE_AUDIO_MODELS = new Set(["gpt-realtime", "gpt-realtime-mini"]);


const state = {
  connected: false,
  connecting: false,
  expectingDisconnect: false,
  ws: null,
  localStream: null,
  captureContext: null,
  captureSource: null,
  captureSink: null,
  processor: null,
  playbackContext: null,
  playbackCursorTime: 0,
  playbackSources: new Set(),
  pendingAudioChunks: [],
  currentTurnId: null,
  activeResponseId: null,
  closedResponseIds: new Set(),
  turns: [],
  comparisonTurns: [],
  latestMetricsByMode: {},
  turnEvents: {},
  responseTurnIds: {},
  itemTurnIds: {},
  firstAudioSeen: new Set(),
  micMuted: false,
  assistantSpeaking: false,
  lastError: null,
};

const els = {
  connectBtn: document.getElementById("connectBtn"),
  modelSelect: document.getElementById("modelSelect"),
  voiceSelect: document.getElementById("voiceSelect"),
  micBtn: document.getElementById("micBtn"),
  speakerBtn: document.getElementById("speakerBtn"),
  appVersion: document.getElementById("appVersion"),
  errorBanner: document.getElementById("errorBanner"),
  errorTitle: document.getElementById("errorTitle"),
  errorMessage: document.getElementById("errorMessage"),
  errorDismissBtn: document.getElementById("errorDismissBtn"),
  userTranscript: document.getElementById("userTranscript"),
  assistantTranscript: document.getElementById("assistantTranscript"),
  conversationTranscript: document.getElementById("conversationTranscript"),
  copyTranscriptBtn: document.getElementById("copyTranscriptBtn"),
  metricEos: document.getElementById("metricEos"),
  metricTool: document.getElementById("metricTool"),
  metricPreTool: document.getElementById("metricPreTool"),
  metricHistory: document.getElementById("metricHistory"),
  comparisonBody: document.getElementById("comparisonBody"),
};

function uid() {
  return crypto.randomUUID();
}

function nowMs() {
  return performance.now();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

function queueScrollToBottom(element) {
  if (!element) {
    return;
  }
  requestAnimationFrame(() => {
    element.scrollTop = element.scrollHeight;
  });
}

function populateVoiceDropdown(selectedModel) {
  const voiceSelect = els.voiceSelect;
  if (!voiceSelect) return;
  const currentVoice = voiceSelect.value;
  voiceSelect.innerHTML = "";
  const isNativeModel = NATIVE_AUDIO_MODELS.has(selectedModel);

  // OpenAI native voices — only available on gpt-realtime models
  if (isNativeModel) {
    const nativeGroup = document.createElement("optgroup");
    nativeGroup.label = "OpenAI Native Audio";
    OPENAI_VOICES.forEach((v) => {
      const opt = document.createElement("option");
      opt.value = v;
      opt.textContent = v;
      nativeGroup.appendChild(opt);
    });
    voiceSelect.appendChild(nativeGroup);
  }

  // Azure voices — available on ALL models
  const neuralGroup = document.createElement("optgroup");
  neuralGroup.label = "Azure Neural";
  AZURE_NEURAL_VOICES.forEach((v) => {
    const opt = document.createElement("option");
    opt.value = v;
    opt.textContent = v;
    neuralGroup.appendChild(opt);
  });
  voiceSelect.appendChild(neuralGroup);

  const hdGroup = document.createElement("optgroup");
  hdGroup.label = "Azure HD";
  AZURE_HD_VOICES.forEach((v) => {
    const opt = document.createElement("option");
    opt.value = v;
    opt.textContent = v;
    hdGroup.appendChild(opt);
  });
  voiceSelect.appendChild(hdGroup);

  const options = Array.from(voiceSelect.options);
  const match = options.find((o) => o.value === currentVoice);
  if (match) {
    voiceSelect.value = currentVoice;
  }
}

async function loadSessionConfig() {
  try {
    const resp = await fetch("/api/voice-live-server/config");
    if (!resp.ok) return;
    const config = await resp.json();
    if (els.modelSelect && config.default_model) {
      els.modelSelect.value = config.default_model;
    }
    populateVoiceDropdown(els.modelSelect?.value || "gpt-realtime");
    if (els.voiceSelect && config.default_voice) {
      els.voiceSelect.value = config.default_voice;
    }
  } catch (e) {
    dbg("CONN", "Failed to load session config, using defaults", e);
    populateVoiceDropdown(els.modelSelect?.value || "gpt-realtime");
  }
}

function ensureTurnRecord(turnId) {
  if (!turnId) {
    return null;
  }
  let turn = state.turns.find((entry) => entry.id === turnId);
  if (!turn) {
    turn = {
      id: turnId,
      number: state.turns.length + 1,
      mode: MODE,
      user: "",
      assistant: "",
      metrics: null,
    };
    state.turns.push(turn);
  }
  return turn;
}

function findTurn(turnId) {
  return state.turns.find((entry) => entry.id === turnId) || null;
}

function startTurnRecord(turnId, { userText = "" } = {}) {
  const turn = ensureTurnRecord(turnId);
  if (!turn) {
    return null;
  }
  if (userText) {
    turn.user = userText;
  }
  markTurnEvent(turnId, "turn_started");
  renderTranscripts();
  renderMetricHistory();
  return turn;
}

function mergeTranscriptText(existingText = "", incomingText = "") {
  if (!incomingText) {
    return existingText;
  }
  if (!existingText) {
    return incomingText;
  }
  if (existingText === incomingText || existingText.endsWith(incomingText)) {
    return existingText;
  }
  if (incomingText.startsWith(existingText)) {
    return incomingText;
  }

  const maxOverlap = Math.min(existingText.length, incomingText.length);
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    if (existingText.slice(-overlap) === incomingText.slice(0, overlap)) {
      return existingText + incomingText.slice(overlap);
    }
  }

  return `${existingText}${incomingText}`;
}

function appendTranscript(role, text, turnId = state.currentTurnId) {
  if (!text || !turnId) {
    return;
  }
  const turn = ensureTurnRecord(turnId);
  if (!turn) {
    return;
  }
  const merged = mergeTranscriptText(turn[role], text);
  if (merged === turn[role]) {
    return;
  }
  turn[role] = merged;
  renderTranscripts();
}

function upsertComparisonTurn(turn) {
  if (!turn?.metrics) {
    return;
  }
  const existing = state.comparisonTurns.find((entry) => entry.id === turn.id);
  if (existing) {
    existing.metrics = { ...turn.metrics };
    return;
  }
  state.comparisonTurns.push({ id: turn.id, mode: turn.mode, metrics: { ...turn.metrics } });
}

function applyCompletedMetrics(turnId, metrics = {}) {
  const turn = ensureTurnRecord(turnId);
  if (!turn) {
    return;
  }
  turn.metrics = metrics;
  state.latestMetricsByMode[MODE] = metrics;
  upsertComparisonTurn(turn);
  renderMetrics(metrics);
  renderMetricHistory();
  updateComparisonTable();
}

function clearConversationUi() {
  state.turns = [];
  state.currentTurnId = null;
  state.activeResponseId = null;
  state.comparisonTurns = [];
  state.turnEvents = {};
  state.responseTurnIds = {};
  state.itemTurnIds = {};
  state.firstAudioSeen = new Set();
  setMicState(false);
  clearVisibleError();
  renderTranscripts();
  renderMetrics();
  renderMetricHistory();
  updateComparisonTable();
}

function renderCombinedTranscript() {
  const turnsWithText = state.turns.filter((t) => t.user.trim() || t.assistant.trim());
  if (!turnsWithText.length) {
    return '<div class="transcript-empty">No transcript yet.</div>';
  }
  return turnsWithText
    .map((turn) => {
      let html = `<div class="transcript-turn" data-turn-label="Turn ${turn.number}">`;
      if (turn.user.trim()) {
        html += `<div class="transcript-role user-role">You</div><div class="transcript-turn-text">${escapeHtml(turn.user).replace(/\n/g, "<br>")}</div>`;
      }
      if (turn.assistant.trim()) {
        html += `<div class="transcript-role assistant-role">Rosie</div><div class="transcript-turn-text">${escapeHtml(turn.assistant).replace(/\n/g, "<br>")}</div>`;
      }
      html += "</div>";
      return html;
    })
    .join("");
}

function renderTranscripts() {
  if (els.conversationTranscript) {
    els.conversationTranscript.innerHTML = renderCombinedTranscript();
    queueScrollToBottom(els.conversationTranscript);
  }
}

function formatMs(value) {
  if (!Number.isFinite(value)) {
    return "—";
  }
  if (value >= 1000) {
    return `${(value / 1000).toFixed(value >= 10000 ? 0 : 1).replace(/\.0$/, "")}s`;
  }
  return `${Math.round(value)}ms`;
}

function renderMetrics(metrics = {}) {
  if (els.metricEos) {
    els.metricEos.textContent = formatMs(metrics.eos_to_first_audio_ms);
  }
  if (els.metricTool) {
    els.metricTool.textContent = formatMs(metrics.tool_duration_ms);
  }
  if (els.metricPreTool) {
    els.metricPreTool.textContent = formatMs(metrics.pre_tool_transport_ms);
  }
}

function renderMetricHistory() {
  if (!els.metricHistory) {
    return;
  }
  const completedTurns = state.turns.filter((turn) => turn.metrics);
  if (!completedTurns.length) {
    els.metricHistory.innerHTML = '<div class="metric-history-empty">No completed turns yet.</div>';
    return;
  }

  const rows = completedTurns.map((turn) => `
    <tr>
      <td>Turn ${turn.number}</td>
      <td>${escapeHtml(MODE_LABEL)}</td>
      <td>${formatMs(turn.metrics.eos_to_first_audio_ms)}</td>
      <td>${formatMs(turn.metrics.tool_duration_ms)}</td>
      <td>${formatMs(turn.metrics.pre_tool_transport_ms)}</td>
    </tr>
  `).join("");

  els.metricHistory.innerHTML = `
    <table class="metric-history-table">
      <thead>
        <tr>
          <th>Turn #</th>
          <th>Mode</th>
          <th>EOS→First Audio</th>
          <th>Tool Duration</th>
          <th>Pre-tool Transport</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
  queueScrollToBottom(els.metricHistory);
}

function average(values) {
  if (!values.length) {
    return null;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function stdDev(values) {
  if (values.length < 2) {
    return null;
  }
  const mean = average(values);
  const variance = values.reduce((sum, value) => sum + ((value - mean) ** 2), 0) / values.length;
  return Math.sqrt(variance);
}

function percentile(values, p) {
  if (!values.length) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) {
    return sorted[lower];
  }
  const weight = index - lower;
  return sorted[lower] + ((sorted[upper] - sorted[lower]) * weight);
}

function summarizeMetric(turns, key) {
  const values = turns
    .map((turn) => turn.metrics?.[key])
    .filter((value) => Number.isFinite(value));
  return {
    avg: average(values),
    stdDev: stdDev(values),
    p95: percentile(values, 0.95),
  };
}

function updateComparisonTable() {
  if (!els.comparisonBody) {
    return;
  }
  const completedTurns = state.comparisonTurns.filter((turn) => turn.metrics);
  if (!completedTurns.length) {
    els.comparisonBody.innerHTML = '<tr><td colspan="11" class="comparison-empty">No completed turns yet.</td></tr>';
    return;
  }

  const cells = COMPARISON_METRICS.map(({ key }) => {
    const summary = summarizeMetric(completedTurns, key);
    return `
      <td>${formatMs(summary.avg)}</td>
      <td>${formatMs(summary.stdDev)}</td>
      <td>${formatMs(summary.p95)}</td>
    `;
  }).join("");

  els.comparisonBody.innerHTML = `
    <tr>
      <td>${escapeHtml(MODE_LABEL)}</td>
      ${cells}
      <td>${completedTurns.length}</td>
    </tr>
  `;
}

function showVisibleError(message, title = "Voice session error") {
  state.lastError = message || title;
  dbg("ERROR", title, state.lastError);
  if (els.errorTitle) {
    els.errorTitle.textContent = title;
  }
  if (els.errorMessage) {
    els.errorMessage.textContent = state.lastError;
  }
  if (els.errorBanner) {
    els.errorBanner.hidden = false;
  }
}

function clearVisibleError() {
  state.lastError = null;
  if (els.errorTitle) {
    els.errorTitle.textContent = "";
  }
  if (els.errorMessage) {
    els.errorMessage.textContent = "";
  }
  if (els.errorBanner) {
    els.errorBanner.hidden = true;
  }
}

function formatCloseDebugDetails(event) {
  const details = [];
  if (Number.isFinite(event?.code)) {
    details.push(`Close code: ${event.code}`);
  }
  if (event?.reason) {
    details.push(`Reason: ${event.reason}`);
  }
  return details;
}

function handleSocketError(message, title = "Server error") {
  showVisibleError(message || "Voice session failed.", title);
}

function handleUnexpectedDisconnect(event, fallbackMessage = "Session disconnected unexpectedly") {
  const messageLines = [fallbackMessage, ...formatCloseDebugDetails(event)];
  if (state.lastError && !messageLines.includes(state.lastError)) {
    messageLines.push(`Server error: ${state.lastError}`);
  }
  showVisibleError(messageLines.join("\n"), "Voice session disconnected");
}

function ensureTurnEvents(turnId) {
  if (!turnId) {
    return null;
  }
  if (!state.turnEvents[turnId]) {
    state.turnEvents[turnId] = {};
  }
  return state.turnEvents[turnId];
}

function markTurnEvent(turnId, eventName) {
  const events = ensureTurnEvents(turnId);
  if (!events) {
    return;
  }
  events[eventName] = nowMs();
}

function computeMetricsFromEvents(turnId) {
  const events = state.turnEvents[turnId];
  if (!events) {
    return null;
  }
  const delta = (start, end) => {
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      return null;
    }
    return Math.max(end - start, 0);
  };
  return {
    eos_to_first_audio_ms: delta(events.speech_stopped, events.first_audio_received),
    tool_duration_ms: delta(events.tool_call_started, events.tool_call_completed),
    pre_tool_transport_ms: delta(events.speech_stopped, events.tool_call_started),
  };
}

function getResponseId(event = {}) {
  const response = event.response || {};
  if (response.id) {
    return String(response.id);
  }
  return event.response_id ? String(event.response_id) : null;
}

function closeResponse(responseId = state.activeResponseId) {
  if (!responseId) {
    return;
  }
  state.closedResponseIds.add(String(responseId));
  if (state.activeResponseId === responseId) {
    state.activeResponseId = null;
  }
}

function reopenResponse(responseId) {
  if (!responseId) {
    return;
  }
  state.closedResponseIds.delete(String(responseId));
}

function isPlaybackInterruptionEvent(type) {
  return type === "response.audio.interrupted"
    || type === "response.output_audio.interrupted"
    || type === "response.audio.truncated"
    || type === "response.output_audio.truncated"
    || type === "conversation.item.truncated"
    || type === "output_audio_buffer.cleared"
    || type === "response.cancelled";
}

function getItemId(event = {}) {
  const item = event.item || {};
  if (item.id) {
    return String(item.id);
  }
  return event.item_id ? String(event.item_id) : null;
}

function bindTurnMappings(event, turnId) {
  if (!turnId) {
    return;
  }
  const responseId = getResponseId(event);
  if (responseId) {
    state.responseTurnIds[responseId] = turnId;
  }
  const itemId = getItemId(event);
  if (itemId) {
    state.itemTurnIds[itemId] = turnId;
  }
}

function resolveTurnId(event = {}, data = {}) {
  const explicitTurnId = event.turn_id || data.turn_id;
  if (explicitTurnId) {
    return String(explicitTurnId);
  }
  const responseId = getResponseId(data);
  if (responseId && state.responseTurnIds[responseId]) {
    return state.responseTurnIds[responseId];
  }
  const itemId = getItemId(data);
  if (itemId && state.itemTurnIds[itemId]) {
    return state.itemTurnIds[itemId];
  }
  return state.currentTurnId;
}

function extractTranscriptText(event = {}) {
  const candidates = [event.delta, event.transcript, event.text];
  const content = Array.isArray(event.item?.content) ? event.item.content : [];
  content.forEach((entry) => {
    candidates.push(entry?.transcript, entry?.text);
  });
  return candidates.find((value) => typeof value === "string" && value.length) || "";
}

function updateInteractiveState() {
  const disabled = !state.connected;
  if (els.micBtn) {
    els.micBtn.disabled = disabled;
  }
  if (els.speakerBtn) {
    els.speakerBtn.disabled = disabled;
  }
}

function setMicState(muted) {
  state.micMuted = muted;
  if (!els.micBtn) {
    return;
  }
  const isLive = state.connected && !muted;
  els.micBtn.classList.toggle("active", isLive);
  els.micBtn.classList.toggle("muted", state.connected && muted);
  els.micBtn.setAttribute("aria-pressed", String(muted));
  els.micBtn.textContent = isLive ? "🎙️" : state.connected && muted ? "🔇" : "🎙️";
  els.micBtn.title = isLive ? "Mic on — click to mute" : state.connected && muted ? "Muted — click to unmute" : "Mic off";
}

function setSpeakerState(speaking) {
  state.assistantSpeaking = speaking;
  if (!els.speakerBtn) {
    return;
  }
  els.speakerBtn.classList.toggle("speaking", speaking);
  els.speakerBtn.textContent = speaking ? "🔊" : "🔈";
  els.speakerBtn.title = speaking ? "Rosie is speaking — click to stop" : "Rosie is silent";
}

function setConnecting(connecting) {
  state.connecting = connecting;
  if (els.connectBtn) {
    els.connectBtn.disabled = connecting;
    els.connectBtn.textContent = connecting ? "Connecting..." : state.connected ? "Disconnect" : "Connect";
  }
  if (els.modelSelect) els.modelSelect.disabled = connecting;
  if (els.voiceSelect) els.voiceSelect.disabled = connecting;
}

function setConnected(connected) {
  state.connected = connected;
  state.connecting = false;
  state.expectingDisconnect = connected ? false : state.expectingDisconnect;
  if (els.connectBtn) {
    els.connectBtn.disabled = false;
    els.connectBtn.textContent = connected ? "Disconnect" : "Connect";
  }
  if (els.modelSelect) els.modelSelect.disabled = connected;
  if (els.voiceSelect) els.voiceSelect.disabled = connected;
  state.micMuted = false;
  setMicState(false);
  setSpeakerState(false);
  updateInteractiveState();
  if (connected) {
    clearVisibleError();
  }
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodePcm16ArrayBase64(samples) {
  if (!samples?.length) {
    return "";
  }
  const pcm16 = samples instanceof Int16Array ? samples : Int16Array.from(samples);
  const bytes = new Uint8Array(pcm16.buffer.slice(0));
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function getPlaybackContext() {
  if (!state.playbackContext) {
    state.playbackContext = new AudioContext({ sampleRate: OUTPUT_SAMPLE_RATE });
  }
  return state.playbackContext;
}

async function ensurePlaybackReady() {
  const context = getPlaybackContext();
  if (context.state === "suspended") {
    await context.resume();
  }
}

function stopPlayback() {
  const sources = [...state.playbackSources];
  if (sources.length) {
    dbg("AUDIO", `Stopping ${sources.length} playback source(s)`);
  }
  state.playbackSources.clear();
  pendingDecodes.length = 0;
  sources.forEach((source) => {
    try {
      source.stop();
    } catch {
      // Ignore sources that already ended.
    }
  });
  state.playbackCursorTime = 0;
}

function stopAssistantAudio() {
  state.activeResponseId = null;
  stopPlayback();
  state.pendingAudioChunks = [];
}

const PLAYBACK_JITTER_BUFFER_S = 0.25; // 250ms lead time absorbs relay + decode jitter

// Pending decoded buffers queued while we yield to the main thread
const pendingDecodes = [];
let decodeScheduled = false;

function queuePlaybackAudio(base64Audio) {
  if (!base64Audio) {
    return;
  }

  const bytes = base64ToUint8Array(base64Audio);
  const sampleCount = Math.floor(bytes.length / 2);
  if (!sampleCount) {
    return;
  }

  // Fast PCM16-LE → Float32 conversion using typed array views
  // (avoids per-sample byte manipulation on the main thread)
  const int16 = new Int16Array(bytes.buffer, bytes.byteOffset, sampleCount);
  const floats = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    floats[i] = int16[i] / 0x8000;
  }

  pendingDecodes.push(floats);
  if (!decodeScheduled) {
    decodeScheduled = true;
    // Batch-schedule on next microtask to avoid blocking WS handler
    Promise.resolve().then(flushPendingDecodes);
  }
}

function flushPendingDecodes() {
  decodeScheduled = false;
  const context = getPlaybackContext();
  if (context.state === "suspended") {
    void context.resume().catch((error) => dbg("ERROR", "Playback resume failed", error));
  }
  while (pendingDecodes.length) {
    const floats = pendingDecodes.shift();
    const buffer = context.createBuffer(1, floats.length, OUTPUT_SAMPLE_RATE);
    buffer.copyToChannel(floats, 0);
    scheduleBuffer(context, buffer);
  }
}

function scheduleBuffer(context, buffer) {
  const source = context.createBufferSource();
  const pendingChunk = { source };
  source.buffer = buffer;
  source.connect(context.destination);

  let startAt;
  if (state.playbackCursorTime > context.currentTime) {
    // Chain seamlessly after previous chunk
    startAt = state.playbackCursorTime;
  } else {
    // First chunk or fallen behind — add jitter buffer lead time
    startAt = context.currentTime + PLAYBACK_JITTER_BUFFER_S;
  }

  state.pendingAudioChunks.push(pendingChunk);
  source.start(startAt);
  state.playbackCursorTime = startAt + buffer.duration;
  state.playbackSources.add(source);
  source.onended = () => {
    state.playbackSources.delete(source);
    const chunkIndex = state.pendingAudioChunks.indexOf(pendingChunk);
    if (chunkIndex >= 0) {
      state.pendingAudioChunks.splice(chunkIndex, 1);
    }
    if (!state.playbackSources.size) {
      state.playbackCursorTime = 0;
      if (!state.activeResponseId) {
        setSpeakerState(false);
      }
    }
  };
}

function sendEvent(payload) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    dbg("ERROR", "Attempted to send with closed socket", payload.type);
    return;
  }
  if (payload.type !== "input_audio_buffer.append") {
    dbg("SEND", payload.type, payload.turn_id || "");
  }
  state.ws.send(JSON.stringify(payload));
}

function cancelActiveResponse(turnId = state.currentTurnId) {
  const responseId = state.activeResponseId;
  const hadActiveResponse = Boolean(responseId);
  if (responseId) {
    closeResponse(responseId);
  }
  stopAssistantAudio();
  if (!state.playbackSources.size && !state.activeResponseId) {
    setSpeakerState(false);
  }
  if (!state.connected || (!hadActiveResponse && !turnId)) {
    return;
  }
  sendEvent({ type: "control.stop_output", turn_id: turnId });
}

async function ensureAudioCapture() {
  if (state.captureContext) {
    if (state.captureContext.state === "suspended") {
      await state.captureContext.resume();
    }
    return;
  }

  const stream = state.localStream || await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
  state.localStream = stream;

  const captureContext = new AudioContext({ sampleRate: INPUT_SAMPLE_RATE });
  await captureContext.resume();
  await captureContext.audioWorklet.addModule(CAPTURE_WORKLET_PATH);

  const processor = new AudioWorkletNode(captureContext, "pcm-capture-processor", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    processorOptions: { bufferSize: CAPTURE_BUFFER_SIZE },
  });
  const captureSource = captureContext.createMediaStreamSource(stream);
  const captureSink = captureContext.createGain();
  captureSink.gain.value = 0;

  processor.port.onmessage = (event) => {
    if (!state.connected || state.micMuted) {
      return;
    }
    const pcm16 = event.data?.pcm16 instanceof Int16Array
      ? event.data.pcm16
      : new Int16Array(event.data?.pcm16 || []);
    if (!pcm16.length) {
      return;
    }
    sendEvent({
      type: "input_audio_buffer.append",
      audio: encodePcm16ArrayBase64(pcm16),
    });
  };

  captureSource.connect(processor);
  processor.connect(captureSink);
  captureSink.connect(captureContext.destination);

  state.captureContext = captureContext;
  state.captureSource = captureSource;
  state.captureSink = captureSink;
  state.processor = processor;
}

function handleTelemetry(payload) {
  if (!payload) {
    return;
  }
  const turnId = payload.turn_id || state.currentTurnId;
  if (!turnId) {
    return;
  }

  ensureTurnRecord(turnId);

  if (payload.event === "tool_call_started") {
    markTurnEvent(turnId, "tool_call_started");
    return;
  }
  if (payload.event === "tool_call_completed") {
    markTurnEvent(turnId, "tool_call_completed");
    return;
  }
  if (payload.event === "speech_started") {
    markTurnEvent(turnId, "speech_started");
    return;
  }
  if (payload.event === "speech_stopped") {
    markTurnEvent(turnId, "speech_stopped");
    return;
  }
  if (payload.event === "response_started") {
    markTurnEvent(turnId, "response_started");
    return;
  }
  if (payload.event === "response_completed") {
    markTurnEvent(turnId, "response_completed");
    return;
  }
  if (payload.event === "first_audio_received") {
    markTurnEvent(turnId, "first_audio_received");
    return;
  }
  if (payload.event !== "turn_completed") {
    return;
  }

  const metrics = payload.payload || computeMetricsFromEvents(turnId) || {};
  applyCompletedMetrics(turnId, metrics);
  if (state.currentTurnId === turnId) {
    state.currentTurnId = null;
  }
}

function handleUpstreamEvent(wrapper) {
  const data = wrapper?.data || wrapper;
  const type = data?.type;
  if (!type) {
    dbg("EVENT", "Ignoring event with no type", wrapper);
    return;
  }

  const noisyEvent = type === "response.audio.delta"
    || type === "response.output_audio.delta"
    || type.includes("transcript.delta")
    || type.includes("function_call_arguments.delta");
  if (!noisyEvent) {
    dbg("EVENT", type, { turnId: wrapper?.turn_id || data.turn_id || state.currentTurnId });
  }

  const turnId = resolveTurnId(wrapper, data);
  if (turnId) {
    state.currentTurnId = turnId;
    ensureTurnRecord(turnId);
    bindTurnMappings(data, turnId);
  }

  if (type === "error" || type === "session.error" || type === "rtc.call.error") {
    const message = data.error?.message || data.message || "Voice Live session failed.";
    handleSocketError(message);
    return;
  }

  if (type === "session.end") {
    setConnected(false);
    return;
  }

  if (type.endsWith("speech_started") && turnId) {
    markTurnEvent(turnId, "speech_started");
    dbg("EVENT", "speech_started → interrupting assistant audio", {
      turnId,
      activeResponseId: state.activeResponseId,
      queuedPlaybackSources: state.playbackSources.size,
    });
    if (state.activeResponseId || state.playbackSources.size) {
      cancelActiveResponse(turnId);
    }
    return;
  }

  if (type.endsWith("speech_stopped") && turnId) {
    markTurnEvent(turnId, "speech_stopped");
    return;
  }

  if (isPlaybackInterruptionEvent(type)) {
    closeResponse(getResponseId(data) || state.activeResponseId);
    stopAssistantAudio();
    if (!state.playbackSources.size && !state.activeResponseId) {
      setSpeakerState(false);
    }
    return;
  }

  if (type === "response.created") {
    const responseId = getResponseId(data);
    if (turnId) {
      markTurnEvent(turnId, "response_started");
      state.firstAudioSeen.delete(turnId);
    }
    reopenResponse(responseId);
    stopPlayback();
    state.activeResponseId = responseId;
    setSpeakerState(true);
    return;
  }

  if (type === "output_audio_buffer.started" && turnId && !state.firstAudioSeen.has(turnId)) {
    state.firstAudioSeen.add(turnId);
    markTurnEvent(turnId, "first_audio_received");
    return;
  }

  if (type === "response.audio.done") {
    closeResponse(getResponseId(data) || state.activeResponseId);
    dbg("AUDIO", "response.audio.done — server finished sending chunks; playback will drain naturally");
    return;
  }

  if (type === "response.done") {
    closeResponse(getResponseId(data) || state.activeResponseId);
    if (turnId) {
      markTurnEvent(turnId, "response_completed");
    }
    if (!state.playbackSources.size) {
      setSpeakerState(false);
    }
    return;
  }

  if (type === "response.audio.delta" || type === "response.output_audio.delta") {
    const incomingResponseId = data.response_id ? String(data.response_id) : null;
    if (incomingResponseId && state.closedResponseIds.has(incomingResponseId)) {
      dbg("AUDIO", "Discarding late audio delta for closed response", incomingResponseId);
      return;
    }
    if (!state.activeResponseId) {
      dbg("AUDIO", "Discarding audio delta with no active response");
      return;
    }
    if (incomingResponseId && incomingResponseId !== state.activeResponseId) {
      dbg("AUDIO", "Discarding audio delta for non-active response", {
        incomingResponseId,
        activeResponseId: state.activeResponseId,
      });
      return;
    }
    if (turnId && !state.firstAudioSeen.has(turnId)) {
      state.firstAudioSeen.add(turnId);
      markTurnEvent(turnId, "first_audio_received");
    }
    setSpeakerState(true);
    queuePlaybackAudio(data.delta);
    return;
  }

  if (type.includes("input_audio_transcription")) {
    appendTranscript("user", extractTranscriptText(data), turnId);
    return;
  }

  if (
    (type.includes("audio_transcript") && !type.endsWith(".done"))
    || type === "response.text.delta"
    || type === "response.output_text.delta"
    || type === "response.output_audio_transcript.delta"
  ) {
    appendTranscript("assistant", extractTranscriptText(data), turnId);
  }
}

function connectWebSocket() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const selectedModel = els.modelSelect?.value || "gpt-realtime";
  const selectedVoice = els.voiceSelect?.value || "alloy";
  const url = `${protocol}//${window.location.host}/api/voice-live-server/session?model=${encodeURIComponent(selectedModel)}&voice=${encodeURIComponent(selectedVoice)}`;
  dbg("WS", "Connecting", url);
  state.expectingDisconnect = false;
  state.ws = new WebSocket(url);

  state.ws.onopen = () => {
    setConnecting(true);
  };

  state.ws.onmessage = (message) => {
    const payload = JSON.parse(message.data);
    if (payload.type === "telemetry") {
      handleTelemetry(payload.data);
      return;
    }
    if (payload.type === "upstream_event") {
      handleUpstreamEvent(payload);
      return;
    }
    if (payload.type === "turn") {
      state.currentTurnId = payload.turn_id;
      ensureTurnRecord(payload.turn_id);
      return;
    }
    if (payload.type === "connected") {
      dbg("WS", "Voice Live server connected");
      setConnected(true);
      return;
    }
    if (payload.type === "error") {
      handleSocketError(payload.message || "Voice session failed.");
      return;
    }
    dbg("WS", "Unhandled message type", payload.type);
  };

  state.ws.onerror = () => {
    if (!state.expectingDisconnect) {
      handleSocketError("WebSocket transport error.", "Transport error");
    }
  };

  state.ws.onclose = (event) => {
    const wasActive = state.connected || Boolean(state.currentTurnId);
    const intentional = state.expectingDisconnect;
    state.ws = null;
    setConnected(false);
    if (!intentional && wasActive && event.code !== 1000) {
      handleUnexpectedDisconnect(event);
    }
  };
}

async function disconnectSession() {
  dbg("CONN", "Disconnecting Mode 1 session");
  state.expectingDisconnect = true;
  stopAssistantAudio();

  // Stop mic processing before closing WS to avoid sending extra frames during teardown
  if (state.processor) {
    state.processor.port.onmessage = null;
  }

  if (state.ws) {
    try { sendEvent({ type: "input_audio_buffer.clear" }); } catch (_e) { /* best effort */ }
    state.ws.close();
    state.ws = null;
  }
  if (state.processor) {
    state.processor.port.onmessage = null;
    state.processor.disconnect();
    state.processor = null;
  }
  if (state.captureSource) {
    state.captureSource.disconnect();
    state.captureSource = null;
  }
  if (state.captureSink) {
    state.captureSink.disconnect();
    state.captureSink = null;
  }
  if (state.captureContext) {
    await state.captureContext.close().catch(() => {});
    state.captureContext = null;
  }
  if (state.localStream) {
    state.localStream.getTracks().forEach((track) => track.stop());
    state.localStream = null;
  }
  if (state.playbackContext) {
    await state.playbackContext.close().catch(() => {});
    state.playbackContext = null;
  }

  state.playbackCursorTime = 0;
  state.playbackSources.clear();
  state.pendingAudioChunks = [];
  state.activeResponseId = null;
  state.closedResponseIds.clear();
  state.currentTurnId = null;
  state.micMuted = false;
  setConnected(false);
}

function toggleMic() {
  if (!state.connected) {
    return;
  }
  const muted = !state.micMuted;
  setMicState(muted);
  if (muted) {
    sendEvent({ type: "input_audio_buffer.clear" });
  }
}

els.connectBtn?.addEventListener("click", async () => {
  try {
    if (state.connected) {
      await disconnectSession();
    } else {
      clearConversationUi();
      await ensurePlaybackReady();
      await ensureAudioCapture();
      connectWebSocket();
    }
  } catch (error) {
    console.error(error);
    handleSocketError(`Connection failed: ${error.message}`, "Connection failed");
    await disconnectSession();
  }
});

els.modelSelect?.addEventListener("change", () => {
  populateVoiceDropdown(els.modelSelect.value);
});

els.micBtn?.addEventListener("click", () => {
  toggleMic();
});

els.speakerBtn?.addEventListener("click", () => {
  if (!state.connected) return;
  cancelActiveResponse();
});

els.errorDismissBtn?.addEventListener("click", () => {
  clearVisibleError();
});

els.copyTranscriptBtn?.addEventListener("click", () => {
  const turns = state.turns.filter((t) => t.user.trim() || t.assistant.trim());
  if (!turns.length) return;
  const text = turns
    .map((t) => {
      let s = `--- Turn ${t.number} ---`;
      if (t.user.trim()) s += `\nYou: ${t.user.trim()}`;
      if (t.assistant.trim()) s += `\nRosie: ${t.assistant.trim()}`;
      return s;
    })
    .join("\n\n");
  navigator.clipboard.writeText(text).then(() => {
    els.copyTranscriptBtn.textContent = "✅";
    setTimeout(() => { els.copyTranscriptBtn.textContent = "📋"; }, 1500);
  });
});

window.addEventListener("beforeunload", () => {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.expectingDisconnect = true;
    state.ws.close();
  }
});

renderTranscripts();
renderMetrics();
renderMetricHistory();
populateVoiceDropdown(els.modelSelect?.value || "gpt-realtime");
updateComparisonTable();
updateInteractiveState();
loadSessionConfig();
