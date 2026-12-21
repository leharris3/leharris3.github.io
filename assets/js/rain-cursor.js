(() => {
  const button = document.getElementById("rain-toggle");
  const cloud = document.getElementById("rain-cursor");
  if (!button || !cloud) return;

  const storageKey = "rain-cursor";
  let listeners = null;
  let frame = null;
  let x, y;

  // Position the emoji on the click point. Only the rain trails behind.
  function render() {
    frame = null;
    cloud.style.setProperty("--pointer", `translate3d(${x}px, ${y}px, 0)`);
    if (cloud.hidden) {
      cloud.hidden = false;
      document.documentElement.classList.add("rain-cursor-active");
    }
  }

  function follow(event) {
    if (event.isPrimary === false) return;
    x = event.clientX;
    y = event.clientY;
    if (frame === null) frame = requestAnimationFrame(render);
  }

  function hide() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    cloud.hidden = true;
    document.documentElement.classList.remove("rain-cursor-active");
  }

  function setEnabled(enabled) {
    button.setAttribute("aria-pressed", String(enabled));
    if (!enabled) {
      listeners.abort();
      listeners = null;
      hide();
      return;
    }

    listeners = new AbortController();
    const options = { passive: true, signal: listeners.signal };
    document.addEventListener("pointermove", follow, options);
    document.addEventListener("pointerdown", follow, options);
    document.addEventListener(
      "pointerup",
      (event) => {
        if (event.pointerType === "touch" && event.isPrimary) hide();
      },
      options
    );
    document.documentElement.addEventListener("pointerleave", hide, options);
    document.addEventListener("pointercancel", hide, options);
    document.addEventListener("visibilitychange", hide, options);
    window.addEventListener("blur", hide, options);
  }

  button.addEventListener("click", (event) => {
    const enabled = !listeners;
    setEnabled(enabled);
    if (enabled && event.detail && event.pointerType !== "touch") follow(event);
    try {
      localStorage.setItem(storageKey, enabled ? "on" : "off");
    } catch (error) {
      // The control still works when browser storage is blocked.
    }
  });

  try {
    if (localStorage.getItem(storageKey) === "on") setEnabled(true);
  } catch (error) {
    // Off by default.
  }
})();
