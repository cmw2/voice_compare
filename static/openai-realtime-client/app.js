const DEBUG = true;
const LOG_AUDIO_DELTAS = false;
const MODE_SLUG = "openai-realtime-client";
const MODE_LABEL = "Mode 4";
const INPUT_SAMPLE_RATE = 24000;
const OUTPUT_SAMPLE_RATE = 24000;
const CAPTURE_BUFFER_SIZE = 2048;
const INITIAL_GREETING_PROMPT = "Greet the user briefly in 1-2 short sentences. Introduce yourself as Rosie and ask what you can help with.";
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
  peer: null,
  dataChannel: null,
  localStream: null,
  remoteAudioEl: null,
  sessionId: null,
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
  persistTurnTelemetry(turn, metrics);
}

function persistTurnTelemetry(turn, metrics) {
  if (!state.sessionId) return;
  const payload = {
    session_id: state.sessionId,
    turn_id: turn.id,
    eos_to_first_audio_ms: metrics.eos_to_first_audio_ms ?? null,
    tool_duration_ms: metrics.tool_duration_ms ?? null,
    pre_tool_transport_ms: metrics.pre_tool_transport_ms ?? null,
    total_turn_time_ms: metrics.total_turn_time_ms ?? null,
    had_tool_call: metrics.tool_duration_ms != null,
    user_transcript: (turn.user || "").slice(0, 100),
    assistant_transcript: (turn.assistant || "").slice(0, 100),
  };
  fetch("/api/openai-realtime-client/telemetry", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch((err) => dbg("ERROR", "telemetry save failed", err));
}

function clearConversationUi() {
  state.turns = [];
  state.comparisonTurns = [];
  state.currentTurnId = null;
  state.activeResponseId = null;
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

function handleUnexpectedDisconnect(message) {
  const lines = [message || "Session disconnected unexpectedly"];
  if (state.lastError && !lines.includes(state.lastError)) {
    lines.push(`Server error: ${state.lastError}`);
  }
  showVisibleError(lines.join("\n"), "Voice session disconnected");
}

function sendRealtimeEvent(event) {
  const logType = event.type === "input_audio_buffer.append" ? null : event.type;
  if (logType) {
    dbg("SEND", logType, event);
  }
  if (state.dataChannel?.readyState !== "open") {
    throw new Error("Realtime data channel is not open");
  }
  state.dataChannel.send(JSON.stringify(event));
}

function setLocalTracksEnabled(enabled) {
  state.localStream?.getAudioTracks().forEach((track) => {
    track.enabled = enabled;
  });
}

function stopAssistantAudio() {
  dbg("AUDIO", "stopAssistantAudio — muting remote element");
  state.activeResponseId = null;
  if (state.remoteAudioEl) {
    state.remoteAudioEl.muted = true;
    state.remoteAudioEl.pause?.();
  }
}

function cancelActiveResponse() {
  const activeResponseId = state.activeResponseId;
  stopAssistantAudio();
  if (!activeResponseId || !state.connected || state.dataChannel?.readyState !== "open") {
    return;
  }
  sendRealtimeEvent({ type: "response.cancel" });
  sendRealtimeEvent({ type: "output_audio_buffer.clear" });
}

function toggleMic() {
  if (!state.connected) return;
  const muted = !state.micMuted;
  setMicState(muted);
  setLocalTracksEnabled(!muted);
}

function resolveEventTurnId(event, type) {
  const explicitTurnId = event.turn_id ? String(event.turn_id) : null;
  if (explicitTurnId) {
    return explicitTurnId;
  }

  const responseId = getRealtimeResponseId(event);
  if (responseId && state.responseTurnIds[responseId]) {
    return state.responseTurnIds[responseId];
  }

  const itemId = getRealtimeItemId(event);
  if (itemId && state.itemTurnIds[itemId]) {
    return state.itemTurnIds[itemId];
  }

  const currentTurn = state.currentTurnId ? findTurn(state.currentTurnId) : null;
  if (currentTurn && !currentTurn.metrics) {
    return currentTurn.id;
  }

  const latestOpenTurn = findLatestOpenTurn();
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
    startTurnRecord(newTurnId);
    return newTurnId;
  }

  return state.currentTurnId;
}

async function callSearchTool(query, turnId) {
  const response = await fetch("/api/openai-realtime-client/tools/search-hcdom", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, turn_id: turnId }),
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return response.json();
}

