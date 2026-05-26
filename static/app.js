const DEBUG = true;
const LOG_AUDIO_DELTAS = false; // set true to log every audio chunk (very noisy)

function dbg(category, ...args) {
  if (!DEBUG) return;
  const ts = new Date().toISOString().slice(11, 23);
  console.log(`%c[${ts}][${category}]`, `color: ${LOG_COLORS[category] || '#888'}; font-weight: bold`, ...args);
}
const LOG_COLORS = {
  WS: '#2196F3',       // blue - websocket lifecycle
  EVENT: '#4CAF50',    // green - upstream events
  SEND: '#FF9800',     // orange - outgoing events
  AUDIO: '#9C27B0',    // purple - audio playback
  MIC: '#E91E63',      // pink - microphone/capture
  TURN: '#00BCD4',     // cyan - turn management
  TOOL: '#795548',     // brown - tool calls
  ERROR: '#F44336',    // red - errors
  STATE: '#607D8B',    // gray - state changes
  CONN: '#3F51B5',     // indigo - connection lifecycle
};

const INPUT_SAMPLE_RATE = 24000;
const OUTPUT_SAMPLE_RATE = 24000;
const CAPTURE_BUFFER_SIZE = 2048;
const CAPTURE_WORKLET_PATH = "/pcm-capture-processor.js";
const MINIMUM_COMMIT_SAMPLES = INPUT_SAMPLE_RATE / 10;
const INITIAL_GREETING_PROMPT = "Greet the user briefly in 1-2 short sentences. Introduce yourself as Rosie and ask what you can help with.";
const MIC_CONSTRAINTS = {
  audio: {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  },
};

const MODE_LABELS = {
  "voice-live-server": "Mode 1",
  "openai-realtime-client": "Mode 2",
  "openai-realtime-server": "Mode 3",
  "voice-live-agent": "Mode 4",
};

const COMPARISON_METRICS = [
  { key: "eos_to_first_audio_ms", label: "EOS→First Audio" },
  { key: "tool_duration_ms", label: "Tool" },
  { key: "pre_tool_transport_ms", label: "Pre-tool" },
];

const state = {
  mode: "voice-live-server",
  connected: false,
  ws: null,
  peer: null,
  dataChannel: null,
  localStream: null,
  processor: null,
  captureContext: null,
  captureSource: null,
  captureSink: null,
  captureWorkletLoaded: false,
  playbackContext: null,
  playbackCursorTime: 0,
  playbackSources: new Set(),
  remoteAudioEl: null,
  voiceLiveCallId: null,
  currentTurnId: null,
  activeResponseId: null,
  closedResponseIds: new Set(),
  latestMetricsByMode: {},
  turns: [],
  comparisonTurns: [],
  responseTurnIds: {},
  itemTurnIds: {},
  clientTurnEvents: {},
  firstAudioSeen: new Set(),
  recording: false,
  togglingRecording: false,
  captureSamplesSent: 0,
  micMuted: false,
  initialGreetingRequested: false,
  lastError: null,
  expectingDisconnect: false,
};

