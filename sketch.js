let cam;

let recorder = null;
let recordChunks = [];
let isRecording = false;
let playBack = false;
let recordedURL = null;
let playbackVideo = null;
let recordStopTimer = null;

let gifImage = null;
let gifURL = null;
let isConverting = false;
let gifWorkerURLCache = null;
let cameraWatchdog = null;
let torchStatus = '';        // non-empty = why the flashlight failed, shown on screen


const RECORDER_ID = 'phase1demo-recorder';

// PeerJS's built-in ICE list leans on a TURN relay that no longer answers.
// Extra STUN plus a live free TURN relay is what lets two phones that aren't
// on the same network finish the handshake at all.
const ICE_CONFIG = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
    {
      urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443?transport=tcp'],
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
    {
      urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'],
      username: 'peerjs',
      credential: 'peerjsp',
    },
  ],
  sdpSemantics: 'unified-plan',
};

const MODE_PARAM = new URLSearchParams(window.location.search).get('mode');
const VALID_MODE = MODE_PARAM === 'record' || MODE_PARAM === 'view';
let ROLE = VALID_MODE ? MODE_PARAM
        : (localStorage.getItem('phase1demo-role') || 'pending');
if(VALID_MODE) localStorage.setItem('phase1demo-role', MODE_PARAM);


let peer = null;
let statusDiv = null;
let viewerStatus = 'Waiting for a recording…';
let dialTimer = null;
let viewerConn = null;         // viewer: the live connection to the recorder

const viewers = new Set();     // recorder: every phone currently connected
let viewerPoll = null;         // recorder: heartbeat that watches the channels
let lastGifBlob = null;        // recorder: most recent clip, for phones that join late
let lastSentBlob = null;       // recorder: blob the retry counter belongs to
let sendAttempts = 0;
let lastSendError = '';


function setup() {
  createCanvas(windowWidth, windowHeight);
  lockGestures();

  if(ROLE !== 'pending'){ initRole(); return; }
  resolveRoleByRace();
}

function debugPeerConnection(conn, label) {
  console.log(label, 'PEER:', conn.peer);

  const check = () => {
    const pc = conn.peerConnection;

    if (pc && !conn._iceDebugAdded) {
  conn._iceDebugAdded = true;

  pc.addEventListener('icecandidate', (event) => {
    if (event.candidate) {
      console.log('ICE CANDIDATE:', {
        type: event.candidate.type,
        protocol: event.candidate.protocol,
        address: event.candidate.address
      });
    } else {
      console.log('ICE GATHERING COMPLETE');
    }
  });

  pc.addEventListener('icecandidateerror', (event) => {
    console.error('ICE SERVER ERROR:', {
      url: event.url,
      code: event.errorCode,
      message: event.errorText
    });
  });
}

    if (!pc) {
      console.log(label, 'PeerConnection not created yet');
      return;
    }

    console.log(label, {
      ice: pc.iceConnectionState,
      connection: pc.connectionState,
      gathering: pc.iceGatheringState,
      signaling: pc.signalingState
    });
  };

  const checkPC = () => {
    const pc = conn.peerConnection;
    if (!pc) return;

    pc.addEventListener('iceconnectionstatechange', check);
    pc.addEventListener('connectionstatechange', check);
    pc.addEventListener('icegatheringstatechange', check);
    check();
  };

  checkPC();
  setTimeout(checkPC, 1000);
  setTimeout(check, 3000);
}