function handleRealtimeFunctionCall(event, turnId) {
  if (event.type !== "response.function_call_arguments.done" || event.name !== "search_hcdom") {
    return;
  }

  let args = {};
  try {
    args = JSON.parse(event.arguments || "{}");
  } catch (error) {
    handleSocketError(`Tool arguments were invalid JSON: ${error.message}`, "Tool call failed");
    return;
  }

  markClientTurnEvent(turnId, "tool_call_started");
  dbg("TOOL", "search_hcdom", args);
  callSearchTool(args.query, turnId)
    .then((toolResponse) => {
      markClientTurnEvent(turnId, "tool_call_completed");
      sendRealtimeEvent({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: event.call_id,
          output: JSON.stringify(toolResponse.tool_result),
        },
      });
      sendRealtimeEvent({ type: "response.create" });
    })
    .catch((error) => {
      console.error(error);
      handleSocketError(`Tool execution failed: ${error.message}`, "Tool call failed");
    });
}

function handleUpstreamEvent(event) {
  const type = event?.type;
  if (!type) {
    dbg("EVENT", "received event with no type", event);
    return;
  }

  const isAudioDelta = type === "response.audio.delta" || type === "response.output_audio.delta";
  if (!isAudioDelta || LOG_AUDIO_DELTAS) {
    dbg("EVENT", type, event);
  }

  const turnId = resolveEventTurnId(event, type);
  if (turnId) {
    state.currentTurnId = turnId;
    ensureTurnRecord(turnId);
    bindRealtimeTurn(event, turnId);
  }

  if (type === "error" || type === "session.error" || type === "rtc.call.error") {
    const message = event.error?.message || event.message || "Voice session failed.";
    const msgLower = message.toLowerCase();
    if (msgLower.includes("no active response") || msgLower.includes("buffer too small")) {
      dbg("EVENT", "suppressed expected error:", message);
      return;
    }
    handleSocketError(message);
    return;
  }

  if (type.endsWith("speech_started")) {
    if (turnId) {
      markClientTurnEvent(turnId, "speech_started");
    }
    if (state.activeResponseId) {
      dbg("EVENT", "speech_started → interrupting active playback", state.activeResponseId);
      cancelActiveResponse();
    }
    return;
  }

  if (type.endsWith("speech_stopped") && turnId) {
    markClientTurnEvent(turnId, "speech_stopped");
    return;
  }

  if (type === "response.created") {
    const responseId = getRealtimeResponseId(event);
    if (turnId) {
      markClientTurnEvent(turnId, "response_started");
      state.firstAudioSeen.delete(turnId);
    }
    if (responseId) {
      state.activeResponseId = responseId;
    }
    setSpeakerState(true);
    if (state.remoteAudioEl) {
      state.remoteAudioEl.muted = false;
      void state.remoteAudioEl.play().catch(() => {});
    }
    return;
  }

  if ((type === "output_audio_buffer.started" || type === "response.audio.delta") && turnId && !state.firstAudioSeen.has(turnId)) {
    state.firstAudioSeen.add(turnId);
    markClientTurnEvent(turnId, "first_audio_received");
    if (state.remoteAudioEl) {
      state.remoteAudioEl.muted = false;
      void state.remoteAudioEl.play().catch(() => {});
    }
    return;
  }

  if (type === "response.audio.done") {
    dbg("AUDIO", "response.audio.done — server finished sending audio (playback continues)");
    return;
  }

  if (type === "response.done") {
    state.activeResponseId = null;
    setSpeakerState(false);
    if (turnId) {
      markClientTurnEvent(turnId, "response_completed");
      applyCompletedMetrics(turnId, computeClientMetrics(turnId) || {});
      state.currentTurnId = null;
    }
    return;
  }

  if (type.includes("input_audio_transcription") && type.endsWith(".failed")) {
    dbg("ERROR", "Transcription failed", event.error || event);
    return;
  }

  if (type.includes("input_audio_transcription")) {
    appendTranscript("user", extractTranscriptText(event), turnId);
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
    appendTranscript("assistant", extractTranscriptText(event), turnId);
    return;
  }

  if (type === "response.function_call_arguments.done") {
    handleRealtimeFunctionCall(event, turnId);
  }
}

