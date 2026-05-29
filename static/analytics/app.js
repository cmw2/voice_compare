const METRIC_DEFINITIONS = [
  { key: "eos_to_first_audio_ms", label: "EOS→First Audio" },
  { key: "tool_duration_ms", label: "Tool Duration" },
  { key: "pre_tool_transport_ms", label: "Pre-tool Transport" },
  { key: "total_turn_time_ms", label: "Total Turn Time" },
];

const MODE_LABELS = {
  "voice-live-server": "Mode 1",
  "voice-live-webrtc": "Mode 2",
  "voice-live-agent": "Mode 2",
  "openai-realtime-server": "Mode 3",
  "openai-realtime-client": "Mode 4",
};

let allRecords = [];
let filteredRecords = [];
let sortColumn = "timestamp";
let sortDirection = "desc";

const els = {
  modeFilter: document.getElementById("modeFilter"),
  modelFilter: document.getElementById("modelFilter"),
  voiceFilter: document.getElementById("voiceFilter"),
  toolOnlyFilter: document.getElementById("toolOnlyFilter"),
  startDate: document.getElementById("startDate"),
  endDate: document.getElementById("endDate"),
  applyBtn: document.getElementById("applyBtn"),
  resetBtn: document.getElementById("resetBtn"),
  exportBtn: document.getElementById("exportBtn"),
  clearBtn: document.getElementById("clearBtn"),
  statsGrid: document.getElementById("statsGrid"),
  statsSummary: document.getElementById("statsSummary"),
  resultsSummary: document.getElementById("resultsSummary"),
  tableBody: document.getElementById("tableBody"),
  emptyState: document.getElementById("emptyState"),
  sortButtons: Array.from(document.querySelectorAll("[data-sort]")),
  bestOfGrid: document.getElementById("bestOfGrid"),
  bestOfSummary: document.getElementById("bestOfSummary"),
  groupBySelect: document.getElementById("groupBySelect"),
  groupByHead: document.getElementById("groupByHead"),
  groupByBody: document.getElementById("groupByBody"),
  groupBySummary: document.getElementById("groupBySummary"),
};

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));
}

function formatMs(value) {
  return Number.isFinite(value) ? `${Math.round(value)}ms` : "—";
}