function initRole() {
  if(ROLE === 'view'){setupViewer(); return;}
  ensureRecorderLock(); 

  cam = createPhoneCamera('environment', false, 'fitHeight');
  createStatusDiv();

  enablePermissionsTap(['camera', 'torch'], 'Tap to enable camera + flashlight');

  if(navigator.wakeLock) navigator.wakeLock.request('screen').catch(() => {});

  setMl5Loading('Waiting for camera');
  cam.onReady(async () => {
    clearTimeout(cameraWatchdog);
    setMl5Loading('Loading Camera');
    let options = {
      runtime: 'mediapipe',
      flipped: false
    };

    clearMl5Loading();
  });

  // camera denied or never started → say so instead of spinning forever
  clearTimeout(cameraWatchdog);
  cameraWatchdog = setTimeout(() => {
    if (cam && !cam.ready) {
      setMl5Loading('Camera blocked\nAllow camera access, then reload');
    }
  }, 8000);
}

function finishRole(role) {      
  if (ROLE !== 'pending') return;           
  ROLE = role;
  localStorage.setItem('phase1demo-role', role);
  initRole();
}


function resolveRoleByRace() {
  let attempts = 0;
  let resolved = false;

  const attempt = () => {
    if (resolved) return;

    const lock = new Peer(RECORDER_ID, { config: ICE_CONFIG });

    lock.on('connection', onViewerConnected);

    lock.on('open', () => {
      if (resolved) return;

      resolved = true;
      peer = lock;

      console.log('RECORDER REGISTERED:', lock.id);

      lock.on('disconnected', () => {
        try {
          lock.reconnect();
        } catch (e) {}
      });

      finishRole('record');
    });

    lock.on('error', (err) => {
      if (resolved) return;

      console.error('RECORDER REGISTRATION ERROR:', err);

      try {
        lock.destroy();
      } catch (e) {}

      if (err.type === 'unavailable-id') {
        finishRole('view');
      } else if (++attempts >= 6) {
        finishRole(window.isMobile ? 'view' : 'record');
      } else {
        setTimeout(attempt, 3000);
      }
    });
  };

  attempt();
}


function ensureRecorderLock() {               // recorder always holds the lock, race or not
  if (peer && !peer.destroyed) return;        // the race already won it → skip
  const lock = new Peer(RECORDER_ID, { config: ICE_CONFIG });
  peer = lock;                               // expose it (reconnect-on-visibility needs it)
  lock.on('connection', onViewerConnected);     // phones dial in → track them
  lock.on('open', () => {
  console.log('RECORDER REGISTERED:', lock.id);

  setStatus('Recorder ready — waiting for phones…');

  lock.on('disconnected', () => {
    try {
      lock.reconnect();
    } catch (e) {}
  });
});
  lock.on('error', (err) => {
    try { lock.destroy(); } catch (e) {}
    if (peer === lock) peer = null;
    const type = (err && err.type) || 'unknown';
    console.warn('recorder peer error:', type);
    // anything transient (id taken, network blip, signalling hiccup) → try again
    if (type === 'browser-incompatible' || type === 'invalid-id') return;
    setTimeout(ensureRecorderLock, 3000);
  });
}

function loadMl5Model(createModel) {
  return new Promise((resolve) => {
    let model = createModel(() => resolve(model));
  });
}

// ── flashlight ─────────────────────────────────────────────────────
// Preferred path: flip the torch on the very stream we record from — no
// second camera stream, no extra permission. Falls back to p5-phone's own
// dedicated torch stream if the browser rejects the constraint there.
async function setTorch(on) {
  const track = (cam && cam.videoElement && cam.videoElement.srcObject)
    ? cam.videoElement.srcObject.getVideoTracks()[0]
    : null;

  if (track) {
    try {
      await track.applyConstraints({ advanced: [{ torch: !!on }] });
      torchStatus = '';
      return true;
    } catch (e) {
      if (on) torchStatus = 'track: ' + ((e && e.message) || e);
    }
  } else if (on) {
    torchStatus = 'no camera track';
  }

  if (on && typeof torchOn === 'function') {           // fallback: p5-phone's stream
    try {
      if (await torchOn()) { torchStatus = ''; return true; }
      torchStatus = window.torchError || 'torchOn returned false';
    } catch (e) {
      torchStatus = 'fallback: ' + ((e && e.message) || e);
    }
  } else if (!on && typeof torchOff === 'function') {
    try { await torchOff(); } catch (e) {}             // turning off is best-effort only
  }
  return false;
}

