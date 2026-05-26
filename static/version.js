// Single source of truth: fetches app version from the server.
// Include this script on any page that displays the version.
(async function loadAppVersion() {
  try {
    const resp = await fetch("/api/version");
    if (!resp.ok) return;
    const { version } = await resp.json();
    document.querySelectorAll("[data-app-version]").forEach((el) => {
      el.textContent = version;
    });
  } catch {
    // Silently ignore — version display is non-critical.
  }
})();
