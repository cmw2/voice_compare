const DEBUG = true;
const LOG_AUDIO_DELTAS = false;
const MODE_SLUG = "openai-realtime-server";
const MODE_LABEL = "Mode 3";
const INPUT_SAMPLE_RATE = 24000;
const OUTPUT_SAMPLE_RATE = 24000;
const CAPTURE_BUFFER_SIZE = 2048;
const MINIMUM_COMMIT_SAMPLES = INPUT_SAMPLE_RATE / 10;
const INITIAL_GREETING_PROMPT = "Greet the user briefly in 1-2 short sentences. Introduce yourself as Rosie and ask what you can help with.";
const CAPTURE_WORKLET_PATH = "/assets/pcm-capture-processor.js";
const COMPARISON_METRICS = [
  { key: "eos_to_first_audio_ms", label: "EOS→First Audio" },
  { key: "tool_duration_ms", label: "Tool" },
  { key: "pre_tool_transport_ms", label: "Pre-tool" },
];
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

const state = {
  connected: false,
  ws: null,
  localStream: null,
  processor: null,
  captureContext: null,
  captureSource: null,
  captureSink: null,
  playbackContext: null,
  playbackCursorTime: 0,
  playbackSources: new Set(),
  currentTurnId: null,
  activeResponseId: null,
  turns: [],
  comparisonTurns: [],
  responseTurnIds: {},
  itemTurnIds: {},
  clientTurnEvents: {},
  firstAudioSeen: new Set(),
  micMuted: false,
  assistantSpeaking: false,
  captureSamplesSent: 0,
  lastError: null,
  expectingDisconnect: false,
};

