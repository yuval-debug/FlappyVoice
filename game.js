const gameCanvas = document.getElementById("gameCanvas");
const gctx = gameCanvas.getContext("2d");

const vizCanvas = document.getElementById("visualizerCanvas");
const vctx = vizCanvas.getContext("2d");

const overlay = document.getElementById("overlay");
const startBtn = document.getElementById("startBtn");
const micStatus = document.getElementById("micStatus");
const scoreEl = document.getElementById("score");
const bestEl = document.getElementById("best");
const pitchReadout = document.getElementById("pitchReadout");
const breathReadout = document.getElementById("breathReadout");

const W = gameCanvas.width;
const H = gameCanvas.height;

// Audio state
let audioCtx = null;
let analyser = null;
let timeDomainData = null;
let freqData = null;
let micEnabled = false;

// Keyboard fallback state
const keys = { up: false, down: false };

// Game state
let state = "menu"; // "menu" | "playing" | "gameover"
let score = 0;
let bestScore = Number(localStorage.getItem("festivePitchBest") || 0);
bestEl.textContent = `Best: ${bestScore}`;

const player = {
  x: 170,
  y: H / 2,
  vy: 0,
  radius: 18,
  targetY: H / 2,
  hasVoice: false,
  pitchHz: null,
  bounceCooldown: 0
};

let pipes = [];
let pipeTimer = 0;
let scrollSpeed = 2.8;

// Festive snow particles
const snow = Array.from({ length: 45 }, () => ({
  x: Math.random() * W,
  y: Math.random() * H,
  r: 1.5 + Math.random() * 2.5,
  speedY: 0.6 + Math.random() * 1.4,
  driftX: -0.4 + Math.random() * 0.8
}));

// Pitch range (Hz) mapped from bottom (low pitch) to top (high pitch)
const MIN_PITCH = 120;
const MAX_PITCH = 420;
const VOICE_RMS_THRESHOLD = 0.022;

function resetGame() {
  score = 0;
  scoreEl.textContent = "Score: 0";
  player.y = H / 2;
  player.vy = 0;
  player.targetY = H / 2;
  player.bounceCooldown = 0;
  pipes = [];
  pipeTimer = 40;
  scrollSpeed = 2.8;
  state = "playing";
  overlay.classList.add("hidden");
}

async function initAudio() {
  if (micEnabled) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioContextClass();
    const source = audioCtx.createMediaStreamSource(stream);

    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.82;

    source.connect(analyser);
    timeDomainData = new Float32Array(analyser.fftSize);
    freqData = new Uint8Array(analyser.frequencyBinCount);
    micEnabled = true;
    micStatus.textContent = "Microphone active!";
  } catch (err) {
    micStatus.textContent = "Mic blocked/unavailable — using keyboard/click fallback.";
  }
}

// Autocorrelation pitch detector (in Hz)
function detectPitch(buffer, sampleRate) {
  let rms = 0;
  for (let i = 0; i < buffer.length; i++) {
    rms += buffer[i] * buffer[i];
  }
  rms = Math.sqrt(rms / buffer.length);

  if (rms < VOICE_RMS_THRESHOLD) {
    return { rms, freq: null };
  }

  // Trim silence edges
  let start = 0;
  let end = buffer.length - 1;
  const trimThreshold = 0.2;
  while (start < end && Math.abs(buffer[start]) < trimThreshold) start++;
  while (end > start && Math.abs(buffer[end]) < trimThreshold) end--;

  const trimmed = buffer.slice(start, end + 1);
  const size = trimmed.length;
  const corr = new Float32Array(size);

  for (let lag = 0; lag < size; lag++) {
    let sum = 0;
    for (let i = 0; i < size - lag; i++) {
      sum += trimmed[i] * trimmed[i + lag];
    }
    corr[lag] = sum;
  }

  // Find first dip then highest peak
  let dip = 0;
  while (dip < size - 1 && corr[dip] > corr[dip + 1]) dip++;

  let maxVal = -1;
  let bestLag = -1;
  for (let lag = dip; lag < size; lag++) {
    if (corr[lag] > maxVal) {
      maxVal = corr[lag];
      bestLag = lag;
    }
  }

  if (bestLag <= 0) return { rms, freq: null };
  const freq = sampleRate / bestLag;
  if (freq < 75 || freq > 900) return { rms, freq: null };

  return { rms, freq };
}