function startRecording() {
  if (!cam || !cam.ready || isRecording || playBack || isConverting) return false;
  const stream = cam.videoElement.srcObject;
  if (!stream) return false;

  // iOS Safari wants mp4; Chrome/Android want webm — pick the first supported
  const types = ['video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  const mimeType = types.find((t) => MediaRecorder.isTypeSupported(t));

  recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  recordChunks = [];
  recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) recordChunks.push(e.data); };
  recorder.onstop = onRecordingStopped;

  recorder.start();
  isRecording = true;

  // flashlight on for the duration of the clip
  setTorch(true);

  clearTimeout(recordStopTimer);
  recordStopTimer = setTimeout(stopRecording, 5000);   // the "small bit" — auto-stop
  return false;
}

function stopRecording() {
  clearTimeout(recordStopTimer);
  if (recorder && recorder.state !== 'inactive') recorder.stop();
}

function onRecordingStopped() {
  isRecording = false;

  // flashlight off as soon as the clip ends — before the GIF conversion runs
  setTorch(false);

  const blob = new Blob(recordChunks, { type: recorder.mimeType || 'video/webm' });
  recordChunks = [];
  recorder = null;

  if (recordedURL) URL.revokeObjectURL(recordedURL);   // don't leak old blobs
  recordedURL = URL.createObjectURL(blob);

  convertToGif(recordedURL).catch((err) => {
    console.error('GIF conversion failed', err);
    clearMl5Loading();
    isConverting = false;
    showPlayback();
  });
}

async function getGifWorkerUrl() {
  if (gifWorkerURLCache) return gifWorkerURLCache;
  // gif.js workers must be same-origin — fetch the CDN file and wrap it in a blob URL
  const src = await fetch('https://cdn.jsdelivr.net/npm/gif.js@0.2.0/dist/gif.worker.js')
    .then((r) => r.text());
  gifWorkerURLCache = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  return gifWorkerURLCache;
}

async function convertToGif(sourceUrl) {
  isConverting = true;
  setMl5Loading('Making GIF… 0%');

  // hidden video element plays the recorded blob
  const video = document.createElement('video');
  video.src = sourceUrl;
  video.muted = true;
  video.playsInline = true;                 // required on iOS
  await new Promise((resolve, reject) => { 
    video.onloadedmetadata = resolve;
    video.onerror = () => reject(Error('Could not read recorded clip'));
    setTimeout(() => reject(new Error('Timed out reading the recorded clip')), 10000);
  });

  // small capture canvas — 320px wide keeps the GIF a few MB; mirror baked in
  const w = 320;
  const h = Math.round((video.videoHeight * (w / video.videoWidth)) / 2) * 2;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (cam.mirror) { ctx.translate(w, 0); ctx.scale(-1, 1); }

  const gif = new GIF({
    workers: 2,
    quality: 10,
    width: w,
    height: h,
    workerScript: await getGifWorkerUrl(),
  });
  gif.on('progress', (p) => setMl5Loading('Making GIF… ' + Math.round(p * 100) + '%'));

  // play the clip once, grabbing ~10 frames per second
  video.currentTime = 0;
  await video.play();
  const capture = setInterval(() => {
    ctx.drawImage(video, 0, 0, w, h);
    gif.addFrame(ctx, { copy: true, delay: 100 });
  }, 100);
  await new Promise((res) => { video.onended = res; });
  clearInterval(capture);
  video.remove();

  // encode → object URL → show
  const gifBlob = await new Promise((resolve) => {
    gif.on('finished', resolve);
    gif.render();
  });

  if (gifURL) URL.revokeObjectURL(gifURL);
  gifURL = URL.createObjectURL(gifBlob);
  clearMl5Loading();
  isConverting = false;
  showGifPlayback(gifURL);
  deliverGifToViewers(gifBlob);  
}