const els = {
  modeSelect: document.getElementById("modeSelect"),
  connectBtn: document.getElementById("connectBtn"),
  pttBtn: document.getElementById("micBtn") || document.getElementById("pttBtn"),
  appVersion: document.getElementById("appVersion"),
  errorBanner: document.getElementById("errorBanner"),
  errorTitle: document.getElementById("errorTitle"),
  errorMessage: document.getElementById("errorMessage"),
  errorDismissBtn: document.getElementById("errorDismissBtn"),
  userTranscript: document.getElementById("userTranscript"),
  assistantTranscript: document.getElementById("assistantTranscript"),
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

function ensureClientTurnEvents(turnId, mode = state.mode) {
  if (!turnId) {
    return null;
  }
  if (!state.clientTurnEvents[turnId]) {
    state.clientTurnEvents[turnId] = {
      mode,
      turnStartMs: nowMs(),
      events: {},
    };
  }
  state.clientTurnEvents[turnId].mode = mode;
  return state.clientTurnEvents[turnId];
}

function markClientTurnEvent(turnId, event, mode = state.mode) {
  const turnEvents = ensureClientTurnEvents(turnId, mode);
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

function closeRealtimeResponse(responseId = state.activeResponseId) {
  if (!responseId) {
    return;
  }
  state.closedResponseIds.add(String(responseId));
  if (state.activeResponseId === responseId) {
    state.activeResponseId = null;
  }
}

function reopenRealtimeResponse(responseId) {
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

function ensureTurnRecord(turnId, mode = state.mode) {
  if (!turnId) {
    return null;
  }

  let turn = state.turns.find((entry) => entry.id === turnId);
  if (!turn) {
    turn = {
      id: turnId,
      number: state.turns.length + 1,
      mode,
      user: "",
      assistant: "",
      metrics: null,
    };
    state.turns.push(turn);
  } else if (mode) {
    turn.mode = mode;
  }

  return turn;
}

function findTurn(turnId) {
  return state.turns.find((entry) => entry.id === turnId) || null;
}

function findLatestOpenTurn(mode = state.mode) {
  return [...state.turns]
    .reverse()
    .find((turn) => turn.mode === mode && !turn.metrics) || null;
}

function startTurnRecord(turnId, { mode = state.mode, userText = "" } = {}) {
  const turn = ensureTurnRecord(turnId, mode);
  if (!turn) {
    return null;
  }
  if (userText) {
    turn.user = userText;
  }
  markClientTurnEvent(turn.id, "turn_started", mode);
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

function appendTranscript(role, text, turnId = state.currentTurnId, mode = state.mode) {
  if (!text) {
    return;
  }
  const turn = ensureTurnRecord(turnId, mode);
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
    existing.mode = turn.mode;
    existing.metrics = { ...turn.metrics };
    return;
  }
  state.comparisonTurns.push({
    id: turn.id,
    mode: turn.mode,
    metrics: { ...turn.metrics },
  });
}

function applyCompletedMetrics(turnId, mode, metrics = {}) {
  const turn = ensureTurnRecord(turnId, mode);
  if (!turn) {
    return;
  }
  turn.metrics = metrics;
  state.latestMetricsByMode[mode || state.mode] = metrics;
  upsertComparisonTurn(turn);
  renderMetrics(metrics);
  renderMetricHistory();
  updateComparisonTable();
}

function clearConversationUi() {
  state.turns = [];
  state.currentTurnId = null;
  state.activeResponseId = null;
  setPttState(false);
  resetRealtimeTurnMappings();
  clearVisibleError();
  renderTranscripts();
  renderMetrics();
  renderMetricHistory();
  updateComparisonTable();
}

function formatModeLabel(mode) {
  return MODE_LABELS[mode] || mode || "—";
}

function renderTranscriptPanel(role) {
  const turnsWithText = state.turns.filter((turn) => turn[role].trim());
  if (!turnsWithText.length) {
    return '<div class="transcript-empty">No transcript yet.</div>';
  }

  return turnsWithText
    .map((turn) => {
      const content = escapeHtml(turn[role]).replace(/\n/g, "<br>");
      return `<div class="transcript-turn" data-turn-label="Turn ${turn.number}"><div class="transcript-turn-text">${content}</div></div>`;
    })
    .join("");
}

function renderTranscripts() {
  if (els.userTranscript) {
    els.userTranscript.innerHTML = renderTranscriptPanel("user");
    queueScrollToBottom(els.userTranscript);
  }
  if (els.assistantTranscript) {
    els.assistantTranscript.innerHTML = renderTranscriptPanel("assistant");
    queueScrollToBottom(els.assistantTranscript);
  }
}

function formatMs(v) {
  if (!Number.isFinite(v)) {
    return "—";
  }
  if (v >= 1000) {
    return `${(v / 1000).toFixed(v >= 10000 ? 0 : 1).replace(/\.0$/, "")}s`;
  }
  return `${Math.round(v)}ms`;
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

function showVisibleError(message, title = "Voice session error") {
  state.lastError = message || title;
  console.error(state.lastError);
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
      <td>${escapeHtml(formatModeLabel(turn.mode))}</td>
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
  const sorted = [...values].sort((a, b) => a - b);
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

  if (!state.comparisonTurns.length) {
    els.comparisonBody.innerHTML = '<tr><td colspan="11" class="comparison-empty">No completed turns yet.</td></tr>';
    return;
  }

  const grouped = new Map();
  state.comparisonTurns.forEach((turn) => {
    if (!turn.metrics) {
      return;
    }
    if (!grouped.has(turn.mode)) {
      grouped.set(turn.mode, []);
    }
    grouped.get(turn.mode).push(turn);
  });

  const rows = [...grouped.entries()]
    .sort(([left], [right]) => formatModeLabel(left).localeCompare(formatModeLabel(right)))
    .map(([mode, turns]) => {
      const cells = COMPARISON_METRICS.map(({ key }) => {
        const summary = summarizeMetric(turns, key);
        return `
          <td>${formatMs(summary.avg)}</td>
          <td>${formatMs(summary.stdDev)}</td>
          <td>${formatMs(summary.p95)}</td>
        `;
      }).join("");

      return `
        <tr>
          <td>${escapeHtml(formatModeLabel(mode))}</td>
          ${cells}
          <td>${turns.length}</td>
        </tr>
      `;
    });

  els.comparisonBody.innerHTML = rows.join("");
}

function setPttState(recording) {
  if (state.mode === "voice-live-server") {
    state.micMuted = !recording;
    els.pttBtn.classList.toggle("active", recording);
    els.pttBtn.classList.toggle("muted", !recording);
    els.pttBtn.setAttribute("aria-pressed", String(!recording));
    els.pttBtn.textContent = recording ? "🎙️ Mic On" : "🔇 Muted";
    return;
  }
  state.recording = recording;
  els.pttBtn.classList.toggle("active", recording);
  els.pttBtn.classList.remove("muted");
  els.pttBtn.setAttribute("aria-pressed", String(recording));
  els.pttBtn.textContent = recording ? "🔴 Recording... (click to stop)" : "Click to Talk";
}

function setConnected(connected) {
  dbg('STATE', `connected → ${connected} (mode: ${state.mode})`);
  state.connected = connected;
  if (connected) {
    state.expectingDisconnect = false;
    clearVisibleError();
  }
  els.connectBtn.textContent = connected ? "Disconnect" : "Connect";
  if (state.mode === "voice-live-server") {
    setPttState(true);
  } else if (!connected) {
    setPttState(false);
  }
}

function sendRealtimeEvent(event) {
  const logType = event.type === 'input_audio_buffer.append' ? null : event.type;
  if (logType) dbg('SEND', logType, event.turn_id || '');
  if (
    (state.mode === "openai-realtime-client" || state.mode === "voice-live-agent")
    && state.dataChannel?.readyState === "open"
  ) {
    state.dataChannel.send(JSON.stringify(event));
    return;
  }
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(event));
  } else if (logType) {
    dbg('ERROR', 'sendRealtimeEvent called but WS not open, readyState:', state.ws?.readyState);
  }
}

function modeNeedsClientGreeting(mode = state.mode) {
  return mode === "openai-realtime-client" || mode === "voice-live-agent";
}

function buildResponseConfig(response = {}, mode = state.mode) {
  if (mode === "openai-realtime-client") {
    return { ...response };
  }
  return { modalities: ["text", "audio"], ...response };
}

function maybeRequestInitialGreeting() {
  if (!state.connected || state.initialGreetingRequested || !modeNeedsClientGreeting(state.mode)) {
    return;
  }
  if (state.dataChannel?.readyState !== "open") {
    dbg('CONN', 'greeting deferred — data channel not open yet');
    return;
  }
  state.initialGreetingRequested = true;
  dbg('CONN', 'requesting initial greeting for', state.mode);
  sendRealtimeEvent({
    type: "response.create",
    response: buildResponseConfig({
      instructions: INITIAL_GREETING_PROMPT,
    }),
  });
}

function modeUsesPlaybackContext(mode = state.mode) {
  return mode === "voice-live-server" || mode === "openai-realtime-server";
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
  if (count) dbg('AUDIO', `stopping ${count} playback source(s)`);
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
  dbg('AUDIO', 'stopAssistantAudio — clearing activeResponseId and stopping playback');
  state.activeResponseId = null;
  stopPlayback();
  if (state.remoteAudioEl) {
    state.remoteAudioEl.muted = true;
  }
}

async function waitForIceGatheringComplete(peer) {
  if (peer.iceGatheringState === "complete") {
    return;
  }

  await new Promise((resolve) => {
    let settled = false;
    const check = () => {
      if (peer.iceGatheringState === "complete") {
        finish();
      }
    };
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutId);
      peer.removeEventListener("icegatheringstatechange", check);
      resolve();
    };
    const timeoutId = setTimeout(finish, 10000);
    peer.addEventListener("icegatheringstatechange", check);
  });
}