function updateAudioAnalysis() {
  if (!micEnabled || !analyser) {
    player.hasVoice = false;
    player.pitchHz = null;
    return;
  }

  analyser.getFloatTimeDomainData(timeDomainData);
  analyser.getByteFrequencyData(freqData);

  const { rms, freq } = detectPitch(timeDomainData, audioCtx.sampleRate);

  if (freq && rms >= VOICE_RMS_THRESHOLD) {
    player.hasVoice = true;
    player.pitchHz = player.pitchHz ? player.pitchHz * 0.7 + freq * 0.3 : freq;

    // Normalize pitch: low pitch -> near bottom (1.0), high pitch -> near top (0.0)
    const clamped = Math.max(MIN_PITCH, Math.min(MAX_PITCH, player.pitchHz));
    const ratio = (clamped - MIN_PITCH) / (MAX_PITCH - MIN_PITCH); // 0 = low, 1 = high
    const margin = 52;
    player.targetY = (H - margin) - ratio * (H - margin * 2);

    pitchReadout.textContent = `${Math.round(player.pitchHz)} Hz`;
    breathReadout.textContent = "Voiced (Steering)";
  } else {
    player.hasVoice = false;
    player.pitchHz = null;
    pitchReadout.textContent = "--";
    breathReadout.textContent = rms >= VOICE_RMS_THRESHOLD * 0.6 ? "Soft / Breathing (Safe Bounce)" : "Quiet / Breath (Safe Bounce)";
  }
}

function spawnPipe() {
  const gapHeight = 148;
  const minCenter = 110;
  const maxCenter = H - 110;
  const gapCenter = minCenter + Math.random() * (maxCenter - minCenter);

  pipes.push({
    x: W + 30,
    width: 68,
    topHeight: gapCenter - gapHeight / 2,
    bottomY: gapCenter + gapHeight / 2,
    passed: false
  });
}

// Circle-vs-rect helper
function circleIntersectsRect(cx, cy, r, rx, ry, rw, rh) {
  const closestX = Math.max(rx, Math.min(cx, rx + rw));
  const closestY = Math.max(ry, Math.min(cy, ry + rh));
  const dx = cx - closestX;
  const dy = cy - closestY;
  return dx * dx + dy * dy < r * r;
}

function updateGame() {
  // Snow always animates
  for (const flake of snow) {
    flake.x += flake.driftX;
    flake.y += flake.speedY;
    if (flake.y > H) {
      flake.y = -5;
      flake.x = Math.random() * W;
    }
    if (flake.x < 0) flake.x = W;
    if (flake.x > W) flake.x = 0;
  }

  updateAudioAnalysis();

  if (state !== "playing") return;

  if (player.bounceCooldown > 0) {
    player.bounceCooldown--;
  }

  // Keyboard fallback overrides targetY when pressed
  if (keys.up) {
    player.hasVoice = true;
    player.targetY = 60;
    pitchReadout.textContent = "Key High";
    breathReadout.textContent = "Manual High";
  } else if (keys.down) {
    player.hasVoice = true;
    player.targetY = H - 60;
    pitchReadout.textContent = "Key Low";
    breathReadout.textContent = "Manual Low";
  }

  if (player.hasVoice && player.bounceCooldown === 0) {
    // Smoothly pull toward pitch-mapped height
    const diff = player.targetY - player.y;
    player.vy = diff * 0.14;
    player.y += player.vy;
  } else {
    // When quiet / out of breath, gently glide/sink without abrupt death
    player.vy = Math.min(player.vy + 0.18, 3.2);
    player.y += player.vy;
  }

  // Keep within floor & ceiling
  if (player.y < player.radius + 10) {
    player.y = player.radius + 10;
    player.vy = 0.5;
  }
  if (player.y > H - player.radius - 10) {
    player.y = H - player.radius - 10;
    player.vy = -1.5;
  }

  // Spawn & move festive tubes
  pipeTimer--;
  if (pipeTimer <= 0) {
    spawnPipe();
    pipeTimer = 115;
  }

  for (let i = pipes.length - 1; i >= 0; i--) {
    const p = pipes[i];
    p.x -= scrollSpeed;

    const hitTop = circleIntersectsRect(player.x, player.y, player.radius, p.x, 0, p.width, p.topHeight);
    const hitBottom = circleIntersectsRect(player.x, player.y, player.radius, p.x, p.bottomY, p.width, H - p.bottomY);

    if (hitTop || hitBottom) {
      // Running out of breath (quiet / no active voice) bounces off the tube safely!
      if (!player.hasVoice || player.bounceCooldown > 0) {
        p.x += scrollSpeed + 6;
        player.vy = player.y < H / 2 ? 3.6 : -3.6;
        player.y += player.vy;
        player.bounceCooldown = 14;
      } else {
        // Colliding while actively singing/steering ends the run
        state = "gameover";
        if (score > bestScore) {
          bestScore = score;
          localStorage.setItem("festivePitchBest", String(bestScore));
          bestEl.textContent = `Best: ${bestScore}`;
        }
        overlay.querySelector("h2").textContent = "Bumped While Steering!";
        overlay.querySelector("p").innerHTML =
          `Final score: <strong>${score}</strong>. Tip: drop quiet to catch your breath and bounce off tubes safely.`;
        startBtn.textContent = "Play Again";
        overlay.classList.remove("hidden");
      }
    }

    if (!p.passed && p.x + p.width < player.x) {
      p.passed = true;
      score++;
      scoreEl.textContent = `Score: ${score}`;
      scrollSpeed = Math.min(4.8, 2.8 + score * 0.04);
    }

    if (p.x + p.width < -40) {
      pipes.splice(i, 1);
    }
  }
}