function formatTimestamp(value) {
  if (!value) {
    return "—";
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString();
}

function formatSession(value) {
  return value ? String(value).slice(0, 8) : "—";
}

function formatMode(value) {
  return MODE_LABELS[value] || value || "—";
}

function normalizeDate(value) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function getComparableValue(record, column) {
  if (column === "timestamp") {
    return normalizeDate(record.timestamp)?.getTime() ?? Number.NEGATIVE_INFINITY;
  }
  if (column === "had_tool_call") {
    return record.had_tool_call ? 1 : 0;
  }
  const value = record[column];
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  return String(value ?? "").toLowerCase();
}

function sortRecords(records) {
  const direction = sortDirection === "asc" ? 1 : -1;
  return [...records].sort((a, b) => {
    const left = getComparableValue(a, sortColumn);
    const right = getComparableValue(b, sortColumn);

    if (left == null && right == null) return 0;
    if (left == null) return 1;
    if (right == null) return -1;
    if (typeof left === "number" && typeof right === "number") {
      return (left - right) * direction;
    }
    return String(left).localeCompare(String(right)) * direction;
  });
}

function updateSortIndicators() {
  els.sortButtons.forEach((button) => {
    const active = button.dataset.sort === sortColumn;
    const indicator = button.querySelector(".sort-indicator");
    button.setAttribute("aria-pressed", active ? "true" : "false");
    const th = button.closest("th");
    if (th) {
      th.setAttribute("aria-sort", active ? (sortDirection === "asc" ? "ascending" : "descending") : "none");
    }
    if (indicator) {
      indicator.textContent = active ? (sortDirection === "asc" ? "▲" : "▼") : "";
    }
  });
}

function computeStats(values) {
  const sorted = values.filter(v => v != null).sort((a, b) => a - b);
  if (!sorted.length) return { mean: null, median: null, p95: null, min: null, max: null, count: 0 };
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  const median = sorted[Math.floor(sorted.length / 2)];
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  return { mean: Math.round(mean), median, p95, min: sorted[0], max: sorted[sorted.length - 1], count: sorted.length };
}

function renderStats(records) {
  els.statsSummary.textContent = records.length
    ? `${records.length} record${records.length === 1 ? "" : "s"} in view`
    : "No records in the current view.";

  els.statsGrid.innerHTML = METRIC_DEFINITIONS.map(({ key, label }) => {
    const stats = computeStats(records.map((record) => record[key]));
    return `
      <article class="metric-card">
        <span>${escapeHtml(label)}</span>
        <h3>${stats.count ? `${stats.count} sample${stats.count === 1 ? "" : "s"}` : "No samples"}</h3>
        <p>${stats.count ? "Updated from filtered telemetry records" : "Metric unavailable for this selection"}</p>
        <dl class="metric-details">
          <div><dt>Mean</dt><dd>${formatMs(stats.mean)}</dd></div>
          <div><dt>Median</dt><dd>${formatMs(stats.median)}</dd></div>
          <div><dt>P95</dt><dd>${formatMs(stats.p95)}</dd></div>
          <div><dt>Min</dt><dd>${formatMs(stats.min)}</dd></div>
          <div><dt>Max</dt><dd>${formatMs(stats.max)}</dd></div>
        </dl>
      </article>
    `;
  }).join("");
}

function renderTable(records) {
  els.resultsSummary.textContent = records.length
    ? `Showing ${records.length} record${records.length === 1 ? "" : "s"}`
    : "No telemetry records available.";

  els.emptyState.hidden = records.length > 0;
  els.tableBody.innerHTML = records.map((record) => `
    <tr>
      <td class="numeric-cell">${escapeHtml(formatTimestamp(record.timestamp))}</td>
      <td class="session-cell" title="${escapeHtml(record.session_id || "")}">${escapeHtml(formatSession(record.session_id))}</td>
      <td title="${escapeHtml(record.mode || "")}">${escapeHtml(formatMode(record.mode))}</td>
      <td>${escapeHtml(record.model || "—")}</td>
      <td>${escapeHtml(record.voice || "—")}</td>
      <td class="turn-cell" title="${escapeHtml(record.turn_id || "")}">${escapeHtml(formatSession(record.turn_id))}</td>
      <td class="numeric-cell">${formatMs(record.eos_to_first_audio_ms)}</td>
      <td class="numeric-cell">${formatMs(record.tool_duration_ms)}</td>
      <td class="numeric-cell">${formatMs(record.pre_tool_transport_ms)}</td>
      <td class="numeric-cell">${formatMs(record.total_turn_time_ms)}</td>
      <td class="tool-cell">${record.had_tool_call ? "✓" : ""}</td>
      <td class="transcript-cell" title="${escapeHtml(record.user_transcript || "")}">${escapeHtml(record.user_transcript || "—")}</td>
      <td class="transcript-cell" title="${escapeHtml(record.assistant_transcript || "")}">${escapeHtml(record.assistant_transcript || "—")}</td>
    </tr>
  `).join("");
}

function populateSelect(select, values, defaultLabel, selectedValue = "") {
  select.innerHTML = "";
  const defaultOption = document.createElement("option");
  defaultOption.value = "";
  defaultOption.textContent = defaultLabel;
  select.append(defaultOption);

  values.forEach((value) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = select === els.modeFilter ? formatMode(value) : value;
    if (value === selectedValue) {
      option.selected = true;
    }
    select.append(option);
  });
}