const els = {
  connectBtn: document.getElementById("connectBtn"),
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

function resetRealtimeTurnMappings() {
  state.responseTurnIds = {};
  state.itemTurnIds = {};
  state.clientTurnEvents = {};
  state.firstAudioSeen = new Set();
}

function ensureClientTurnEvents(turnId) {
  if (!turnId) {
    return null;
  }
  if (!state.clientTurnEvents[turnId]) {
    state.clientTurnEvents[turnId] = {
      mode: MODE_SLUG,
      turnStartMs: nowMs(),
      events: {},
    };
  }
  return state.clientTurnEvents[turnId];
}

function markClientTurnEvent(turnId, event) {
  const turnEvents = ensureClientTurnEvents(turnId);
  if (!turnEvents) {
    return;
  }
  turnEvents.events[event] = nowMs();
}

function computeClientMetrics(turnId) {
  const turnEvents = state.clientTurnEvents[turnId];
  if (!turnEvents) {
    return null;
  }

  const { events } = turnEvents;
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

function getRealtimeResponseId(event = {}) {
  const response = event.response || {};
  if (response.id) {
    return String(response.id);
  }
  return event.response_id ? String(event.response_id) : null;
}

function getRealtimeItemId(event = {}) {
  const item = event.item || {};
  if (item.id) {
    return String(item.id);
  }
  return event.item_id ? String(event.item_id) : null;
}

function bindRealtimeTurn(event, turnId) {
  if (!turnId) {
    return;
  }
  const responseId = getRealtimeResponseId(event);
  if (responseId) {
    state.responseTurnIds[responseId] = turnId;
  }
  const itemId = getRealtimeItemId(event);
  if (itemId) {
    state.itemTurnIds[itemId] = turnId;
  }
}

function extractTranscriptText(event = {}) {
  const candidates = [event.delta, event.transcript, event.text];
  const content = Array.isArray(event.item?.content) ? event.item.content : [];
  content.forEach((entry) => {
    candidates.push(entry?.transcript, entry?.text);
  });
  return candidates.find((value) => typeof value === "string" && value.length) || "";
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
      mode: MODE_SLUG,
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
  markClientTurnEvent(turn.id, "turn_started");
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

  return existingText + incomingText;
}

function appendTranscript(role, text, turnId = state.currentTurnId) {
  if (!text) {
    return;
  }
  const turn = ensureTurnRecord(turnId);
  if (!turn) {
    return;
  }
  const mergedText = mergeTranscriptText(turn[role], text);
  if (mergedText === turn[role]) {
    return;
  }
  turn[role] = mergedText;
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
  state.comparisonTurns.push({
    id: turn.id,
    mode: turn.mode,
    metrics: { ...turn.metrics },
  });
}

function applyCompletedMetrics(turnId, metrics = {}) {
  const turn = ensureTurnRecord(turnId);
  if (!turn) {
    return;
  }
  turn.metrics = metrics;
  upsertComparisonTurn(turn);
  renderMetrics(metrics);
  renderMetricHistory();
  updateComparisonTable();
}

function clearConversationUi() {
  state.turns = [];
  state.comparisonTurns = [];
  state.currentTurnId = null;
  state.activeResponseId = null;
  state.captureSamplesSent = 0;
  resetRealtimeTurnMappings();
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

function clearVisibleError() {
  state.lastError = null;
  els.errorTitle.textContent = "";
  els.errorMessage.textContent = "";
  els.errorBanner.hidden = true;
}

function showVisibleError(message, title = "Voice session error") {
  state.lastError = message || title;
  console.error(state.lastError);
  els.errorTitle.textContent = title;
  els.errorMessage.textContent = state.lastError;
  els.errorBanner.hidden = false;
}

function renderMetrics(metrics = {}) {
  els.metricEos.textContent = formatMs(metrics.eos_to_first_audio_ms);
  els.metricTool.textContent = formatMs(metrics.tool_duration_ms);
  els.metricPreTool.textContent = formatMs(metrics.pre_tool_transport_ms);
}

function renderMetricHistory() {
  const completedTurns = state.turns.filter((turn) => turn.metrics);
  if (!completedTurns.length) {
    els.metricHistory.innerHTML = '<div class="metric-history-empty">No completed turns yet.</div>';
    return;
  }

  const rows = completedTurns.map((turn) => `
    <tr>
      <td>Turn ${turn.number}</td>
      <td>${MODE_LABEL}</td>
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
  if (!state.comparisonTurns.length) {
    els.comparisonBody.innerHTML = '<tr><td colspan="11" class="comparison-empty">No completed turns yet.</td></tr>';
    return;
  }

  const cells = COMPARISON_METRICS.map(({ key }) => {
    const summary = summarizeMetric(state.comparisonTurns, key);
    return `
      <td>${formatMs(summary.avg)}</td>
      <td>${formatMs(summary.stdDev)}</td>
      <td>${formatMs(summary.p95)}</td>
    `;
  }).join("");

  els.comparisonBody.innerHTML = `
    <tr>
      <td>${MODE_LABEL}</td>
      ${cells}
      <td>${state.comparisonTurns.length}</td>
    </tr>
  `;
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
  dbg("STATE", `connected → ${connected}`);
  state.connected = connected;
  if (connected) {
    state.expectingDisconnect = false;
    clearVisibleError();
  }
  els.connectBtn.textContent = connected ? "Disconnect" : "Connect";
  state.micMuted = false;
  setMicState(false);
  setSpeakerState(false);
  updateInteractiveState();
}

function handleSocketError(message, title = "Server error") {
  dbg("ERROR", title, message);
  showVisibleError(message || "Voice session failed.", title);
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

function handleUnexpectedDisconnect(event, fallbackMessage = "Session disconnected unexpectedly") {
  const messageLines = [fallbackMessage];
  const closeDetails = formatCloseDebugDetails(event);
  if (closeDetails.length) {
    messageLines.push(...closeDetails);
  }
  if (state.lastError && !messageLines.includes(state.lastError)) {
    messageLines.push(`Server error: ${state.lastError}`);
  }
  showVisibleError(messageLines.join("\n"), "Voice session disconnected");
}

function sendRealtimeEvent(event) {
  const logType = event.type === "input_audio_buffer.append" ? null : event.type;
  if (logType) {
    dbg("SEND", logType, event.turn_id || "");
  }
  if (state.ws?.readyState !== WebSocket.OPEN) {
    throw new Error("Realtime WebSocket is not open");
  }
  state.ws.send(JSON.stringify(event));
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
  const pcm = samples instanceof Int16Array ? samples : Int16Array.from(samples);
  const bytes = new Uint8Array(pcm.buffer);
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
  const playbackContext = getPlaybackContext();
  if (playbackContext.state === "suspended") {
    await playbackContext.resume();
  }
}

function stopPlayback() {
  const count = state.playbackSources.size;
  if (count) {
    dbg("AUDIO", `stopping ${count} playback source(s)`);
  }
  state.playbackSources.forEach((source) => {
    try {
      source.stop();
    } catch {
      // Ignore nodes that already ended.
    }
  });
  state.playbackSources.clear();
  state.playbackCursorTime = 0;
}

function stopAssistantAudio() {
  dbg("AUDIO", "stopAssistantAudio — clearing active response and playback queue");
  state.activeResponseId = null;
  stopPlayback();
  setSpeakerState(false);
}

function queuePlaybackAudio(base64Audio) {
  if (!base64Audio) {
    return;
  }

  const playbackContext = getPlaybackContext();
  if (playbackContext.state === "suspended") {
    void playbackContext.resume().catch((error) => console.error("Playback resume failed", error));
  }

  const bytes = base64ToUint8Array(base64Audio);
  const sampleCount = Math.floor(bytes.length / 2);
  if (!sampleCount) {
    return;
  }

  const audioBuffer = playbackContext.createBuffer(1, sampleCount, OUTPUT_SAMPLE_RATE);
  const channel = audioBuffer.getChannelData(0);
  for (let i = 0; i < sampleCount; i += 1) {
    const offset = i * 2;
    const sample = bytes[offset] | (bytes[offset + 1] << 8);
    channel[i] = (sample >= 0x8000 ? sample - 0x10000 : sample) / 0x8000;
  }

  const source = playbackContext.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(playbackContext.destination);

  const startAt = Math.max(playbackContext.currentTime + 0.02, state.playbackCursorTime);
  source.start(startAt);
  state.playbackCursorTime = startAt + audioBuffer.duration;
  state.playbackSources.add(source);
  source.onended = () => {
    state.playbackSources.delete(source);
    if (!state.playbackSources.size) {
      state.playbackCursorTime = 0;
      if (!state.activeResponseId) {
        setSpeakerState(false);
      }
    }
  };
}

function resolveEventTurnId(event, data, type) {
  const explicitTurnId = event.turn_id || data.turn_id;
  if (explicitTurnId) {
    return String(explicitTurnId);
  }

  const responseId = getRealtimeResponseId(data);
  if (responseId && state.responseTurnIds[responseId]) {
    return state.responseTurnIds[responseId];
  }

  const itemId = getRealtimeItemId(data);
  if (itemId && state.itemTurnIds[itemId]) {
    return state.itemTurnIds[itemId];
  }

  if (state.currentTurnId) {
    return state.currentTurnId;
  }

  if (
    type === "response.created"
    || type.endsWith("speech_started")
    || type.endsWith("speech_stopped")
    || type.includes("input_audio_transcription")
    || type.includes("audio_transcript")
  ) {
    const newTurnId = uid();
    startTurnRecord(newTurnId);
    return newTurnId;
  }

  const latestOpenTurn = findLatestOpenTurn();
  return latestOpenTurn?.id || null;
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
  markClientTurnEvent(turnId, payload.event);

  if (payload.event === "turn_completed") {
    applyCompletedMetrics(turnId, payload.payload || computeClientMetrics(turnId) || {});
    if (state.currentTurnId === turnId) {
      state.currentTurnId = null;
    }
  }
}

function handleUpstreamEvent(event) {
  const data = event.type === "upstream_event" && event.data ? event.data : (event.data || event);
  const type = data.type;
  if (!type) {
    dbg("EVENT", "received event with no type", event);
    return;
  }

  const isAudioDelta = type === "response.audio.delta" || type === "response.output_audio.delta";
  if (!isAudioDelta || LOG_AUDIO_DELTAS) {
    dbg("EVENT", type, { turnId: event.turn_id || data.turn_id || state.currentTurnId });
  }

  const turnId = resolveEventTurnId(event, data, type);
  if (turnId) {
    state.currentTurnId = turnId;
    ensureTurnRecord(turnId);
    bindRealtimeTurn(data, turnId);
  }

  if (type === "error" || type === "session.error") {
    const message = data.error?.message || data.message || "Voice session failed.";
    handleSocketError(message);
    return;
  }

  if (type.endsWith("speech_started")) {
    if (turnId) {
      markClientTurnEvent(turnId, "speech_started");
    }
    if (state.activeResponseId || state.playbackSources.size) {
      dbg("EVENT", "speech_started → interrupting active response", state.activeResponseId);
      stopAssistantAudio();
      sendRealtimeEvent({ type: "control.stop_output", turn_id: turnId });
    }
    if (!state.playbackSources.size && !state.activeResponseId) {
      setSpeakerState(false);
    }
    return;
  }

  if (type.endsWith("speech_stopped") && turnId) {
    markClientTurnEvent(turnId, "speech_stopped");
    return;
  }

  if (type === "response.created") {
    const responseId = getRealtimeResponseId(data);
    if (turnId) {
      markClientTurnEvent(turnId, "response_started");
      state.firstAudioSeen.delete(turnId);
    }
    if (responseId) {
      stopPlayback();
      state.activeResponseId = responseId;
      setSpeakerState(true);
    }
    return;
  }

  if (type === "response.audio.done") {
    dbg("AUDIO", "response.audio.done — server finished sending audio (playback continues)");
    return;
  }

  if (type === "response.done") {
    state.activeResponseId = null;
    if (!state.playbackSources.size) {
      setSpeakerState(false);
    }
    return;
  }

  if ((type === "response.audio.delta" || type === "response.output_audio.delta") && data.delta) {
    const incomingResponseId = data.response_id;
    if (state.activeResponseId && incomingResponseId && incomingResponseId !== state.activeResponseId) {
      return;
    }
    if (turnId && !state.firstAudioSeen.has(turnId)) {
      state.firstAudioSeen.add(turnId);
      markClientTurnEvent(turnId, "first_audio_received");
    }
    queuePlaybackAudio(data.delta);
    return;
  }

  if (type.includes("input_audio_transcription") && type.endsWith(".failed")) {
    dbg("ERROR", "Transcription failed", data.error || data);
    return;
  }

  if (type.includes("input_audio_transcription")) {
    appendTranscript("user", extractTranscriptText(data), turnId);
    return;
  }

  if (
    type.includes("audio_transcript")
    || type === "response.text.delta"
    || type === "response.text.done"
    || type === "response.output_audio_transcript.delta"
    || type === "response.output_text.delta"
    || type === "response.output_text.done"
  ) {
    appendTranscript("assistant", extractTranscriptText(data), turnId);
  }
}

async function ensureAudioCapture() {
  if (state.captureContext) {
    if (state.captureContext.state === "suspended") {
      await state.captureContext.resume();
    }
    return;
  }

  const stream = state.localStream || await navigator.mediaDevices.getUserMedia({ audio: true });
  state.localStream = stream;

  const captureContext = new AudioContext({ sampleRate: INPUT_SAMPLE_RATE });
  await captureContext.resume();
  state.captureContext = captureContext;
  await captureContext.audioWorklet.addModule(CAPTURE_WORKLET_PATH);

  state.captureSource = captureContext.createMediaStreamSource(stream);
  state.captureSink = captureContext.createGain();
  state.captureSink.gain.value = 0;

  const processor = new AudioWorkletNode(captureContext, "pcm-capture-processor", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    processorOptions: { bufferSize: CAPTURE_BUFFER_SIZE },
  });
  state.processor = processor;

  processor.port.onmessage = (messageEvent) => {
    if (state.micMuted || state.ws?.readyState !== WebSocket.OPEN) return;

    const pcm = messageEvent.data?.pcm16 instanceof Int16Array
      ? messageEvent.data.pcm16
      : new Int16Array(messageEvent.data?.pcm16 || messageEvent.data || []);
    if (!pcm.length) {
      return;
    }

    state.captureSamplesSent += pcm.length;
    sendRealtimeEvent({
      type: "input_audio_buffer.append",
      audio: encodePcm16ArrayBase64(pcm),
    });
  };

  state.captureSource.connect(processor);
  processor.connect(state.captureSink);
  state.captureSink.connect(captureContext.destination);
}

function finalizeRecordedTurn() {
  const turnId = state.currentTurnId;
  stopAssistantAudio();
  if (!state.connected || !turnId) {
    return;
  }

  if (state.captureSamplesSent < MINIMUM_COMMIT_SAMPLES) {
    dbg("MIC", `buffer too small (${state.captureSamplesSent} samples < ${MINIMUM_COMMIT_SAMPLES}), clearing`);
    if (state.captureSamplesSent > 0) {
      sendRealtimeEvent({ type: "input_audio_buffer.clear", turn_id: turnId });
      state.captureSamplesSent = 0;
    }
    return;
  }

  sendRealtimeEvent({ type: "input_audio_buffer.commit", turn_id: turnId });
  state.captureSamplesSent = 0;
}

function connectMode3() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${protocol}//${window.location.host}/api/openai-realtime-server/session`;
  dbg("WS", "connecting to", url);

  state.expectingDisconnect = false;
  state.ws = new WebSocket(url);
  state.ws.onopen = async () => {
    await ensurePlaybackReady();
    setConnected(true);
  };
  state.ws.onmessage = (messageEvent) => {
    const payload = JSON.parse(messageEvent.data);
    if (payload.type === "telemetry") {
      handleTelemetry(payload.data);
      return;
    }
    if (payload.type === "upstream_event") {
      handleUpstreamEvent(payload);
      return;
    }
    if (payload.type === "turn") {
      dbg("TURN", "new turn from server", payload.turn_id);
      state.currentTurnId = payload.turn_id;
      ensureTurnRecord(payload.turn_id);
      return;
    }
    if (payload.type === "connected") {
      dbg("WS", "server confirmed connected", payload.mode);
      return;
    }
    if (payload.type === "error") {
      handleSocketError(payload.message);
      return;
    }
    dbg("WS", "unhandled message type", payload.type);
  };
  state.ws.onerror = (event) => {
    dbg("ERROR", "WebSocket error event", event);
    if (!state.expectingDisconnect) {
      handleSocketError("WebSocket transport error.", "Transport error");
    }
  };
  state.ws.onclose = (event) => {
    dbg("WS", `WebSocket closed: code=${event.code} reason="${event.reason}" clean=${event.wasClean}`);
    const wasActive = state.connected || Boolean(state.currentTurnId);
    if (!state.expectingDisconnect && wasActive && event.code !== 1000) {
      handleUnexpectedDisconnect(event);
    }
    setConnected(false);
  };
}

async function disconnectMode3() {
  dbg("CONN", "disconnecting Mode 3");
  state.expectingDisconnect = true;
  stopAssistantAudio();

  if (state.ws) {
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
    await state.captureContext.close();
    state.captureContext = null;
  }
  if (state.localStream) {
    state.localStream.getTracks().forEach((track) => track.stop());
    state.localStream = null;
  }
  if (state.playbackContext) {
    await state.playbackContext.close();
    state.playbackContext = null;
  }

  state.captureSamplesSent = 0;
  state.currentTurnId = null;
  state.activeResponseId = null;
  resetRealtimeTurnMappings();
  setConnected(false);
}

function toggleMic() {
  if (!state.connected) return;
  const muted = !state.micMuted;
  setMicState(muted);
  if (muted) {
    sendRealtimeEvent({ type: "input_audio_buffer.clear" });
  }
}

els.connectBtn.addEventListener("click", async () => {
  try {
    if (state.connected) {
      await disconnectMode3();
    } else {
      await ensureAudioCapture();
      connectMode3();
    }
  } catch (error) {
    console.error(error);
    handleSocketError(`Connection failed: ${error.message}`, "Connection failed");
    await disconnectMode3();
  }
});

els.micBtn?.addEventListener("click", () => {
  toggleMic();
});

els.speakerBtn?.addEventListener("click", () => {
  if (!state.connected) return;
  stopAssistantAudio();
});

els.errorDismissBtn.addEventListener("click", () => {
  clearVisibleError();
});

if (els.copyTranscriptBtn) {
  els.copyTranscriptBtn.addEventListener("click", () => {
    const text = state.turns
      .filter((t) => t.user.trim() || t.assistant.trim())
      .map((t) => {
        let s = "";
        if (t.user.trim()) s += `You: ${t.user.trim()}\n`;
        if (t.assistant.trim()) s += `Rosie: ${t.assistant.trim()}\n`;
        return s;
      })
      .join("\n");
    navigator.clipboard.writeText(text).then(() => {
      els.copyTranscriptBtn.textContent = "✅";
      setTimeout(() => { els.copyTranscriptBtn.textContent = "📋"; }, 1500);
    });
  });
}

renderTranscripts();
renderMetrics();
renderMetricHistory();
updateComparisonTable();
setConnected(false);