function drawGame() {
  // Festive sky gradient
  const sky = gctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, "#102a43");
  sky.addColorStop(1, "#243b53");
  gctx.fillStyle = sky;
  gctx.fillRect(0, 0, W, H);

  // Subtle target height line when pitching
  if (state === "playing" && player.hasVoice) {
    gctx.save();
    gctx.setLineDash([6, 6]);
    gctx.strokeStyle = "rgba(255, 209, 102, 0.45)";
    gctx.beginPath();
    gctx.moveTo(player.x - 30, player.targetY);
    gctx.lineTo(W, player.targetY);
    gctx.stroke();
    gctx.restore();
  }

  // Snowflakes
  gctx.fillStyle = "rgba(255, 255, 255, 0.8)";
  for (const flake of snow) {
    gctx.beginPath();
    gctx.arc(flake.x, flake.y, flake.r, 0, Math.PI * 2);
    gctx.fill();
  }

  // Festive candy-striped / evergreen tubes
  for (const p of pipes) {
    gctx.fillStyle = "#2b9348";
    gctx.fillRect(p.x, 0, p.width, p.topHeight);
    gctx.fillRect(p.x, p.bottomY, p.width, H - p.bottomY);

    // Festive red/gold trim caps
    gctx.fillStyle = "#d62828";
    gctx.fillRect(p.x - 4, p.topHeight - 16, p.width + 8, 16);
    gctx.fillRect(p.x - 4, p.bottomY, p.width + 8, 16);
  }

  // Player bird / festive flyer
  gctx.save();
  gctx.translate(player.x, player.y);
  const tilt = Math.max(-0.45, Math.min(0.45, player.vy * 0.08));
  gctx.rotate(tilt);

  gctx.fillStyle = player.hasVoice ? "#ffd166" : "#90e0ef";
  gctx.beginPath();
  gctx.arc(0, 0, player.radius, 0, Math.PI * 2);
  gctx.fill();

  // Santa cap accent
  gctx.fillStyle = "#e63946";
  gctx.beginPath();
  gctx.moveTo(-14, -10);
  gctx.lineTo(8, -26);
  gctx.lineTo(15, -10);
  gctx.closePath();
  gctx.fill();

  // Eye & beak
  gctx.fillStyle = "#102a43";
  gctx.beginPath();
  gctx.arc(6, -3, 3, 0, Math.PI * 2);
  gctx.fill();

  gctx.fillStyle = "#f77f00";
  gctx.beginPath();
  gctx.moveTo(16, 0);
  gctx.lineTo(26, 4);
  gctx.lineTo(16, 8);
  gctx.closePath();
  gctx.fill();

  gctx.restore();
}

function drawVisualizer() {
  const vw = vizCanvas.width;
  const vh = vizCanvas.height;
  vctx.clearRect(0, 0, vw, vh);

  if (!micEnabled || !freqData) {
    vctx.fillStyle = "#7ea1bf";
    vctx.font = "13px system-ui, sans-serif";
    vctx.fillText("Live frequency visualizer activates when microphone starts.", 16, vh / 2 + 4);
    return;
  }

  const barCount = 64;
  const step = Math.floor(freqData.length / barCount);
  const barWidth = vw / barCount;

  for (let i = 0; i < barCount; i++) {
    const val = freqData[i * step] / 255;
    const barHeight = val * (vh - 14);
    const x = i * barWidth;
    const y = vh - barHeight;

    // Festive red-to-gold-to-mint gradient across spectrum
    const hue = 15 + (i / barCount) * 125;
    vctx.fillStyle = `hsl(${hue}, 85%, 58%)`;
    vctx.fillRect(x + 1, y, Math.max(2, barWidth - 2), barHeight);
  }
}

function loop() {
  updateGame();
  drawGame();
  drawVisualizer();
  requestAnimationFrame(loop);
}

startBtn.addEventListener("click", async () => {
  await initAudio();
  resetGame();
});

// Quick click/tap test nudge on canvas
gameCanvas.addEventListener("pointerdown", () => {
  if (state === "playing" && !micEnabled) {
    player.hasVoice = true;
    player.targetY = Math.max(60, player.y - 75);
  }
});

window.addEventListener("keydown", (e) => {
  if (e.key === "ArrowUp" || e.key === "w" || e.key === "W") keys.up = true;
  if (e.key === "ArrowDown" || e.key === "s" || e.key === "S") keys.down = true;
});

window.addEventListener("keyup", (e) => {
  if (e.key === "ArrowUp" || e.key === "w" || e.key === "W") keys.up = false;
  if (e.key === "ArrowDown" || e.key === "s" || e.key === "S") keys.down = false;
});

loop();