function cancelActiveResponse() {
  const responseId = state.activeResponseId;
  if (responseId) {
    closeRealtimeResponse(responseId);
  }
  stopAssistantAudio();
  if (!state.connected) {
    return;
  }
  if (state.mode === "voice-live-server" || state.mode === "openai-realtime-server") {
    sendRealtimeEvent({ type: "control.stop_output", turn_id: state.currentTurnId });
  } else if (state.mode === "openai-realtime-client") {
    sendRealtimeEvent({ type: "response.cancel" });
  }
}

function finalizeRecordedTurn() {
  stopAssistantAudio();
  const turnId = state.currentTurnId;
  if (!state.connected || !modeUsesPlaybackContext(state.mode) || !turnId) {
    return;
  }
  if (state.captureSamplesSent < MINIMUM_COMMIT_SAMPLES) {
    dbg('MIC', `buffer too small (${state.captureSamplesSent} samples < ${MINIMUM_COMMIT_SAMPLES}), clearing`);
    if (state.captureSamplesSent > 0) {
      sendRealtimeEvent({ type: "input_audio_buffer.clear", turn_id: turnId });
      state.captureSamplesSent = 0;
    }
    return;
  }

  sendRealtimeEvent({ type: "input_audio_buffer.commit", turn_id: turnId });
  state.captureSamplesSent = 0;
}

