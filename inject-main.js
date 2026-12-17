(() => {
  if (window.__camFilterMainInstalled) return;
  window.__camFilterMainInstalled = true;

  const mediaDevices = navigator.mediaDevices;
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') return;

  const originalGetUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);
  let pipelineCounter = 0;

  function cleanupPipeline(state) {
    if (state.cleanedUp) return;
    state.cleanedUp = true;
    clearInterval(state.keepAttached);
    try {
      if (state.video.parentNode) state.video.parentNode.removeChild(state.video);
      if (state.canvas.parentNode) state.canvas.parentNode.removeChild(state.canvas);
      state.video.srcObject = null;
    } catch (_) {
      // ignore cleanup errors
    }
  }

  function buildProcessedStream(sourceStream, sourceVideoTrack) {
    const id = String(++pipelineCounter);
    // Attached to <html>, outside Meet's containers, which Meet re-renders.
    const container = document.documentElement;

    const video = document.createElement('video');
    video.setAttribute('data-camfilter-src', id);
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.style.cssText =
      'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
    video.srcObject = new MediaStream([sourceVideoTrack]);

    const canvas = document.createElement('canvas');
    canvas.setAttribute('data-camfilter-canvas', id);
    const settings = sourceVideoTrack.getSettings ? sourceVideoTrack.getSettings() : {};
    canvas.width = settings.width || 1280;
    canvas.height = settings.height || 720;
    canvas.style.cssText =
      'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';

    container.appendChild(video);
    container.appendChild(canvas);
    video.play().catch(() => {});

    const outputStream = canvas.captureStream(30);
    const outputVideoTrack = outputStream.getVideoTracks()[0];
    outputVideoTrack.contentHint = sourceVideoTrack.contentHint || '';

    for (const audioTrack of sourceStream.getAudioTracks()) {
      outputStream.addTrack(audioTrack);
    }

    const state = { video, canvas, cleanedUp: false, keepAttached: 0 };

    // A video removed from the page pauses, which would freeze the filtered
    // camera; put the helper elements back if anything removes them.
    state.keepAttached = setInterval(() => {
      if (state.cleanedUp) return;
      if (!canvas.isConnected) container.appendChild(canvas);
      if (!video.isConnected) {
        container.appendChild(video);
        video.play().catch(() => {});
      }
    }, 500);

    // Meet inspects and controls the camera track, so proxy those calls to the real camera track.
    try {
      const originalGetSettings = outputVideoTrack.getSettings.bind(outputVideoTrack);
      outputVideoTrack.getSettings = () => ({
        ...(sourceVideoTrack.getSettings ? sourceVideoTrack.getSettings() : {}),
        ...originalGetSettings(),
        width: canvas.width,
        height: canvas.height,
      });
      outputVideoTrack.getCapabilities = () =>
        sourceVideoTrack.getCapabilities ? sourceVideoTrack.getCapabilities() : {};
      outputVideoTrack.getConstraints = () =>
        sourceVideoTrack.getConstraints ? sourceVideoTrack.getConstraints() : {};
      outputVideoTrack.applyConstraints = (constraints) =>
        sourceVideoTrack.applyConstraints
          ? sourceVideoTrack.applyConstraints(constraints)
          : Promise.resolve();
      const originalStop = outputVideoTrack.stop.bind(outputVideoTrack);
      outputVideoTrack.stop = () => {
        try {
          sourceVideoTrack.stop();
        } catch (_) {
          // ignore
        }
        cleanupPipeline(state);
        originalStop();
      };
    } catch (_) {
      // Track instances are normally extensible; fall back to native behavior if not.
    }

    sourceVideoTrack.addEventListener('ended', () => {
      try {
        outputVideoTrack.stop();
      } catch (_) {
        // ignore
      }
      cleanupPipeline(state);
    });

    return outputStream;
  }

  mediaDevices.getUserMedia = async (constraints) => {
    const stream = await originalGetUserMedia(constraints);
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) return stream;
    try {
      return buildProcessedStream(stream, videoTrack);
    } catch (error) {
      console.warn('[Cam Filter] Camera pipeline failed; using raw camera stream.', error);
      return stream;
    }
  };
})();
