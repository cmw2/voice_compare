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

const MODE = "voice-live-agent";
const MODE_LABEL = "Mode 2";
const INPUT_SAMPLE_RATE = 24000;
const OUTPUT_SAMPLE_RATE = 24000;
const CAPTURE_BUFFER_SIZE = 2048;
const INITIAL_GREETING_PROMPT = "Greet the user briefly in English in 1-2 short sentences. Introduce yourself as Rosie and ask what you can help with.";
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
  expectingDisconnect: false,
  ws: null,
  peer: null,
  dataChannel: null,
  localStream: null,
  remoteAudioEl: document.getElementById("remoteAudio"),
  voiceLiveCallId: null,
  currentTurnId: null,
  activeResponseId: null,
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
  micBtn: document.getElementById("micBtn"),
  speakerBtn: document.getElementById("speakerBtn"),
  copyTranscriptBtn: document.getElementById("copyTranscriptBtn"),
  modelSelect: document.getElementById("modelSelect"),
  voiceSelect: document.getElementById("voiceSelect"),
  appVersion: document.getElementById("appVersion"),
  errorBanner: document.getElementById("errorBanner"),
  errorTitle: document.getElementById("errorTitle"),
  errorMessage: document.getElementById("errorMessage"),
  errorDismissBtn: document.getElementById("errorDismissBtn"),
  conversationTranscript: document.getElementById("conversationTranscript"),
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

function findLatestOpenTurn() {
  return [...state.turns].reverse().find((turn) => !turn.metrics) || null;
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
  setSpeakerState(false);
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

function resolveTurnId(data = {}) {
  const explicitTurnId = data.turn_id;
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
  const openTurn = state.currentTurnId ? findTurn(state.currentTurnId) : findLatestOpenTurn();
  if (openTurn && !openTurn.metrics) {
    return openTurn.id;
  }
  if (
    data.type === "response.created"
    || data.type === "response.done"
    || data.type.endsWith("speech_started")
    || data.type.endsWith("speech_stopped")
    || data.type.includes("input_audio_transcription")
    || data.type.includes("audio_transcript")
    || data.type === "response.text.delta"
    || data.type === "response.text.done"
    || data.type === "response.output_text.delta"
    || data.type === "response.output_text.done"
  ) {
    const turnId = uid();
    startTurnRecord(turnId);
    return turnId;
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
  if (!els.micBtn) return;
  const isLive = state.connected && !muted;
  els.micBtn.classList.toggle("active", isLive);
  els.micBtn.classList.toggle("muted", state.connected && muted);
  els.micBtn.setAttribute("aria-pressed", String(muted));
  els.micBtn.textContent = isLive ? "🎙️" : state.connected && muted ? "🔇" : "🎙️";
  els.micBtn.title = isLive ? "Mic on — click to mute" : state.connected && muted ? "Muted — click to unmute" : "Mic off";
}

function setSpeakerState(speaking) {
  state.assistantSpeaking = speaking;
  if (!els.speakerBtn) return;
  els.speakerBtn.classList.toggle("speaking", speaking);
  els.speakerBtn.textContent = speaking ? "🔊" : "🔈";
  els.speakerBtn.title = speaking ? "Rosie is speaking — click to stop" : "Rosie is silent";
}

function setConnected(connected) {
  state.connected = connected;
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

function sendEvent(payload) {
  if (!state.dataChannel || state.dataChannel.readyState !== "open") {
    dbg("ERROR", "Attempted to send with closed data channel", payload.type);
    return;
  }
  dbg("SEND", payload.type, payload.turn_id || "");
  state.dataChannel.send(JSON.stringify(payload));
}

function stopAssistantAudio() {
  state.activeResponseId = null;
  setSpeakerState(false);
  if (state.remoteAudioEl) {
    state.remoteAudioEl.muted = true;
  }
}

function cancelActiveResponse() {
  const hadActiveResponse = Boolean(state.activeResponseId);
  stopAssistantAudio();
  if (!hadActiveResponse || !state.connected || !state.dataChannel || state.dataChannel.readyState !== "open") {
    return;
  }
  sendEvent({ type: "response.cancel" });
}

function toggleMic() {
  if (!state.connected) return;
  const muted = !state.micMuted;
  setMicState(muted);
  if (state.localStream) {
    state.localStream.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
  }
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

function handleUpstreamEvent(data) {
  const type = data?.type;
  if (!type) {
    dbg("EVENT", "Ignoring event with no type", data);
    return;
  }

  // Suppress noisy events from console
  const noisyEvent =
    type === "response.audio.delta" ||
    type === "response.output_audio.delta" ||
    type === "response.audio_transcript.delta" ||
    type === "response.output_audio_transcript.delta" ||
    type === "response.function_call_arguments.delta";
  if (!noisyEvent) {
    dbg("EVENT", type, { turnId: data.turn_id || state.currentTurnId });
  }

  const turnId = resolveTurnId(data);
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
    if (state.activeResponseId) {
      stopAssistantAudio();
    }
    return;
  }

  if (type.endsWith("speech_stopped") && turnId) {
    markTurnEvent(turnId, "speech_stopped");
    return;
  }

  if (type === "response.created") {
    state.activeResponseId = getResponseId(data);
    setSpeakerState(true);
    if (turnId) {
      markTurnEvent(turnId, "response_started");
      state.firstAudioSeen.delete(turnId);
    }
    if (state.remoteAudioEl) {
      state.remoteAudioEl.muted = false;
      void state.remoteAudioEl.play().catch(() => {});
    }
    return;
  }

  if (type === "response.audio.done") {
    return;
  }

  if (type === "response.done") {
    state.activeResponseId = null;
    setSpeakerState(false);
    if (turnId) {
      markTurnEvent(turnId, "response_completed");
    }
    return;
  }

  if (type === "response.audio.delta" || type === "response.output_audio.delta") {
    if (turnId && !state.firstAudioSeen.has(turnId)) {
      state.firstAudioSeen.add(turnId);
      markTurnEvent(turnId, "first_audio_received");
    }
    return;
  }

  if (type.includes("input_audio_transcription")) {
    appendTranscript("user", extractTranscriptText(data), turnId);
    return;
  }

  // Skip .done transcript events to avoid duplicating accumulated deltas
  if (type.endsWith(".done") && (type.includes("audio_transcript") || type.includes("text"))) {
    return;
  }

  if (
    type.includes("audio_transcript")
    || type === "response.text.delta"
    || type === "response.output_text.delta"
    || type === "response.output_audio_transcript.delta"
  ) {
    appendTranscript("assistant", extractTranscriptText(data), turnId);
  }
}

async function waitForIceGatheringComplete(peer) {
  if (peer.iceGatheringState === "complete") {
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutId);
      peer.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    };
    const onChange = () => {
      if (peer.iceGatheringState === "complete") {
        finish();
      }
    };
    const timeoutId = setTimeout(finish, 10000);
    peer.addEventListener("icegatheringstatechange", onChange);
  });
}