function showGifPlayback(url) {
  playBack = true;

  gifImage = createImg(url);                // <img> loops automatically — GIF behaviour
  gifImage.style('position', 'fixed');
  gifImage.style('inset', '0');
  gifImage.style('width', '100%');
  gifImage.style('height', '100%');
  gifImage.style('object-fit', 'contain');
  gifImage.style('background', '#000');
  gifImage.style('z-index', '40');

  setStatus('Waiting for phones…'); 

  if (cam) cam.remove();   // release the camera — light off, battery saved
  noLoop();  //stops drawing
}

//New: status pill (sender)
function createStatusDiv() {
  statusDiv = createDiv('');
  statusDiv.style('position', 'fixed');
  statusDiv.style('left', '50%');
  statusDiv.style('transform', 'translateX(-50%)');
  statusDiv.style('bottom', '24px');
  statusDiv.style('z-index', '50');
  statusDiv.style('padding', '12px 18px');
  statusDiv.style('font-size', '15px');
  statusDiv.style('font-weight', '700');
  statusDiv.style('font-family', 'Arial, sans-serif');
  statusDiv.style('border-radius', '8px');
  statusDiv.style('background', '#ffffff');
  statusDiv.style('color', '#111111');
  statusDiv.style('box-shadow', '0 4px 14px rgba(0, 0, 0, 0.25)');
  statusDiv.hide();
}

function setStatus(message, color) {
  if (!statusDiv) return;
  statusDiv.html(message);
  statusDiv.style('background', color || '#ffffff');
  statusDiv.show();
}

// ── sender: push the clip to every phone that is connected ─────────

function onViewerConnected(conn) {
  debugPeerConnection(conn, 'RECORDER');
  console.log('VIEWER CONNECTED:', conn.peer);
  conn.on('iceStateChanged', () => {
  console.log(
    'RECORDER ICE:',
    conn.peerConnection?.iceConnectionState
  );
});

if (conn.peerConnection) {
  conn.peerConnection.addEventListener(
    'icecandidateerror',
    (event) => {
      console.error('ICE CANDIDATE ERROR:', {
        url: event.url,
        code: event.errorCode,
        text: event.errorText
      });
    }
  );
}

  // Remove stale connections from the same phone
  for (const old of [...viewers]) {
    if (old !== conn && old.peer === conn.peer) {
      try { old.close(); } catch (e) {}
      viewers.delete(old);
    }
  }

  viewers.add(conn);

  conn.on('open', () => {
    console.log('VIEWER CHANNEL OPEN:', conn.peer);
    updateViewerCount();
  });

  conn.on('close', () => {
    console.log('VIEWER CONNECTION CLOSED:', conn.peer);
    viewers.delete(conn);
    updateViewerCount();
  });

  conn.on('error', (err) => {
    console.error('VIEWER CONNECTION ERROR:', err);
    lastSendError = (err.message || err.type || 'connection error').slice(0, 40);
    viewers.delete(conn);
    updateViewerCount();
  });

  updateViewerCount();

  // Send the latest GIF to late joiners
  const lateSend = () => {
    if (lastGifBlob) sendGifTo(conn, lastGifBlob);
  };

  if (conn.open) lateSend();
  else conn.once('open', lateSend);

  startViewerPoll();
}


// watches every channel: repairs a missed "open", drops dead ones, refreshes
// the pill so the screen shows the real ICE state while connecting

function startViewerPoll() {
  if (viewerPoll) return;

  viewerPoll = setInterval(() => {
    if (!viewers.size) {
      clearInterval(viewerPoll);
      viewerPoll = null;
      return;
    }

    for (const c of [...viewers]) {
      if (c.open) continue;

      if (c.peerConnection) {
        console.log(
          'RECORDER ICE:',
          c.peerConnection.iceConnectionState,
          'CONNECTION:',
          c.peerConnection.connectionState
        );
      }

      if (c.peerConnection &&
          c.peerConnection.connectionState === 'failed') {
        viewers.delete(c);
        try { c.close(); } catch (e) {}
      }
    }

    updateViewerCount();
  }, 1500);
}