function queuePlaybackAudio(base64Audio) {
  if (!base64Audio) {
    return;
  }

  const playbackContext = getPlaybackContext();
  if (playbackContext.state === "suspended") {
    void playbackContext.resume().catch((err) => console.error("Playback resume failed", err));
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
    }
  };
}

function handleTelemetry(payload) {
  if (!payload) {
    return;
  }

  const turnId = payload.turn_id || state.currentTurnId;
  const mode = payload.mode || state.mode;

  if (payload.event === "tool_call_started" && turnId) {
    markClientTurnEvent(turnId, "tool_call_started", mode);
    return;
  }

  if (payload.event === "tool_call_completed" && turnId) {
    markClientTurnEvent(turnId, "tool_call_completed", mode);
    return;
  }

  if (payload.event !== "turn_completed") {
    return;
  }

  applyCompletedMetrics(turnId, mode, payload.payload || {});
}

async function callSearchTool(query, turnId) {
  const res = await fetch("/api/tools/search-hcdom", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, turn_id: turnId }),
  });
  if (!res.ok) {
    throw new Error(await res.text());
  }
  return res.json();
}

function resolveClientRealtimeTurnId(data, type, mode) {
  const explicitTurnId = data.turn_id ? String(data.turn_id) : null;
  if (explicitTurnId) {
    return explicitTurnId;
  }

  const responseId = getRealtimeResponseId(data);
  if (responseId && state.responseTurnIds[responseId]) {
    return state.responseTurnIds[responseId];
  }

  const itemId = getRealtimeItemId(data);
  if (itemId && state.itemTurnIds[itemId]) {
    return state.itemTurnIds[itemId];
  }

  const currentTurn = state.currentTurnId ? findTurn(state.currentTurnId) : null;
  const canReuseCurrentTurn = currentTurn && !currentTurn.metrics;
  if (canReuseCurrentTurn) {
    return currentTurn.id;
  }

  const latestOpenTurn = findLatestOpenTurn(mode);
  if (latestOpenTurn) {
    return latestOpenTurn.id;
  }

  if (
    type === "response.created"
    || type === "response.done"
    || type.includes("input_audio_transcription")
    || type.endsWith("speech_started")
    || type.endsWith("speech_stopped")
    || type.includes("audio_transcript")
    || type === "response.text.delta"
    || type === "response.text.done"
    || type === "response.output_text.delta"
    || type === "response.output_text.done"
    || type === "output_audio_buffer.started"
  ) {
    const newTurnId = uid();
    startTurnRecord(newTurnId, { mode });
    return newTurnId;
  }

  return state.currentTurnId;
}

function resolveEventTurnId(event, data, type) {
  const mode = event.mode || state.mode;
  if (mode === "openai-realtime-client" || mode === "voice-live-agent") {
    return resolveClientRealtimeTurnId(data, type, mode);
  }
  return event.turn_id || data.turn_id || state.currentTurnId;
}

function handleRealtimeFunctionCall(event, turnId, mode) {
  if (
    mode !== "openai-realtime-client"
    || event.type !== "response.function_call_arguments.done"
    || event.name !== "search_hcdom"
  ) {
    return;
  }

  const args = JSON.parse(event.arguments || "{}");
  markClientTurnEvent(turnId, "tool_call_started", mode);
  callSearchTool(args.query, turnId)
    .then((toolResponse) => {
      const output = JSON.stringify(toolResponse.tool_result);
      markClientTurnEvent(turnId, "tool_call_completed", mode);
      sendRealtimeEvent({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: event.call_id, output },
      });
      sendRealtimeEvent({ type: "response.create", response: buildResponseConfig() });
    })
    .catch((err) => console.error(err));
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
  dbg('ERROR', title, message);
  showVisibleError(message || "Voice session failed.", title);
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