async function connectSession() {
  dbg("CONN", "Connecting Mode 2 session");
  clearConversationUi();
  clearVisibleError();
  state.expectingDisconnect = false;

  const selectedModel = els.modelSelect?.value || "gpt-realtime-mini";
  const selectedVoice = els.voiceSelect?.value || "alloy";

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      sampleRate: INPUT_SAMPLE_RATE,
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
    },
  });
  state.localStream = stream;

  const peer = new RTCPeerConnection();
  state.peer = peer;
  stream.getTracks().forEach((track) => peer.addTrack(track, stream));

  if (state.remoteAudioEl) {
    state.remoteAudioEl.autoplay = true;
    state.remoteAudioEl.playsInline = true;
    state.remoteAudioEl.muted = true;
  }

  peer.ontrack = (event) => {
    if (!state.remoteAudioEl) {
      return;
    }
    state.remoteAudioEl.srcObject = event.streams[0];
    state.remoteAudioEl.muted = false;
    void state.remoteAudioEl.play().catch(() => {});
  };

  const dataChannel = peer.createDataChannel("voice-live-events");
  state.dataChannel = dataChannel;

  const dataChannelReady = new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => reject(new Error("Voice Live data channel timeout")), 15000);
    dataChannel.onopen = () => {
      clearTimeout(timeoutId);
      resolve();
    };
    dataChannel.onerror = () => {
      clearTimeout(timeoutId);
      reject(new Error("Voice Live data channel failed"));
    };
  });

  dataChannel.onmessage = (event) => {
    try {
      handleUpstreamEvent(JSON.parse(event.data));
    } catch (error) {
      console.error("Failed to parse Voice Live event", error);
    }
  };

  dataChannel.onclose = () => {
    const wasActive = state.connected || Boolean(state.currentTurnId);
    setConnected(false);
    if (!state.expectingDisconnect && wasActive) {
      handleUnexpectedDisconnect({}, "Session disconnected unexpectedly (data channel closed)");
    }
  };

  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);
  await waitForIceGatheringComplete(peer);

  const response = await fetch("/api/voice-live-agent/sdp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sdp_offer: peer.localDescription?.sdp || offer.sdp,
      model: selectedModel,
      voice: selectedVoice,
    }),
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }

  const { sdp_answer: sdpAnswer, call_id: callId } = await response.json();
  if (!sdpAnswer || !callId) {
    throw new Error("Mode 2 SDP exchange did not return call details");
  }
  state.voiceLiveCallId = callId;

  const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const telemetryUrl = `${wsProtocol}//${window.location.host}/api/voice-live-agent/telemetry/${encodeURIComponent(callId)}`;
  const telemetrySocket = new WebSocket(telemetryUrl);
  state.ws = telemetrySocket;

  const telemetryReady = new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => reject(new Error("Mode 2 telemetry WebSocket timeout")), 15000);
    telemetrySocket.onopen = () => {
      clearTimeout(timeoutId);
      resolve();
    };
    telemetrySocket.onerror = () => {
      clearTimeout(timeoutId);
      reject(new Error("Mode 2 telemetry WebSocket failed"));
    };
  });

  telemetrySocket.onmessage = (message) => {
    const payload = JSON.parse(message.data);
    if (payload.type === "telemetry") {
      handleTelemetry(payload.data);
      return;
    }
    if (payload.type === "turn") {
      state.currentTurnId = payload.turn_id;
      ensureTurnRecord(payload.turn_id);
      return;
    }
    if (payload.type === "error") {
      handleSocketError(payload.message || "Voice session failed.");
    }
  };

  telemetrySocket.onclose = (event) => {
    const wasActive = state.connected || Boolean(state.currentTurnId);
    const intentional = state.expectingDisconnect;
    if (state.voiceLiveCallId === callId) {
      state.voiceLiveCallId = null;
    }
    state.ws = null;
    setConnected(false);
    if (!intentional && wasActive && event.code !== 1000) {
      handleUnexpectedDisconnect(event, "Session disconnected unexpectedly (telemetry channel closed)");
    }
  };

  await peer.setRemoteDescription({ type: "answer", sdp: sdpAnswer });
  await Promise.all([dataChannelReady, telemetryReady]);

  setConnected(true);
  sendEvent({
    type: "response.create",
    response: {
      modalities: ["text", "audio"],
      instructions: INITIAL_GREETING_PROMPT,
    },
  });
}