// resolves true once the data channel is actually usable, false if it never opens
function whenOpen(conn, ms = 20000) {
  if (!conn) return Promise.resolve(false);
  if (conn.open) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = (v) => { clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => { viewers.delete(conn); updateViewerCount(); done(false); }, ms);
    conn.once('open', () => done(true));
    conn.once('close', () => done(false));
  });
}

async function sendGifTo(conn, blob) {
  if (!conn) { lastSendError = 'no connection'; return false; }

  if (!(await whenOpen(conn))) {             // wait instead of failing on sight
    lastSendError = 'channel never opened';
    return false;
  }

  try {
    conn.send({ type: 'gif-meta', size: blob.size });
    const CHUNK = 16 * 1024;
    for (let i = 0; i < blob.size; i += CHUNK) {
      conn.send(await blob.slice(i, i + CHUNK).arrayBuffer());
    }
    conn.send({ type: 'gif-done' });
    lastSendError = '';
    return true;
  } catch (e) {
    lastSendError = ((e && e.message) || String(e)).slice(0, 40);
    console.error('GIF send failed', e);
    return false;
  }
}

async function deliverGifToViewers(blob) {
  lastGifBlob = blob;

  const targets = [...viewers];

  if (!targets.length) {
    setStatus('Waiting for phones…');
    return;
  }

  if (blob !== lastSentBlob) {
    lastSentBlob = blob;
    sendAttempts = 0;
  }

  let sent = 0;

  for (const conn of targets) {
    if (await sendGifTo(conn, blob)) sent++;
  }

  if (sent === targets.length) {
    setStatus(
      'Sent to ' + sent + ' phones ✓',
      '#b8f5c0'
    );
    return;
  }

  if (++sendAttempts < 3) {
    setStatus('Send ' + sent + '/' + targets.length + ' — retrying…');
    setTimeout(() => deliverGifToViewers(blob), 3000);
  } else {
    setStatus('Send failed: ' + lastSendError);
  }
}

function updateViewerCount() {
  if (!statusDiv || lastGifBlob) return;     // after a send, the "Sent to N ✓" stands
  if (!viewers.size) { statusDiv.hide(); return; }

  let open = 0;
  const ice = new Set();
  for (const c of viewers) {
    if (c.open) { open++; continue; }
    const pc = c.peerConnection;
    ice.add(pc ? (pc.iceConnectionState || 'new') : 'no link');
  }

  const label = viewers.size + ' phone' + (viewers.size > 1 ? 's' : '') + ' connected';
  // "(0 open · ice: checking)" shows instantly where the handshake is stuck
  setStatus(open === viewers.size
    ? label
    : label + ' (' + open + ' open · ice: ' + [...ice].join(',') + ')');
}

function setupViewer() {
  peer = new Peer({ config: ICE_CONFIG });   // random ID — no fixed mailbox to fight over
  peer.on('open', (id) => {
    console.log('VIEWER REGISTERED:', id);
    viewerStatus = 'Dialing recorder…';
    dialRecorder();
});
  peer.on('disconnected', () => { viewerStatus = 'Reconnecting';
    try { peer.reconnect(); } catch (e) {}
  });
  peer.on('error', (err) => {
    if (err && err.type === 'peer-unavailable') {   // recorder not up yet → keep dialing
      if (viewerConn) {                             // drop the dead attempt so its ICE
        const dead = viewerConn;                    // poll stops overwriting this message
        viewerConn = null;
        try { dead.close(); } catch (e) {}
      }
      viewerStatus = 'Waiting for recorder…';
      clearTimeout(dialTimer);
      dialTimer = setTimeout(dialRecorder, 3000);
      return;
    }
    try { peer.destroy(); } catch (e) {}
    peer = null;
    viewerStatus = 'Reconnecting…';
    setTimeout(setupViewer, 3000);
  });
}