function handleUpstreamEvent(event) {
  const data = event.type === "upstream_event" && event.data ? event.data : (event.data || event);
  const type = data.type;
  const mode = event.mode || state.mode;
  if (!type) {
    dbg('EVENT', 'received event with no type', event);
    return;
  }

  // Log all events except noisy audio deltas
  const isAudioDelta = type === "response.audio.delta" || type === "response.output_audio.delta";
  if (!isAudioDelta || LOG_AUDIO_DELTAS) {
    dbg('EVENT', type, { mode, turnId: event.turn_id || data.turn_id || state.currentTurnId });
  }

  const turnId = resolveEventTurnId(event, data, type);
  if (turnId) {
    state.currentTurnId = turnId;
    ensureTurnRecord(turnId, mode);
    bindRealtimeTurn(data, turnId);
  }

  if (type === "error" || type === "session.error" || type === "rtc.call.error") {
    const message = data.error?.message || data.message || "Voice session failed.";
    handleSocketError(message);
    return;
  }

  if (type === "session.end") {
    setConnected(false);
    return;
  }

  if (type.endsWith("speech_started")) {
    if (turnId) {
      markClientTurnEvent(turnId, "speech_started", mode);
    }
    if (state.activeResponseId !== null) {
      dbg('EVENT', 'speech_started → interrupting active response', state.activeResponseId);
      closeRealtimeResponse(state.activeResponseId);
      stopAssistantAudio();
    }
  }
  if (type.endsWith("speech_stopped") && turnId) {
    markClientTurnEvent(turnId, "speech_stopped", mode);
  }

  if (isPlaybackInterruptionEvent(type)) {
    closeRealtimeResponse(getRealtimeResponseId(data) || state.activeResponseId);
    stopAssistantAudio();
    return;
  }

  if (type === "response.created") {
    const newId = getRealtimeResponseId(data);
    dbg('EVENT', 'response.created — new response:', newId);
    if (turnId) {
      markClientTurnEvent(turnId, "response_started", mode);
    }
    if (newId) {
      reopenRealtimeResponse(newId);
      stopPlayback();
      state.activeResponseId = newId;
      state.firstAudioSeen.delete(turnId);
      if (state.remoteAudioEl) {
        state.remoteAudioEl.muted = false;
        void state.remoteAudioEl.play().catch(() => {});
      }
    }
    return;
  }

  if (type === "output_audio_buffer.started" && turnId && !state.firstAudioSeen.has(turnId)) {
    state.firstAudioSeen.add(turnId);
    markClientTurnEvent(turnId, "first_audio_received", mode);
    return;
  }

  if (type === "response.audio.done") {
    closeRealtimeResponse(getRealtimeResponseId(data) || state.activeResponseId);
    dbg('AUDIO', 'response.audio.done — server finished sending audio (playback continues)');
    return;
  }

  if (type === "response.done") {
    dbg('EVENT', 'response.done — response fully complete');
    closeRealtimeResponse(getRealtimeResponseId(data) || state.activeResponseId);
    if (turnId && (mode === "openai-realtime-client" || mode === "voice-live-agent")) {
      markClientTurnEvent(turnId, "response_completed", mode);
      applyCompletedMetrics(turnId, mode, computeClientMetrics(turnId) || {});
      state.currentTurnId = null;
    }
    return;
  }

  if (type === "response.audio.delta" || type === "response.output_audio.delta") {
    const incomingId = data.response_id ? String(data.response_id) : null;
    if (incomingId && state.closedResponseIds.has(incomingId)) {
      return;
    }
    if (state.activeResponseId === null) {
      return;
    }
    if (incomingId && incomingId !== state.activeResponseId) {
      return;
    }
    if (turnId && !state.firstAudioSeen.has(turnId)) {
      state.firstAudioSeen.add(turnId);
      markClientTurnEvent(turnId, "first_audio_received", mode);
    }
    if (mode !== "voice-live-agent") {
      queuePlaybackAudio(data.delta);
    }
    return;
  }

  if (type.includes("input_audio_transcription")) {
    appendTranscript("user", extractTranscriptText(data), turnId, mode);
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
    appendTranscript("assistant", extractTranscriptText(data), turnId, mode);
    return;
  }

  if (type === "response.function_call_arguments.done") {
    handleRealtimeFunctionCall(data, turnId, mode);
  }
}