async function disconnectSession() {
  dbg("CONN", "Disconnecting Mode 2 session");
  state.expectingDisconnect = true;
  const callId = state.voiceLiveCallId;
  state.voiceLiveCallId = null;

  stopAssistantAudio();

  if (state.ws) {
    state.ws.close();
    state.ws = null;
  }
  if (state.dataChannel) {
    state.dataChannel.close();
    state.dataChannel = null;
  }
  if (state.peer) {
    state.peer.close();
    state.peer = null;
  }
  if (state.localStream) {
    state.localStream.getTracks().forEach((track) => track.stop());
    state.localStream = null;
  }
  if (state.remoteAudioEl) {
    state.remoteAudioEl.pause();
    state.remoteAudioEl.srcObject = null;
    state.remoteAudioEl.muted = true;
  }

  state.currentTurnId = null;
  setConnected(false);

  if (callId) {
    try {
      await fetch(`/api/voice-live-agent/disconnect/${encodeURIComponent(callId)}`, { method: "POST" });
    } catch (error) {
      console.warn("Mode 2 disconnect cleanup failed", error);
    }
  }
}


els.connectBtn?.addEventListener("click", async () => {
  try {
    if (state.connected) {
      await disconnectSession();
    } else {
      await connectSession();
    }
  } catch (error) {
    console.error(error);
    handleSocketError(`Connection failed: ${error.message}`, "Connection failed");
    await disconnectSession();
  }
});

els.micBtn?.addEventListener("click", () => {
  toggleMic();
});

els.speakerBtn?.addEventListener("click", () => {
  if (!state.connected) return;
  cancelActiveResponse();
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

els.modelSelect?.addEventListener("change", () => {
  populateVoiceDropdown(els.modelSelect.value);
});

els.errorDismissBtn?.addEventListener("click", () => {
  clearVisibleError();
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