function dialRecorder() {
  clearTimeout(dialTimer);

  if (!peer || peer.destroyed || !peer.open) return;

  // Close any previous connection attempt
  if (viewerConn) {
    try { viewerConn.close(); } catch (e) {}
    viewerConn = null;
  }

  const conn = peer.connect(RECORDER_ID, {
    reliable: true,
    serialization: 'binary',
    metadata: { type: 'gif-viewer' }
  });

  viewerConn = conn;
  debugPeerConnection(conn, 'VIEWER');
  conn.gifParts = [];

  let finished = false;

  // Give the connection time to establish
  const openTimer = setTimeout(() => {
    if (!conn.open) {
      giveUp('Connection timed out — redialing…');
    }
  }, 30000);

  function giveUp(message) {
    if (finished) return;
    finished = true;

    clearTimeout(openTimer);
    clearInterval(icePoll);

    if (viewerConn === conn) {
      viewerConn = null;
    }

    viewerStatus = message;

    try { conn.close(); } catch (e) {}

    clearTimeout(dialTimer);
    dialTimer = setTimeout(dialRecorder, 3000);
  }

  // Monitor ICE and connection states
  const icePoll = setInterval(() => {
    if (conn.open) {
      clearInterval(icePoll);
      return;
    }

    const pc = conn.peerConnection;

    if (pc) {
      console.log('ICE:', pc.iceConnectionState);
      console.log('CONNECTION:', pc.connectionState);
      console.log('SIGNAL:', pc.signalingState);

      viewerStatus =
        'ICE: ' + pc.iceConnectionState +
        ' | Connection: ' + pc.connectionState;

      if (
        pc.iceConnectionState === 'failed' ||
        pc.connectionState === 'failed'
      ) {
        giveUp('Connection failed — redialing…');
      }
    }
  }, 1000);

  // Connection successfully established
  conn.on('open', () => {
    if (finished) return;

    clearTimeout(openTimer);
    clearInterval(icePoll);

    viewerStatus = 'Connected ✓ — waiting for recording…';

    console.log('DATA CHANNEL OPEN');
  });

  // Receive GIF data
  conn.on('data', (data) => {
    handleGifChunk(conn, data);
  });

  // Connection closed
  conn.on('close', () => {
    if (finished) return;

    finished = true;
    clearTimeout(openTimer);
    clearInterval(icePoll);

    if (viewerConn === conn) {
      viewerConn = null;
    }

    viewerStatus = 'Recorder disconnected — reconnecting…';

    clearTimeout(dialTimer);
    dialTimer = setTimeout(dialRecorder, 3000);
  });

  // Connection error
  conn.on('error', (err) => {
    console.error('VIEWER DATA CONNECTION ERROR:', err);
    giveUp('Connection error — redialing…');
  });
}


function handleGifChunk(conn, data) {
  if (data && data.type === 'gif-meta') {
    conn.gifParts = [];
    viewerStatus = 'Receiving…';
  }
  else if (data && data.type === 'gif-done') {
    const blob = new Blob(conn.gifParts, { type: 'image/gif' });
    conn.gifParts = [];
    showReceivedGif(URL.createObjectURL(blob));
  }
  else if (data) {
    conn.gifParts.push(data);               // ArrayBuffer chunk
  }
}

function showReceivedGif(url) {
  playBack = true;

  if (gifImage) gifImage.remove();
  gifImage = createImg(url);
  gifImage.style('position', 'fixed');
  gifImage.style('inset', '0');
  gifImage.style('width', '100%');
  gifImage.style('height', '100%');
  gifImage.style('object-fit', 'contain');
  gifImage.style('background', '#000');
  gifImage.style('z-index', '40');
  // the p5 loop can keep running — it just paints black behind the GIF
}