function connectWebSocket(path) {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${protocol}//${window.location.host}${path}`;
  dbg('WS', 'connecting to', url);
  state.expectingDisconnect = false;
  state.ws = new WebSocket(url);
  state.ws.onmessage = (msg) => {
    const payload = JSON.parse(msg.data);
    if (payload.type === "telemetry") {
      handleTelemetry(payload.data);
    } else if (payload.type === "upstream_event") {
      handleUpstreamEvent(payload);
    } else if (payload.type === "turn") {
      dbg('TURN', 'new turn from server:', payload.turn_id);
      state.currentTurnId = payload.turn_id;
      ensureTurnRecord(payload.turn_id, payload.mode || state.mode);
    } else if (payload.type === "connected") {
      dbg('WS', 'server confirmed connected, mode:', payload.mode);
    } else if (payload.type === "error") {
      handleSocketError(payload.message);
    } else {
      dbg('WS', 'unhandled message type:', payload.type);
    }
  };
  state.ws.onopen = () => {
    dbg('WS', 'WebSocket opened');
    setConnected(true);
  };
  state.ws.onerror = (evt) => {
    dbg('ERROR', 'WebSocket error event', evt);
    if (!state.expectingDisconnect) {
      handleSocketError("WebSocket transport error.", "Transport error");
    }
  };
  state.ws.onclose = (event) => {
    dbg('WS', `WebSocket closed: code=${event.code} reason="${event.reason}" clean=${event.wasClean}`);
    const wasActive = state.connected || (state.mode !== "voice-live-server" && state.recording) || Boolean(state.currentTurnId);
    const intentional = state.expectingDisconnect;
    if (!intentional && wasActive && event.code !== 1000) {
      handleUnexpectedDisconnect(event);
    }
    setConnected(false);
  };
}

async function connectClientRealtime() {
  const response = await fetch("/api/realtime-client/session", { method: "POST" });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  const bootstrap = await response.json();
  const token = bootstrap.client_secret || bootstrap.session?.client_secret?.value || bootstrap.session?.client_secret;
  if (!token) throw new Error("Missing client secret");

  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  state.localStream = stream;

  const peer = new RTCPeerConnection();
  state.peer = peer;
  stream.getTracks().forEach((track) => peer.addTrack(track, stream));

  const audio = document.createElement("audio");
  audio.autoplay = true;
  state.remoteAudioEl = audio;
  peer.ontrack = (ev) => {
    audio.muted = false;
    audio.srcObject = ev.streams[0];
  };

  const dc = peer.createDataChannel("oai-events");
  state.dataChannel = dc;
  dc.onmessage = (ev) => {
    const data = JSON.parse(ev.data);
    handleUpstreamEvent(data);
  };
  dc.onopen = () => {
    setConnected(true);
    if (bootstrap.session_update) {
      dc.send(JSON.stringify(bootstrap.session_update));
    }
    maybeRequestInitialGreeting();
  };

  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);
  const sdpRes = await fetch(bootstrap.webrtc_url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/sdp",
    },
    body: offer.sdp,
  });
  const answer = await sdpRes.text();
  if (!sdpRes.ok) {
    throw new Error(`Connection failed: ${answer}`);
  }
  await peer.setRemoteDescription({ type: "answer", sdp: answer });
}