async function connectMode2() {
  const response = await fetch("/api/openai-realtime-client/session", { method: "POST" });
  if (!response.ok) {
    throw new Error(await response.text());
  }

  const bootstrap = await response.json();
  const token = bootstrap.client_secret || bootstrap.session?.client_secret?.value || bootstrap.session?.client_secret;
  if (!token) {
    throw new Error("Missing ephemeral client secret");
  }

  state.sessionId = crypto.randomUUID();

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  state.localStream = stream;

  const peer = new RTCPeerConnection();
  state.peer = peer;
  stream.getTracks().forEach((track) => peer.addTrack(track, stream));

  const remoteAudioEl = document.createElement("audio");
  remoteAudioEl.autoplay = true;
  remoteAudioEl.muted = true;
  remoteAudioEl.playsInline = true;
  remoteAudioEl.style.display = "none";
  document.body.appendChild(remoteAudioEl);
  state.remoteAudioEl = remoteAudioEl;

  peer.ontrack = (event) => {
    dbg("AUDIO", "remote track received");
    remoteAudioEl.srcObject = event.streams[0];
    remoteAudioEl.muted = false;
    void remoteAudioEl.play().catch(() => {});
  };
  peer.onconnectionstatechange = () => {
    dbg("CONN", "peer state", peer.connectionState);
    if (["failed", "closed", "disconnected"].includes(peer.connectionState) && !state.expectingDisconnect) {
      handleUnexpectedDisconnect(`Peer connection ${peer.connectionState}.`);
      void disconnectMode2();
    }
  };

  const dataChannel = peer.createDataChannel("oai-events");
  state.dataChannel = dataChannel;
  dataChannel.onmessage = (messageEvent) => {
    try {
      handleUpstreamEvent(JSON.parse(messageEvent.data));
    } catch (error) {
      console.error(error);
      handleSocketError(`Failed to parse realtime event: ${error.message}`, "Protocol error");
    }
  };
  dataChannel.onerror = () => {
    if (!state.expectingDisconnect) {
      handleSocketError("Realtime data channel error.", "Transport error");
    }
  };
  dataChannel.onclose = () => {
    if (!state.expectingDisconnect && state.connected) {
      handleUnexpectedDisconnect("Realtime data channel closed unexpectedly.");
    }
    setConnected(false);
  };
  dataChannel.onopen = () => {
    setLocalTracksEnabled(true);
    setConnected(true);
    if (bootstrap.session_update) {
      sendRealtimeEvent(bootstrap.session_update);
    }
    sendRealtimeEvent({
      type: "response.create",
      response: { instructions: INITIAL_GREETING_PROMPT },
    });
  };

  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);

  const sdpResponse = await fetch(bootstrap.webrtc_url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/sdp",
    },
    body: offer.sdp,
  });
  const answer = await sdpResponse.text();
  if (!sdpResponse.ok) {
    throw new Error(answer || "WebRTC SDP exchange failed");
  }
  await peer.setRemoteDescription({ type: "answer", sdp: answer });
}

async function disconnectMode2() {
  dbg("CONN", "disconnecting Mode 4");
  state.expectingDisconnect = true;
  setLocalTracksEnabled(false);
  stopAssistantAudio();

  if (state.dataChannel) {
    try {
      state.dataChannel.close();
    } catch {
      // Ignore close races.
    }
    state.dataChannel = null;
  }
  if (state.peer) {
    try {
      state.peer.close();
    } catch {
      // Ignore close races.
    }
    state.peer = null;
  }
  if (state.localStream) {
    state.localStream.getTracks().forEach((track) => track.stop());
    state.localStream = null;
  }
  if (state.remoteAudioEl) {
    state.remoteAudioEl.pause();
    state.remoteAudioEl.srcObject = null;
    state.remoteAudioEl.remove();
    state.remoteAudioEl = null;
  }

  state.currentTurnId = null;
  state.activeResponseId = null;
  resetRealtimeTurnMappings();
  setConnected(false);
}

els.connectBtn.addEventListener("click", async () => {
  try {
    if (state.connected) {
      await disconnectMode2();
    } else {
      await connectMode2();
    }
  } catch (error) {
    console.error(error);
    handleSocketError(`Connection failed: ${error.message}`, "Connection failed");
    await disconnectMode2();
  }
});

els.micBtn?.addEventListener("click", () => {
  toggleMic();
});

els.speakerBtn?.addEventListener("click", () => {
  if (!state.connected) return;
  cancelActiveResponse();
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