function populateFilterOptions(records) {
  const current = {
    mode: els.modeFilter.value,
    model: els.modelFilter.value,
    voice: els.voiceFilter.value,
  };

  const uniqueSorted = (key) => [...new Set(records.map((record) => record[key]).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  populateSelect(els.modeFilter, uniqueSorted("mode"), "All modes", current.mode);
  populateSelect(els.modelFilter, uniqueSorted("model"), "All models", current.model);
  populateSelect(els.voiceFilter, uniqueSorted("voice"), "All voices", current.voice);
}

function getDateRange() {
  const start = els.startDate.value ? new Date(`${els.startDate.value}T00:00:00`) : null;
  const end = els.endDate.value ? new Date(`${els.endDate.value}T23:59:59.999`) : null;
  return {
    start: start && !Number.isNaN(start.getTime()) ? start : null,
    end: end && !Number.isNaN(end.getTime()) ? end : null,
  };
}

function groupRecords(records, dimension) {
  const groups = {};
  for (const r of records) {
    let key;
    if (dimension === "model+voice") key = `${r.model || "?"} + ${r.voice || "?"}`;
    else if (dimension === "model+mode") key = `${r.model || "?"} + ${formatMode(r.mode)}`;
    else if (dimension === "mode") key = formatMode(r.mode);
    else key = r[dimension] || "?";
    if (!groups[key]) groups[key] = [];
    groups[key].push(r);
  }
  return groups;
}

function renderBestOf(records) {
  if (!els.bestOfGrid) return;
  if (records.length < 2) {
    els.bestOfGrid.innerHTML = '<div class="empty-state">Need data from at least 2 configurations to compare.</div>';
    els.bestOfSummary.textContent = `${records.length} record${records.length === 1 ? "" : "s"} — not enough to compare`;
    return;
  }

  const groups = groupRecords(records, els.groupBySelect?.value || "model+mode");
  const entries = Object.entries(groups).filter(([, recs]) => recs.length >= 2);

  if (entries.length < 2) {
    els.bestOfGrid.innerHTML = '<div class="empty-state">Need at least 2 groups with ≥2 samples each to rank.</div>';
    els.bestOfSummary.textContent = "Not enough distinct groups to compare.";
    return;
  }

  const categories = [
    { key: "eos_to_first_audio_ms", label: "Fastest First Audio", emoji: "⚡" },
    { key: "total_turn_time_ms", label: "Fastest Total Turn", emoji: "🚀" },
    { key: "tool_duration_ms", label: "Fastest Tool Call", emoji: "🔧", toolOnly: true },
  ];

  els.bestOfSummary.textContent = `Ranking ${entries.length} groups by median latency (min 2 samples)`;

  els.bestOfGrid.innerHTML = categories.map(({ key, label, emoji, toolOnly }) => {
    const ranked = entries
      .map(([name, recs]) => {
        const values = recs.map((r) => r[key]).filter((v) => v != null);
        if (!values.length) return null;
        if (toolOnly && !recs.some((r) => r.had_tool_call)) return null;
        values.sort((a, b) => a - b);
        const median = values[Math.floor(values.length / 2)];
        return { name, median, count: values.length };
      })
      .filter(Boolean)
      .sort((a, b) => a.median - b.median);

    if (!ranked.length) {
      return `<article class="metric-card best-of-card">
        <div class="trophy">${emoji}</div>
        <span>${escapeHtml(label)}</span>
        <p class="winner-detail">No data</p>
      </article>`;
    }

    const winner = ranked[0];
    const runnerUp = ranked[1];
    return `<article class="metric-card best-of-card">
      <div class="trophy">${emoji}</div>
      <span>${escapeHtml(label)}</span>
      <div class="winner-label">${escapeHtml(winner.name)}</div>
      <div class="winner-value">${formatMs(winner.median)}</div>
      <p class="winner-detail">median · n=${winner.count}${runnerUp ? ` · runner-up: ${escapeHtml(runnerUp.name)} (${formatMs(runnerUp.median)})` : ""}</p>
    </article>`;
  }).join("");
}

function renderGroupComparison(records) {
  if (!els.groupByHead || !els.groupByBody) return;
  const dimension = els.groupBySelect?.value || "model";
  const groups = groupRecords(records, dimension);
  const entries = Object.entries(groups).sort((a, b) => a[0].localeCompare(b[0]));

  const metricCols = [
    { key: "eos_to_first_audio_ms", label: "EOS→Audio" },
    { key: "total_turn_time_ms", label: "Total Turn" },
    { key: "tool_duration_ms", label: "Tool Duration" },
  ];

  const dimLabel = {
    model: "Model",
    voice: "Voice",
    mode: "Mode",
    "model+voice": "Model + Voice",
    "model+mode": "Model + Mode",
  }[dimension] || dimension;

  els.groupByHead.innerHTML =
    `<th>${escapeHtml(dimLabel)}</th><th>N</th>` +
    metricCols.map(({ label }) =>
      `<th>Med ${escapeHtml(label)}</th><th>Mean</th><th>P95</th><th>Min</th>`
    ).join("");

  // Find winners (lowest median) for each metric
  const winners = {};
  for (const { key } of metricCols) {
    let bestMedian = Infinity;
    let bestGroup = null;
    for (const [name, recs] of entries) {
      const values = recs.map((r) => r[key]).filter((v) => v != null).sort((a, b) => a - b);
      if (values.length >= 2) {
        const median = values[Math.floor(values.length / 2)];
        if (median < bestMedian) {
          bestMedian = median;
          bestGroup = name;
        }
      }
    }
    winners[key] = bestGroup;
  }

  els.groupByBody.innerHTML = entries.map(([name, recs]) => {
    const isAnyWinner = metricCols.some(({ key }) => winners[key] === name);
    const rowClass = isAnyWinner ? ' class="group-winner"' : "";
    let cells = `<td>${escapeHtml(name)}</td><td>${recs.length}</td>`;
    for (const { key } of metricCols) {
      const stats = computeStats(recs.map((r) => r[key]));
      const isWinner = winners[key] === name;
      const mark = isWinner ? " 🏆" : "";
      cells += `<td>${formatMs(stats.median)}${mark}</td><td>${formatMs(stats.mean)}</td><td>${formatMs(stats.p95)}</td><td>${formatMs(stats.min)}</td>`;
    }
    return `<tr${rowClass}>${cells}</tr>`;
  }).join("");

  els.groupBySummary.textContent = `${entries.length} group${entries.length === 1 ? "" : "s"} by ${dimLabel.toLowerCase()}`;
}

function applyFilters() {
  const { start, end } = getDateRange();
  const mode = els.modeFilter.value;
  const model = els.modelFilter.value;
  const voice = els.voiceFilter.value;
  const toolOnly = els.toolOnlyFilter.checked;

  filteredRecords = allRecords.filter((record) => {
    const timestamp = normalizeDate(record.timestamp);
    if (mode && record.mode !== mode) return false;
    if (model && record.model !== model) return false;
    if (voice && record.voice !== voice) return false;
    if (toolOnly && !record.had_tool_call) return false;
    if (start && (!timestamp || timestamp < start)) return false;
    if (end && (!timestamp || timestamp > end)) return false;
    return true;
  });

  const sorted = sortRecords(filteredRecords);
  renderBestOf(sorted);
  renderGroupComparison(sorted);
  renderStats(sorted);
  renderTable(sorted);
  updateSortIndicators();
}

function sortBy(column) {
  if (sortColumn === column) {
    sortDirection = sortDirection === "asc" ? "desc" : "asc";
  } else {
    sortColumn = column;
    sortDirection = column === "timestamp" ? "desc" : "asc";
  }
  applyFilters();
}

async function fetchData() {
  els.resultsSummary.textContent = "Loading telemetry…";
  els.statsSummary.textContent = "Loading telemetry…";
  const response = await fetch("/api/telemetry", { headers: { Accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`Failed to load telemetry (${response.status})`);
  }
  allRecords = await response.json();
  populateFilterOptions(allRecords);
  applyFilters();
}

function exportCsv() {
  window.location.href = "/api/telemetry/export";
}

async function clearData() {
  if (!window.confirm("Clear all stored telemetry records? This cannot be undone.")) {
    return;
  }

  const response = await fetch("/api/telemetry", { method: "DELETE" });
  if (!response.ok) {
    throw new Error(`Failed to clear telemetry (${response.status})`);
  }
  await fetchData();
}

function resetFilters() {
  els.modeFilter.value = "";
  els.modelFilter.value = "";
  els.voiceFilter.value = "";
  els.toolOnlyFilter.checked = false;
  els.startDate.value = "";
  els.endDate.value = "";
  applyFilters();
}

function showError(message) {
  els.statsSummary.textContent = message;
  els.resultsSummary.textContent = message;
  els.statsGrid.innerHTML = "";
  els.tableBody.innerHTML = "";
  els.emptyState.hidden = false;
  els.emptyState.textContent = message;
}

els.applyBtn.addEventListener("click", applyFilters);
els.resetBtn.addEventListener("click", resetFilters);
els.exportBtn.addEventListener("click", exportCsv);
[els.modeFilter, els.modelFilter, els.voiceFilter, els.toolOnlyFilter, els.startDate, els.endDate]
  .forEach((input) => input.addEventListener("change", applyFilters));
els.groupBySelect?.addEventListener("change", applyFilters);
els.clearBtn.addEventListener("click", () => {
  clearData().catch((error) => {
    console.error(error);
    showError(error.message || "Unable to clear telemetry.");
  });
});
els.sortButtons.forEach((button) => button.addEventListener("click", () => sortBy(button.dataset.sort)));

fetchData().catch((error) => {
  console.error(error);
  showError(error.message || "Unable to load telemetry.");
});