async function connectVoiceLiveAgent() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  state.localStream = stream;

  const peer = new RTCPeerConnection();
  state.peer = peer;
  stream.getTracks().forEach((track) => peer.addTrack(track, stream));

  const audio = document.createElement("audio");
  audio.autoplay = true;
  state.remoteAudioEl = audio;
  peer.ontrack = (ev) => {
    audio.muted = false;
    audio.srcObject = ev.streams[0];
  };

  const dc = peer.createDataChannel("voice-live-events");
  state.dataChannel = dc;
  dc.onmessage = (ev) => {
    try {
      handleUpstreamEvent(JSON.parse(ev.data));
    } catch (err) {
      console.error("Failed to parse Voice Live event", err);
    }
  };
  dc.onopen = () => {
    setConnected(true);
    maybeRequestInitialGreeting();
  };
  dc.onclose = () => {
    if (!state.expectingDisconnect && state.connected) {
      handleSocketError("Session disconnected unexpectedly. Voice Live data channel closed.", "Voice session disconnected");
    }
    setConnected(false);
  };

  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);
  await waitForIceGatheringComplete(peer);

  const sdpRes = await fetch("/api/voice-live-agent/sdp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sdp_offer: peer.localDescription?.sdp || offer.sdp }),
  });
  if (!sdpRes.ok) {
    throw new Error(await sdpRes.text());
  }

  const { sdp_answer: sdpAnswer, call_id: callId } = await sdpRes.json();
  if (!sdpAnswer || !callId) {
    throw new Error("Mode 4 SDP exchange did not return call details");
  }
  state.voiceLiveCallId = callId;

  const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const telemetryUrl = `${wsProtocol}//${window.location.host}/api/voice-live-agent/telemetry/${encodeURIComponent(callId)}`;
  state.expectingDisconnect = false;
  const telemetryWs = new WebSocket(telemetryUrl);
  state.ws = telemetryWs;
  telemetryWs.onmessage = (msg) => {
    const payload = JSON.parse(msg.data);
    if (payload.type === "telemetry") {
      handleTelemetry(payload.data);
    } else if (payload.type === "turn") {
      state.currentTurnId = payload.turn_id;
      ensureTurnRecord(payload.turn_id, payload.mode || state.mode);
    } else if (payload.type === "error") {
      handleSocketError(payload.message);
    }
  };

  await new Promise((resolve, reject) => {
    telemetryWs.onopen = () => resolve();
    telemetryWs.onerror = () => reject(new Error("Mode 4 telemetry WebSocket connection failed"));
    setTimeout(() => reject(new Error("Mode 4 telemetry WebSocket timeout")), 10000);
  });

  telemetryWs.onclose = (event) => {
    if (state.voiceLiveCallId === callId) {
      state.voiceLiveCallId = null;
    }
    const wasActive = state.connected || (state.mode !== "voice-live-server" && state.recording) || Boolean(state.currentTurnId);
    if (!state.expectingDisconnect && wasActive && event.code !== 1000) {
      handleUnexpectedDisconnect(event, "Session disconnected unexpectedly (Mode 4 telemetry WebSocket closed)");
    }
    setConnected(false);
  };

  await peer.setRemoteDescription({ type: "answer", sdp: sdpAnswer });
}

async function connectCurrentMode() {
  state.mode = els.modeSelect.value;
  dbg('CONN', `connecting mode: ${state.mode}`);
  state.initialGreetingRequested = false;
  state.expectingDisconnect = false;
  clearVisibleError();
  if (state.mode === "voice-live-agent") {
    await connectVoiceLiveAgent();
    return;
  }
  if (state.mode === "openai-realtime-client") {
    await connectClientRealtime();
    return;
  }
  if (modeUsesPlaybackContext(state.mode)) {
    await ensurePlaybackReady();
    await ensureAudioCapture();
  }
  const path = state.mode === "voice-live-server" ? "/api/voice-live/session" : "/api/realtime-server/session";
  connectWebSocket(path);
}

async function disconnectCurrentMode() {
  dbg('CONN', 'disconnecting', state.mode);
  stopAssistantAudio();
  state.expectingDisconnect = true;

  const voiceLiveCallId = state.voiceLiveCallId;
  state.voiceLiveCallId = null;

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
    state.localStream.getTracks().forEach((t) => t.stop());
    state.localStream = null;
  }
  if (state.remoteAudioEl) {
    state.remoteAudioEl.pause();
    state.remoteAudioEl.srcObject = null;
    state.remoteAudioEl = null;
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
    state.captureContext.close();
    state.captureContext = null;
  }
  if (state.playbackContext) {
    state.playbackContext.close();
    state.playbackContext = null;
  }
  state.captureWorkletLoaded = false;
  state.captureSamplesSent = 0;
  state.initialGreetingRequested = false;
  state.closedResponseIds.clear();
  resetRealtimeTurnMappings();
  setConnected(false);

  if (voiceLiveCallId) {
    try {
      await fetch(`/api/voice-live-agent/disconnect/${encodeURIComponent(voiceLiveCallId)}`, { method: "POST" });
    } catch (err) {
      console.warn("Mode 4 disconnect cleanup failed", err);
    }
  }
}