function showPlayback() {
  playBack = true;

  playbackVideo = createElement('video');
  playbackVideo.attribute('controls', '');
  playbackVideo.attribute('playsinline', '');   // required on iOS
  playbackVideo.attribute('src', recordedURL);
  playbackVideo.style('position', 'fixed');
  playbackVideo.style('inset', '0');
  playbackVideo.style('width', '100%');
  playbackVideo.style('height', '100%');
  playbackVideo.style('object-fit', 'contain');
  playbackVideo.style('background', '#000');
  playbackVideo.style('z-index', '40');
  if (cam.mirror) playbackVideo.style('transform', 'scaleX(-1)');  // match the mirrored live view

  playbackVideo.elt.play().catch(() => {}); // controls are there if autoplay is blocked
}

function draw() {
  background(220);

  if (ROLE === 'pending') return; 
  if (ROLE === 'view') { drawViewer(); return; }

  if (playBack) return;

  if (cam.ready) drawPhoneCamera(cam);
  drawUI();
  
  if (isRecording) {                        // red REC dot, bottom-right
  push();
  noStroke();
  fill(255, 0, 0);
  circle(width - 26, height - 40, 18);
  fill(255);
  textAlign(RIGHT, BOTTOM);
  textSize(15);
  text('REC', width - 44, height - 30);
  pop();
  }

  if (isMl5Loading()) drawMl5LoadingGraphic();   // new: shows "Making GIF… 42%" spinner

}

function drawViewer() {
  push();
  background(0);
  if (!playBack) {                          // before the GIF arrives, show status text
    fill(255);
    noStroke();
    textAlign(CENTER, CENTER);
    textSize(18);
    text(viewerStatus, width / 2, height / 2);
  }
  pop();
}

function drawPhoneCamera(phoneCamera) {
  const videoElement = phoneCamera.videoElement;
  if (!phoneCamera.ready || !videoElement || videoElement.readyState < 2) return;

  const dims = phoneCamera.getDimensions();
  push();
  if (phoneCamera.mirror) {
    translate(width, 0);
    scale(-1, 1);
  }
  drawingContext.drawImage(videoElement, dims.x, dims.y, dims.width, dims.height);
  pop();
}

function drawUI() {
  push();
  fill(255);
  stroke(0);
  strokeWeight(3);
  textAlign(CENTER, TOP);
  textSize(16);

  if (!cam.ready) {
    text('Starting camera...', width/2, 20);
  }

  // Instructions at bottom
  textSize(14);
  text('Tap to record', width/2, height - 40);

  // why the flashlight failed — only drawn when there is a problem
  if (torchStatus) {
    strokeWeight(0);
    textSize(11);
    text(('torch: ' + torchStatus).slice(0, 60), width/2, height - 16);
  }
  pop();
}

function mousePressed() {
  if (ROLE === 'pending') return false;
  if (ROLE === 'view') return false;

  startRecording();      // guards itself: camera ready, not already recording/playing/converting
  return false;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible'
      && peer && peer.disconnected && !peer.destroyed) {
    try { peer.reconnect(); } catch (e) {}
    setTimeout(() => { if (peer && peer.open && ROLE === 'view') viewerStatus = 'Waiting for a recording…'; }, 2500);
  }
});

//notes:
//used AI to assess why the camera wasn't turning on/recording
//all the code was taken from p5.js example code: PHONE HandPose Two Points 

//<----camera recording----->
//used AI to generate the code needed to create a recording, and also used AI to review any mistakes made in the process

//<----gif maker---->
//used AI to convert the recordings into a gif so that it can be transfered and altered on another device
//deleted the back button after gif has been made
//removed closeplayback since back button is gone

//<----gif transfer to different devices---->
//used AI to help find a way to "less manually" transfer the gif recording from one device to another (currently can be done between a laptop and phone)