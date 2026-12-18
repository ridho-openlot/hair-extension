(() => {
  const FILTER_KEY = 'harryHairEnabled';
  const STYLE_KEY = 'camFilterHairStyle';

  let activeHair = 'none';
  let processorReady = false;
  let processorError = null;
  let spikyAvailable = true;
  // Hair styles the processor knows; anything else stored (e.g. the removed
  // anime style) counts as no filter.
  const HAIR_STYLES = ['harry', 'newdye', 'new3d'];
  const STYLE_NAMES = { harry: 'Harry Hair', newdye: 'New (dyed)', new3d: 'New 3D' };
  let framePending = false;
  let framePendingSince = 0;
  let frameSeq = 0;
  let lastDrawnSeq = 0;
  let processorIframe = null;
  let processorOrigin = '';
  let controlHost = null;
  let buttonEl = null;
  let badgeEl = null;
  let panelHost = null;
  let panelRoot = null;
  let panelEl = null;
  let filterRows = [];
  let statusTextEl = null;
  let statusDotEl = null;
  let panelOpen = false;

  const attachedVideos = new WeakSet();

  function isEnabled() {
    return HAIR_STYLES.includes(activeHair);
  }

  // ---------- Processor iframe ----------

  function setupProcessor() {
    if (processorIframe) return;
    const parent = document.documentElement;
    if (!parent) return;
    processorOrigin = chrome.runtime.getURL('').replace(/\/$/, '');
    processorIframe = document.createElement('iframe');
    processorIframe.id = 'camfilter-processor-frame';
    processorIframe.setAttribute('aria-hidden', 'true');
    processorIframe.tabIndex = -1;
    processorIframe.src = chrome.runtime.getURL('processor.html');
    processorIframe.style.cssText =
      'position:fixed;left:-9999px;top:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none;';
    parent.appendChild(processorIframe);
  }

  window.addEventListener('message', (event) => {
    if (!processorIframe || event.source !== processorIframe.contentWindow) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'camfilter:ready') {
      processorReady = true;
      spikyAvailable = data.hasSpiky !== false;
      processorError = null;
      updateUiState();
      return;
    }

    if (data.type === 'camfilter:error') {
      if (data.seq == null) {
        processorError = data.error || 'Hair detection failed to load';
        processorReady = false;
        updateUiState();
      } else {
        framePending = false;
      }
      return;
    }

    if (data.type === 'camfilter:result') {
      framePending = false;
      const bitmap = data.bitmap;
      if (!bitmap) return;
      try {
        const pipeline = getActivePipeline();
        if (pipeline && isEnabled() && processorReady && data.seq >= lastDrawnSeq) {
          lastDrawnSeq = data.seq;
          const ctx = pipeline.canvas.getContext('2d');
          if (ctx) ctx.drawImage(bitmap, 0, 0, pipeline.canvas.width, pipeline.canvas.height);
        }
      } finally {
        try {
          bitmap.close();
        } catch (_) {
          // ignore
        }
      }
    }
  });

  // ---------- Video pipeline ----------

  function getActivePipeline() {
    const canvases = document.querySelectorAll('canvas[data-camfilter-canvas]');
    for (let i = canvases.length - 1; i >= 0; i--) {
      const canvas = canvases[i];
      const id = canvas.getAttribute('data-camfilter-canvas');
      const src = document.querySelector(`video[data-camfilter-src="${id}"]`);
      if (src && src.readyState >= 2 && src.videoWidth > 0) return { id, src, canvas };
    }
    return null;
  }

  function pump() {
    if (!processorIframe) setupProcessor();
    const pipeline = getActivePipeline();
    if (!pipeline) return;
    const { src, canvas } = pipeline;

    if (!attachedVideos.has(src) && typeof src.requestVideoFrameCallback === 'function') {
      attachedVideos.add(src);
      const onVideoFrame = () => {
        if (!src.isConnected) return;
        pump();
        src.requestVideoFrameCallback(onVideoFrame);
      };
      src.requestVideoFrameCallback(onVideoFrame);
    }

    const width = src.videoWidth;
    const height = src.videoHeight;
    if (!width || !height) return;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (!isEnabled() || !processorReady || !processorIframe || !processorIframe.contentWindow) {
      ctx.drawImage(src, 0, 0, width, height);
      return;
    }

    if (framePending) {
      if (performance.now() - framePendingSince > 1500) framePending = false;
      else return;
    }

    framePending = true;
    framePendingSince = performance.now();
    const seq = ++frameSeq;
    createImageBitmap(src).then(
      (bitmap) => {
        if (!isEnabled() || !processorReady || !processorIframe || !processorIframe.contentWindow) {
          framePending = false;
          bitmap.close();
          return;
        }
        try {
          processorIframe.contentWindow.postMessage(
            { type: 'camfilter:frame', seq, bitmap, hair: activeHair },
            processorOrigin,
            [bitmap]
          );
        } catch (_) {
          framePending = false;
          try {
            bitmap.close();
          } catch (_) {
            // ignore
          }
        }
      },
      () => {
        framePending = false;
      }
    );
  }

  function startPipeline() {
    setupProcessor();
    setInterval(pump, 100);
  }

  // ---------- UI ----------
  // The button, panel and processor frame are attached directly to <html>,
  // outside Meet's own containers: Meet re-renders those and drops anything it
  // didn't create. The button floats bottom-left and has its own shadow DOM so
  // Meet's CSS can't hide or restyle it.

  const BUTTON_SVG = `
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 3a6.5 6.5 0 0 0-6.5 6.5c0 1.5.5 2.7 1.2 3.8.5.8.9 1.7 1.1 2.7l1.7-1.5V12h5v2.5l1.7 1.5c.2-1 .6-1.9 1.1-2.7.7-1.1 1.2-2.3 1.2-3.8A6.5 6.5 0 0 0 12 3zm-2.2 7.2a1.1 1.1 0 1 1 0-2.2 1.1 1.1 0 0 1 0 2.2zm4.4 0a1.1 1.1 0 1 1 0-2.2 1.1 1.1 0 0 1 0 2.2z"/>
      <path d="M8.9 16.2c.8 1.5 1.9 2.4 3.1 2.4s2.3-.9 3.1-2.4L12 14.6l-3.1 1.6z" opacity="0.9"/>
      <path d="M19.4 3.2l.9 2 2 .9-2 .9-.9 2-.9-2-2-.9 2-.9.9-2z"/>
    </svg>`;

  const CONTROL_STYLES = `
    .camfilter-btn {
      position: relative; display: flex; align-items: center; justify-content: center;
      width: 48px; height: 48px; margin: 0; padding: 0; border: none; border-radius: 50%;
      background: #3c4043; color: #e8eaed; cursor: pointer; outline: none;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
      transition: background 0.15s ease, box-shadow 0.15s ease;
    }
    .camfilter-btn:hover { background: #4a4d51; }
    .camfilter-btn:focus-visible { box-shadow: 0 0 0 2px #8ab4f8; }
    .camfilter-btn.camfilter-active { background: #7a5c00; box-shadow: inset 0 0 0 2px #e8c547, 0 2px 8px rgba(0, 0, 0, 0.45); }
    .camfilter-btn svg { width: 24px; height: 24px; display: block; }
    .camfilter-badge {
      position: absolute; top: 7px; right: 7px; width: 10px; height: 10px;
      border-radius: 50%; background: #e8c547; display: none;
    }
  `;

  function createControl() {
    if (controlHost) return;
    controlHost = document.createElement('div');
    controlHost.id = 'camfilter-control';
    // Above Meet's bottom control bar, on the left.
    controlHost.style.cssText =
      'all:initial;display:block;position:fixed;left:16px;bottom:96px;z-index:2147483647;';
    const root = controlHost.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CONTROL_STYLES;
    root.appendChild(style);

    buttonEl = document.createElement('button');
    buttonEl.type = 'button';
    buttonEl.className = 'camfilter-btn';
    buttonEl.setAttribute('aria-label', 'Camera filters');
    buttonEl.setAttribute('title', 'Camera filters');
    buttonEl.setAttribute('aria-haspopup', 'dialog');
    buttonEl.setAttribute('aria-expanded', 'false');
    buttonEl.innerHTML = BUTTON_SVG;

    badgeEl = document.createElement('span');
    badgeEl.className = 'camfilter-badge';
    buttonEl.appendChild(badgeEl);

    buttonEl.addEventListener('click', (event) => {
      event.stopPropagation();
      togglePanel();
    });
    root.appendChild(buttonEl);
  }

  // Puts our elements back under <html> if anything removed them.
  function ensureControl() {
    const rootEl = document.documentElement;
    if (!rootEl) return;
    createControl();
    if (controlHost.parentNode !== rootEl) {
      rootEl.appendChild(controlHost);
      updateUiState();
    }
    if (panelHost && panelHost.parentNode !== rootEl) rootEl.appendChild(panelHost);
    if (processorIframe && !processorIframe.isConnected) {
      // Re-attaching reloads the processor; it reports ready again when done.
      processorReady = false;
      framePending = false;
      rootEl.appendChild(processorIframe);
      updateUiState();
    }
  }

  let ensureTimer = null;
  function scheduleEnsureControl() {
    if (ensureTimer) return;
    ensureTimer = setTimeout(() => {
      ensureTimer = null;
      ensureControl();
    }, 100);
  }

  function createPanel() {
    if (panelHost) return;
    panelHost = document.createElement('div');
    panelHost.id = 'camfilter-panel-host';
    panelHost.style.cssText =
      'position:fixed;z-index:2147483647;left:0;top:0;display:none;';
    panelRoot = panelHost.attachShadow({ mode: 'open' });
    panelRoot.innerHTML = `
      <style>
        :host { all: initial; }
        .panel {
          box-sizing: border-box; width: 310px; padding: 16px;
          background: #202124; color: #e8eaed; border: 1px solid #3c4043;
          border-radius: 12px; box-shadow: 0 8px 24px rgba(0,0,0,0.45);
          font-family: 'Google Sans', Roboto, Arial, sans-serif;
          font-size: 14px; line-height: 1.35;
        }
        .title { font-size: 15px; font-weight: 500; margin-bottom: 12px; }
        .filter-row {
          box-sizing: border-box; width: 100%; margin: 0 0 8px;
          display: flex; align-items: center; justify-content: space-between; gap: 12px;
          padding: 10px 12px; border: 0; border-radius: 8px; background: #2d2f31;
          color: inherit; font: inherit; text-align: left; cursor: pointer;
          transition: background 0.15s ease;
        }
        .filter-row:hover { background: #3c4043; }
        .filter-row:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 1px; }
        .filter-name { font-weight: 500; }
        .filter-desc { font-size: 12px; color: #9aa0a6; margin-top: 2px; }
        .switch {
          position: relative; flex: 0 0 auto; width: 40px; height: 22px;
          border-radius: 11px; background: #5f6368; transition: background 0.15s ease;
        }
        .switch::after {
          content: ''; position: absolute; top: 3px; left: 3px;
          width: 16px; height: 16px; border-radius: 50%; background: #e8eaed;
          transition: transform 0.15s ease, background 0.15s ease;
        }
        .filter-row[aria-checked="true"] .switch { background: #b08a00; }
        .filter-row[aria-checked="true"] .switch::after {
          transform: translateX(18px); background: #ffe08a;
        }
        .status {
          display: flex; align-items: center; gap: 6px; margin-top: 4px;
          font-size: 12px; color: #9aa0a6;
        }
        .status-dot { width: 8px; height: 8px; border-radius: 50%; background: #fdd663; }
      </style>
      <div class="panel" role="dialog" aria-label="Camera filters">
        <div class="title">Camera filters</div>
        <button type="button" class="filter-row" data-hair="harry" role="switch" aria-checked="false">
          <span>
            <div class="filter-name">Harry Hair</div>
            <div class="filter-desc">Adds 3D golden curly hair to your head</div>
          </span>
          <span class="switch"></span>
        </button>
        <button type="button" class="filter-row" data-hair="newdye" role="switch" aria-checked="false">
          <span>
            <div class="filter-name">New (dyed)</div>
            <div class="filter-desc">Bleaches your real hair yellow with dark roots</div>
          </span>
          <span class="switch"></span>
        </button>
        <button type="button" class="filter-row" data-hair="new3d" role="switch" aria-checked="false">
          <span>
            <div class="filter-name">New 3D</div>
            <div class="filter-desc">Short spiky 3D bleached hair with dark roots</div>
          </span>
          <span class="switch"></span>
        </button>
        <div class="status">
          <span class="status-dot"></span>
          <span class="status-text">Loading hair detection…</span>
        </div>
      </div>
    `;
    document.documentElement.appendChild(panelHost);

    panelEl = panelRoot.querySelector('.panel');
    statusTextEl = panelRoot.querySelector('.status-text');
    statusDotEl = panelRoot.querySelector('.status-dot');
    filterRows = Array.from(panelRoot.querySelectorAll('.filter-row'));
    for (const row of filterRows) {
      row.addEventListener('click', () => {
        const hair = row.getAttribute('data-hair');
        setActiveHair(activeHair === hair ? 'none' : hair);
      });
    }
  }

  function positionPanel() {
    if (!panelEl || !buttonEl || !panelHost) return;
    const rect = buttonEl.getBoundingClientRect();
    const panelWidth = panelEl.offsetWidth || 300;
    const panelHeight = panelEl.offsetHeight || 150;
    let left = rect.left + rect.width / 2 - panelWidth / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - panelWidth - 8));
    let top = rect.top - panelHeight - 12;
    if (top < 8) top = rect.bottom + 12;
    panelHost.style.left = `${left}px`;
    panelHost.style.top = `${top}px`;
  }

  function openPanel() {
    createPanel();
    panelOpen = true;
    panelHost.style.display = 'block';
    positionPanel();
    if (buttonEl) buttonEl.setAttribute('aria-expanded', 'true');
    updateUiState();
  }

  function closePanel() {
    panelOpen = false;
    if (panelHost) panelHost.style.display = 'none';
    if (buttonEl) buttonEl.setAttribute('aria-expanded', 'false');
  }

  function togglePanel() {
    if (panelOpen) closePanel();
    else openPanel();
  }

  document.addEventListener(
    'pointerdown',
    (event) => {
      if (!panelOpen) return;
      const path = event.composedPath ? event.composedPath() : [];
      if (panelHost && path.includes(panelHost)) return;
      if (controlHost && path.includes(controlHost)) return;
      closePanel();
    },
    true
  );

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && panelOpen) closePanel();
  });

  window.addEventListener('resize', () => {
    if (panelOpen) positionPanel();
  });

  function setActiveHair(style) {
    activeHair = style;
    framePending = false;
    lastDrawnSeq = frameSeq;
    chrome.storage.local.set({
      [STYLE_KEY]: style,
      [FILTER_KEY]: style === 'harry',
    });
    updateUiState();
  }

  function updateUiState() {
    const enabled = isEnabled();
    if (buttonEl) {
      buttonEl.classList.toggle('camfilter-active', enabled);
      buttonEl.setAttribute('aria-pressed', String(enabled));
    }
    if (badgeEl) badgeEl.style.display = enabled ? 'block' : 'none';
    for (const row of filterRows) {
      row.setAttribute('aria-checked', String(row.getAttribute('data-hair') === activeHair));
    }
    updateStatus();
  }

  function updateStatus() {
    if (!statusTextEl || !statusDotEl) return;
    if (processorError) {
      statusTextEl.textContent = 'Hair detection unavailable';
      statusDotEl.style.background = '#f28b82';
      statusDotEl.title = processorError;
    } else if (!processorReady) {
      statusTextEl.textContent = 'Loading hair detection…';
      statusDotEl.style.background = '#fdd663';
    } else if (activeHair === 'new3d' && !spikyAvailable) {
      statusTextEl.textContent = '3D hair unavailable; showing dyed hair only';
      statusDotEl.style.background = '#fdd663';
    } else if (isEnabled()) {
      statusTextEl.textContent = `${STYLE_NAMES[activeHair]} active`;
      statusDotEl.style.background = '#81c995';
    } else {
      statusTextEl.textContent = 'Ready';
      statusDotEl.style.background = '#9aa0a6';
    }
  }

  // ---------- Bootstrap ----------

  chrome.storage.local.get({ [STYLE_KEY]: null, [FILTER_KEY]: false }, (result) => {
    let style = result[STYLE_KEY];
    if (!HAIR_STYLES.includes(style) && style !== 'none') {
      style = result[FILTER_KEY] ? 'harry' : 'none';
    }
    activeHair = style;
    updateUiState();
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[STYLE_KEY]) return;
    const style = changes[STYLE_KEY].newValue;
    activeHair = HAIR_STYLES.includes(style) ? style : 'none';
    updateUiState();
  });

  startPipeline();

  const startUi = () => {
    ensureControl();
    // Only <html>'s direct children matter now, which keeps this observer cheap.
    const observer = new MutationObserver(scheduleEnsureControl);
    observer.observe(document.documentElement, { childList: true });
    setInterval(ensureControl, 1000);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startUi, { once: true });
  } else {
    startUi();
  }
})();