async function ensureAudioCapture() {
  if (state.mode === "openai-realtime-client" || state.mode === "voice-live-agent") {
    return;
  }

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
  state.captureContext = captureContext;
  await captureContext.audioWorklet.addModule(CAPTURE_WORKLET_PATH);
  state.captureWorkletLoaded = true;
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

  processor.port.onmessage = (event) => {
    if (!state.connected || state.mode === "openai-realtime-client" || state.mode === "voice-live-agent") {
      return;
    }

    const pcm = event.data?.pcm16 instanceof Int16Array
      ? event.data.pcm16
      : new Int16Array(event.data?.pcm16 || event.data || []);
    if (!pcm.length) {
      return;
    }

    if (state.mode === "voice-live-server") {
      if (state.micMuted) {
        return;
      }
      sendRealtimeEvent({
        type: "input_audio_buffer.append",
        audio: encodePcm16ArrayBase64(pcm),
      });
      return;
    }

    if (state.recording && state.currentTurnId) {
      state.captureSamplesSent += pcm.length;
    }
    sendRealtimeEvent({
      type: "input_audio_buffer.append",
      audio: encodePcm16ArrayBase64(pcm),
      turn_id: state.recording ? state.currentTurnId : undefined,
    });
  };

  state.captureSource.connect(processor);
  processor.connect(state.captureSink);
  state.captureSink.connect(captureContext.destination);
}

async function beginTurn() {
  if (state.mode === "voice-live-agent") {
    dbg('TURN', 'beginTurn (Mode 4 — PTT only)');
    stopAssistantAudio();
    setPttState(true);
    return;
  }

  state.currentTurnId = uid();
  state.captureSamplesSent = 0;
  dbg('TURN', `beginTurn ${state.currentTurnId} (${state.mode})`);
  stopAssistantAudio();
  startTurnRecord(state.currentTurnId);
  setPttState(true);
  if (modeUsesPlaybackContext(state.mode)) {
    await ensurePlaybackReady();
    await ensureAudioCapture();
    sendRealtimeEvent({ type: "control.start_turn", turn_id: state.currentTurnId });
  }
}

function endTurn() {
  dbg('TURN', `endTurn — samples sent: ${state.captureSamplesSent}`);
  setPttState(false);
  finalizeRecordedTurn();
}

async function toggleTurn() {
  if (!state.connected || state.togglingRecording) {
    return;
  }

  if (state.mode === "voice-live-server") {
    const muted = !state.micMuted;
    setPttState(!muted);
    if (muted) {
      sendRealtimeEvent({ type: "input_audio_buffer.clear" });
    }
    return;
  }

  state.togglingRecording = true;
  try {
    if (state.recording) {
      endTurn();
    } else {
      await beginTurn();
    }
  } catch (err) {
    console.error(err);
    setPttState(false);
    handleSocketError(`Audio capture failed: ${err.message}`, "Audio capture failed");
  } finally {
    state.togglingRecording = false;
  }
}

function sendBenchmarkPrompt(prompt) {
  if (state.mode === "voice-live-agent") {
    console.warn("Mode 4 benchmark prompts are server-owned in split-channel mode.");
    return;
  }

  state.currentTurnId = uid();
  stopAssistantAudio();
  startTurnRecord(state.currentTurnId, { userText: prompt });
  if (modeUsesPlaybackContext(state.mode)) {
    void ensurePlaybackReady();
    sendRealtimeEvent({ type: "control.start_turn", turn_id: state.currentTurnId });
  }
  sendRealtimeEvent({
    type: "conversation.item.create",
    ...(state.mode === "openai-realtime-client" ? {} : { turn_id: state.currentTurnId }),
    item: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: prompt }],
    },
  });
  sendRealtimeEvent({
    type: "response.create",
    ...(state.mode === "openai-realtime-client" ? {} : { turn_id: state.currentTurnId }),
    response: buildResponseConfig(),
  });
}

els.connectBtn.addEventListener("click", async () => {
  try {
    if (state.connected) {
      await disconnectCurrentMode();
    } else {
      await connectCurrentMode();
    }
  } catch (err) {
    console.error(err);
    handleSocketError(`Connection failed: ${err.message}`, "Connection failed");
    await disconnectCurrentMode();
  }
});

els.modeSelect.addEventListener("change", async () => {
  if (state.connected) {
    await disconnectCurrentMode();
  }
  state.mode = els.modeSelect.value;
  clearConversationUi();
});

els.pttBtn.addEventListener("click", () => {
  void toggleTurn();
});

if (els.errorDismissBtn) {
  els.errorDismissBtn.addEventListener("click", () => {
    clearVisibleError();
  });
}

document.querySelectorAll(".benchmark").forEach((button) => {
  button.addEventListener("click", () => {
    if (!state.connected) return;
    sendBenchmarkPrompt(button.dataset.prompt);
  });
});

renderTranscripts();
renderMetrics();
renderMetricHistory();
updateComparisonTable();

