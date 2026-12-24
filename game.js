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
const stateReadout = document.getElementById("stateReadout");

const W = gameCanvas.width;
const H = gameCanvas.height;
const GROUND_H = 74;
const GROUND_Y = H - GROUND_H;

// Audio setup
let audioCtx = null;
let analyser = null;
let timeDomainData = null;
let freqData = null;
let micEnabled = false;

// Keyboard fallback
const keys = { up: false, down: false };

// Game state
let state = "menu"; // "menu" | "playing" | "gameover"
let score = 0;
let bestScore = Number(localStorage.getItem("flappyVoiceBest") || 0);
bestEl.textContent = String(bestScore);

const bird = {
  x: 175,
  y: GROUND_Y * 0.45,
  vy: 0,
  radius: 19,
  targetY: GROUND_Y * 0.45,
  hasVoice: false,
  volumeLevel: 0,
  holdFrames: 0,
  wingPhase: 0
};

let pipes = [];
let pipeSpawnCounter = 0;
let groundOffset = 0;
let bgOffset = 0;
const PIPE_SPEED = 2.6;

// Responsive volume range + fast upward reaction
const MIN_VOLUME_RMS = 0.012;
const MAX_VOLUME_RMS = 0.095;
const VOLUME_HOLD_FRAMES = 7;
const STEER_FACTOR = 0.11;
const MAX_STEER_SPEED = 4.6;

// Steady-voice ("auto-tune") state that yields immediately when volume rises
const volumeHistory = [];
const HISTORY_SIZE = 4;
const STEADY_DELTA_THRESHOLD = 0.018;
const STEADY_FRAMES_REQUIRED = 6;
const RISE_BREAK_THRESHOLD = 0.025;
let steadyCounter = 0;
let lockedVolume = null;

const clouds = [
  { x: 110, y: 76, scale: 1.0 },
  { x: 370, y: 54, scale: 0.8 },
  { x: 640, y: 90, scale: 1.1 },
  { x: 820, y: 62, scale: 0.75 }
];

const snowflakes = Array.from({ length: 34 }, (_, idx) => ({
  x: (idx * 97) % W,
  y: (idx * 53) % GROUND_Y,
  r: 1.8 + (idx % 3) * 0.9,
  speedY: 0.55 + (idx % 4) * 0.25,
  drift: ((idx % 5) - 2) * 0.15
}));

function resetGame() {
  score = 0;
  scoreEl.textContent = "0";
  bird.y = GROUND_Y * 0.45;
  bird.vy = 0;
  bird.targetY = GROUND_Y * 0.45;
  bird.hasVoice = false;
  bird.volumeLevel = 0;
  bird.holdFrames = 0;
  steadyCounter = 0;
  lockedVolume = null;
  volumeHistory.length = 0;
  pipes = [];
  pipeSpawnCounter = 45;
  state = "playing";
  overlay.classList.add("hidden");
}

function triggerGameOver(reasonText) {
  if (state === "gameover") return;
  state = "gameover";
  bird.vy = 0;

  if (score > bestScore) {
    bestScore = score;
    localStorage.setItem("flappyVoiceBest", String(bestScore));
    bestEl.textContent = String(bestScore);
  }

  overlay.querySelector("h2").textContent = "GAME OVER";
  overlay.querySelector(".rules").innerHTML =
    `${reasonText}<br />Score: <strong>${score}</strong> · Best: <strong>${bestScore}</strong>`;
  startBtn.textContent = "PLAY AGAIN";
  overlay.classList.remove("hidden");
}

async function initAudio() {
  if (micEnabled) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false
      },
      video: false
    });
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioCtx();
    const source = audioCtx.createMediaStreamSource(stream);

    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.72;

    source.connect(analyser);
    timeDomainData = new Float32Array(analyser.fftSize);
    freqData = new Uint8Array(analyser.frequencyBinCount);
    micEnabled = true;
    micStatus.textContent = "Microphone active!";
  } catch (err) {
    micStatus.textContent = "Mic unavailable — use W/S, Up/Down, or Space.";
  }
}

function measureVolumeRms(buffer) {
  let sumSq = 0;
  for (let i = 0; i < buffer.length; i++) {
    sumSq += buffer[i] * buffer[i];
  }
  return Math.sqrt(sumSq / buffer.length);
}

function updateAudio() {
  if (!micEnabled || !analyser) {
    bird.hasVoice = false;
    bird.volumeLevel = 0;
    bird.holdFrames = 0;
    steadyCounter = 0;
    lockedVolume = null;
    volumeHistory.length = 0;
    pitchReadout.textContent = "Volume: 0%";
    stateReadout.textContent = "Sound: Off (Dropping)";
    return;
  }

  analyser.getFloatTimeDomainData(timeDomainData);
  analyser.getByteFrequencyData(freqData);

  const rms = measureVolumeRms(timeDomainData);

  if (rms >= MIN_VOLUME_RMS) {
    const rawLevel = Math.max(0, Math.min(1, (rms - MIN_VOLUME_RMS) / (MAX_VOLUME_RMS - MIN_VOLUME_RMS)));

    // Short rolling window so upward volume changes show up quickly
    volumeHistory.push(rawLevel);
    if (volumeHistory.length > HISTORY_SIZE) {
      volumeHistory.shift();
    }
    const avgLevel = volumeHistory.reduce((sum, v) => sum + v, 0) / volumeHistory.length;

    const prevLevel = bird.volumeLevel;
    const roseNoticeably = avgLevel > prevLevel + RISE_BREAK_THRESHOLD;
    const droppedNoticeably = avgLevel < prevLevel - RISE_BREAK_THRESHOLD * 1.2;

    if (roseNoticeably || droppedNoticeably) {
      // Break out of steady lock immediately when the player changes volume
      steadyCounter = 0;
      lockedVolume = null;
    } else if (Math.abs(avgLevel - prevLevel) <= STEADY_DELTA_THRESHOLD) {
      steadyCounter++;
    } else {
      steadyCounter = Math.max(0, steadyCounter - 2);
    }

    let tunedLevel;
    let isAutoTuned = false;

    if (!roseNoticeably && steadyCounter >= STEADY_FRAMES_REQUIRED) {
      if (lockedVolume === null) {
        lockedVolume = avgLevel;
      }
      tunedLevel = prevLevel * 0.75 + lockedVolume * 0.25;
      isAutoTuned = true;
    } else if (avgLevel > prevLevel) {
      // Fast response when raising volume
      tunedLevel = prevLevel + (avgLevel - prevLevel) * 0.48;
    } else {
      // Smooth response when lowering volume
      tunedLevel = prevLevel + (avgLevel - prevLevel) * 0.28;
    }

    bird.hasVoice = true;
    bird.holdFrames = VOLUME_HOLD_FRAMES;
    bird.volumeLevel = tunedLevel;

    const topBound = 58;
    const bottomBound = GROUND_Y - 50;
    const desiredY = bottomBound - bird.volumeLevel * (bottomBound - topBound);
    const yBlend = bird.volumeLevel > prevLevel ? 0.42 : 0.28;
    bird.targetY += (desiredY - bird.targetY) * yBlend;

    const pct = Math.round(bird.volumeLevel * 100);
    pitchReadout.textContent = `Volume: ${pct}%${isAutoTuned ? " (Steady)" : ""}`;
    stateReadout.textContent = isAutoTuned
      ? "Sound: Auto-Tuned Steady"
      : pct >= 60
      ? "Sound: Loud (High)"
      : pct >= 25
      ? "Sound: Medium"
      : "Sound: Soft (Low)";
  } else if (bird.holdFrames > 0) {
    bird.holdFrames--;
    bird.hasVoice = true;
    const pct = Math.round(bird.volumeLevel * 100);
    pitchReadout.textContent = `Volume: ${pct}%`;
    stateReadout.textContent = "Sound: Holding";
  } else {
    bird.hasVoice = false;
    bird.volumeLevel = 0;
    steadyCounter = 0;
    lockedVolume = null;
    volumeHistory.length = 0;
    pitchReadout.textContent = "Volume: 0%";
    stateReadout.textContent = "Sound: Quiet (Dropping)";
  }
}

function spawnPipe() {
  const gap = 154;
  const minCenter = 108;
  const maxCenter = GROUND_Y - 108;
  const center = minCenter + Math.random() * (maxCenter - minCenter);

  pipes.push({
    x: W + 24,
    width: 66,
    topH: center - gap / 2,
    bottomY: center + gap / 2,
    passed: false
  });
}

function circleRectHit(cx, cy, r, rx, ry, rw, rh) {
  const closestX = Math.max(rx, Math.min(cx, rx + rw));
  const closestY = Math.max(ry, Math.min(cy, ry + rh));
  const dx = cx - closestX;
  const dy = cy - closestY;
  return dx * dx + dy * dy < r * r;
}

function updateSnow() {
  const driftSpeed = state === "playing" ? PIPE_SPEED * 0.45 : 0.4;
  for (const s of snowflakes) {
    s.x -= driftSpeed - s.drift;
    s.y += s.speedY;
    if (s.y > GROUND_Y - 4) {
      s.y = -4;
      s.x = Math.random() * W;
    }
    if (s.x < -8) s.x = W + 8;
    if (s.x > W + 8) s.x = -8;
  }
}

function updateGame() {
  updateAudio();
  updateSnow();

  if (state === "menu") {
    bird.y = GROUND_Y * 0.45 + Math.sin(Date.now() * 0.005) * 8;
    bird.wingPhase += 0.14;
    groundOffset = (groundOffset + PIPE_SPEED * 0.6) % 36;
    bgOffset = (bgOffset + 0.4) % W;
    return;
  }

  if (state === "gameover") {
    return;
  }

  groundOffset = (groundOffset + PIPE_SPEED) % 36;
  bgOffset = (bgOffset + 0.65) % W;
  bird.wingPhase += bird.hasVoice ? 0.24 : 0.08;

  if (keys.up) {
    bird.hasVoice = true;
    bird.holdFrames = VOLUME_HOLD_FRAMES;
    bird.targetY = Math.max(58, bird.y - 45);
    pitchReadout.textContent = "Volume: Loud (Key)";
    stateReadout.textContent = "Sound: Loud (High)";
  } else if (keys.down) {
    bird.hasVoice = true;
    bird.holdFrames = VOLUME_HOLD_FRAMES;
    bird.targetY = Math.min(GROUND_Y - 50, bird.y + 45);
    pitchReadout.textContent = "Volume: Soft (Key)";
    stateReadout.textContent = "Sound: Soft (Low)";
  }

  if (bird.hasVoice) {
    const delta = bird.targetY - bird.y;
    const rawVy = delta * STEER_FACTOR;
    bird.vy = Math.max(-MAX_STEER_SPEED, Math.min(MAX_STEER_SPEED, rawVy));
    bird.y += bird.vy;
  } else {
    bird.vy = Math.min(bird.vy + 0.32, 8.8);
    bird.y += bird.vy;
  }

  if (bird.y - bird.radius < 12) {
    bird.y = bird.radius + 12;
    bird.vy = Math.max(0, bird.vy);
  }

  if (bird.y + bird.radius >= GROUND_Y) {
    bird.y = GROUND_Y - bird.radius;
    triggerGameOver("You dropped onto the snowy ground!");
    return;
  }

  pipeSpawnCounter--;
  if (pipeSpawnCounter <= 0) {
    spawnPipe();
    pipeSpawnCounter = 122;
  }

  for (let i = pipes.length - 1; i >= 0; i--) {
    const p = pipes[i];
    p.x -= PIPE_SPEED;

    const hitTop = circleRectHit(bird.x, bird.y, bird.radius - 2, p.x, 0, p.width, p.topH);
    const hitBottom = circleRectHit(bird.x, bird.y, bird.radius - 2, p.x, p.bottomY, p.width, GROUND_Y - p.bottomY);

    if (hitTop || hitBottom) {
      triggerGameOver("You hit a festive pipe!");
      return;
    }

    if (!p.passed && p.x + p.width < bird.x) {
      p.passed = true;
      score++;
      scoreEl.textContent = String(score);
      if (score > bestScore) {
        bestScore = score;
        bestEl.textContent = String(bestScore);
      }
    }

    if (p.x + p.width < -30) {
      pipes.splice(i, 1);
    }
  }
}

function drawCloud(x, y, scale) {
  gctx.save();
  gctx.translate(x, y);
  gctx.scale(scale, scale);
  gctx.fillStyle = "rgba(255, 255, 255, 0.9)";
  gctx.beginPath();
  gctx.arc(0, 0, 22, 0, Math.PI * 2);
  gctx.arc(20, -6, 26, 0, Math.PI * 2);
  gctx.arc(44, 0, 20, 0, Math.PI * 2);
  gctx.fill();
  gctx.restore();
}

function drawMikeSantaHead() {
  gctx.save();
  gctx.translate(bird.x, bird.y);
  const angle = Math.max(-0.38, Math.min(0.75, bird.vy * 0.11));
  gctx.rotate(angle);

  gctx.strokeStyle = "#24211b";
  gctx.lineWidth = 2.4;

  // Little monster horns peeking out
  gctx.fillStyle = "#e6dfb8";
  gctx.beginPath();
  gctx.moveTo(-11, -13);
  gctx.lineTo(-16, -24);
  gctx.lineTo(-5, -17);
  gctx.closePath();
  gctx.fill();
  gctx.stroke();

  gctx.beginPath();
  gctx.moveTo(8, -14);
  gctx.lineTo(13, -24);
  gctx.lineTo(14, -13);
  gctx.closePath();
  gctx.fill();
  gctx.stroke();

  // Mike Wazowski lime-green head
  const headGrad = gctx.createRadialGradient(-5, -6, 3, 0, 0, bird.radius + 2);
  headGrad.addColorStop(0, "#b8f252");
  headGrad.addColorStop(0.7, "#82d62b");
  headGrad.addColorStop(1, "#5ca619");
  gctx.fillStyle = headGrad;
  gctx.beginPath();
  gctx.arc(0, 0, bird.radius, 0, Math.PI * 2);
  gctx.fill();
  gctx.stroke();

  // Big signature single eye
  gctx.fillStyle = "#ffffff";
  gctx.beginPath();
  gctx.arc(3, -3, 9.2, 0, Math.PI * 2);
  gctx.fill();
  gctx.stroke();

  // Blue/aqua iris
  gctx.fillStyle = "#22b8cf";
  gctx.beginPath();
  gctx.arc(4.8, -3, 5.2, 0, Math.PI * 2);
  gctx.fill();

  // Pupil + highlight
  gctx.fillStyle = "#1b1e24";
  gctx.beginPath();
  gctx.arc(5.4, -3, 2.5, 0, Math.PI * 2);
  gctx.fill();

  gctx.fillStyle = "#ffffff";
  gctx.beginPath();
  gctx.arc(3.4, -5.2, 1.5, 0, Math.PI * 2);
  gctx.fill();

  // Wide friendly grin + little teeth
  gctx.fillStyle = "#3b1d14";
  gctx.beginPath();
  gctx.moveTo(-8, 8);
  gctx.quadraticCurveTo(4, 16, 15, 7);
  gctx.quadraticCurveTo(4, 11, -8, 8);
  gctx.closePath();
  gctx.fill();
  gctx.stroke();

  gctx.fillStyle = "#ffffff";
  gctx.beginPath();
  gctx.moveTo(-3, 9.5);
  gctx.lineTo(-1, 12.2);
  gctx.lineTo(1.5, 9.8);
  gctx.closePath();
  gctx.fill();

  gctx.beginPath();
  gctx.moveTo(6, 9.8);
  gctx.lineTo(8.2, 12.2);
  gctx.lineTo(10.5, 8.8);
  gctx.closePath();
  gctx.fill();

  // Festive Santa hat perched on top-left of head
  gctx.save();
  gctx.translate(-3, -15);
  gctx.rotate(-0.22);

  gctx.fillStyle = "#d62828";
  gctx.beginPath();
  gctx.moveTo(-14, 2);
  gctx.quadraticCurveTo(-4, -18, 16, -7);
  gctx.lineTo(11, 2);
  gctx.closePath();
  gctx.fill();
  gctx.stroke();

  gctx.fillStyle = "#ffffff";
  gctx.beginPath();
  gctx.arc(17, -7, 4.6, 0, Math.PI * 2);
  gctx.fill();
  gctx.stroke();

  gctx.fillStyle = "#ffffff";
  gctx.beginPath();
  gctx.roundRect(-16, 0, 29, 6.5, 3);
  gctx.fill();
  gctx.stroke();
  gctx.restore();

  // Little flapping green arm/wing on the back side
  const flap = Math.sin(bird.wingPhase) * 5;
  gctx.fillStyle = "#82d62b";
  gctx.beginPath();
  gctx.ellipse(-13, 3 + flap * 0.45, 7.5, 4.8, -0.35, 0, Math.PI * 2);
  gctx.fill();
  gctx.stroke();

  gctx.restore();
}

function drawGame() {
  const skyGrad = gctx.createLinearGradient(0, 0, 0, GROUND_Y);
  skyGrad.addColorStop(0, "#3b9ca8");
  skyGrad.addColorStop(1, "#c4f1f5");
  gctx.fillStyle = skyGrad;
  gctx.fillRect(0, 0, W, GROUND_Y);

  for (const c of clouds) {
    const cx = (((c.x - bgOffset * 0.45) % (W + 140)) + (W + 140)) % (W + 140) - 70;
    drawCloud(cx, c.y, c.scale);
  }

  gctx.fillStyle = "#9ad49b";
  for (let x = -bgOffset; x < W + 80; x += 80) {
    gctx.beginPath();
    gctx.arc(x + 20, GROUND_Y, 34, Math.PI, 0);
    gctx.arc(x + 56, GROUND_Y, 26, Math.PI, 0);
    gctx.fill();
  }

  gctx.fillStyle = "rgba(255, 255, 255, 0.85)";
  for (const s of snowflakes) {
    gctx.beginPath();
    gctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
    gctx.fill();
  }

  if (state === "playing" && bird.hasVoice) {
    gctx.save();
    gctx.setLineDash([5, 5]);
    gctx.strokeStyle = "rgba(255, 255, 255, 0.65)";
    gctx.lineWidth = 1.5;
    gctx.beginPath();
    gctx.moveTo(bird.x, bird.targetY);
    gctx.lineTo(W, bird.targetY);
    gctx.stroke();
    gctx.restore();
  }

  for (const p of pipes) {
    const lipH = 24;
    const lipOverhang = 5;

    const pipeGrad = gctx.createLinearGradient(p.x, 0, p.x + p.width, 0);
    pipeGrad.addColorStop(0, "#477a1c");
    pipeGrad.addColorStop(0.35, "#8fd649");
    pipeGrad.addColorStop(1, "#376113");
    gctx.fillStyle = pipeGrad;
    gctx.strokeStyle = "#24211b";
    gctx.lineWidth = 2.5;

    const topBodyH = Math.max(0, p.topH - lipH);
    gctx.fillRect(p.x, 0, p.width, topBodyH);
    gctx.strokeRect(p.x, -2, p.width, topBodyH + 2);
    gctx.fillRect(p.x - lipOverhang, topBodyH, p.width + lipOverhang * 2, lipH);
    gctx.strokeRect(p.x - lipOverhang, topBodyH, p.width + lipOverhang * 2, lipH);

    gctx.fillStyle = "#ffffff";
    gctx.fillRect(p.x - lipOverhang + 2, topBodyH + lipH - 6, p.width + lipOverhang * 2 - 4, 5);

    gctx.fillStyle = pipeGrad;
    const botBodyY = p.bottomY + lipH;
    const botBodyH = Math.max(0, GROUND_Y - botBodyY);
    gctx.fillRect(p.x, botBodyY, p.width, botBodyH);
    gctx.strokeRect(p.x, botBodyY, p.width, botBodyH + 2);
    gctx.fillRect(p.x - lipOverhang, p.bottomY, p.width + lipOverhang * 2, lipH);
    gctx.strokeRect(p.x - lipOverhang, p.bottomY, p.width + lipOverhang * 2, lipH);

    gctx.fillStyle = "#ffffff";
    gctx.fillRect(p.x - lipOverhang + 2, p.bottomY + 1, p.width + lipOverhang * 2 - 4, 6);
  }

  gctx.fillStyle = "#dfd79e";
  gctx.fillRect(0, GROUND_Y, W, GROUND_H);

  gctx.fillStyle = "#5ea828";
  gctx.fillRect(0, GROUND_Y, W, 18);

  gctx.save();
  gctx.beginPath();
  gctx.rect(0, GROUND_Y, W, 18);
  gctx.clip();
  for (let gx = -36 - groundOffset; gx < W + 36; gx += 36) {
    gctx.fillStyle = "#9ce659";
    gctx.beginPath();
    gctx.moveTo(gx, GROUND_Y + 18);
    gctx.lineTo(gx + 12, GROUND_Y);
    gctx.lineTo(gx + 22, GROUND_Y);
    gctx.lineTo(gx + 10, GROUND_Y + 18);
    gctx.closePath();
    gctx.fill();

    gctx.fillStyle = "#d62828";
    gctx.beginPath();
    gctx.moveTo(gx + 22, GROUND_Y + 18);
    gctx.lineTo(gx + 27, GROUND_Y);
    gctx.lineTo(gx + 31, GROUND_Y);
    gctx.lineTo(gx + 26, GROUND_Y + 18);
    gctx.closePath();
    gctx.fill();
  }
  gctx.restore();

  gctx.strokeStyle = "#24211b";
  gctx.lineWidth = 2.5;
  gctx.beginPath();
  gctx.moveTo(0, GROUND_Y);
  gctx.lineTo(W, GROUND_Y);
  gctx.moveTo(0, GROUND_Y + 18);
  gctx.lineTo(W, GROUND_Y + 18);
  gctx.stroke();

  drawMikeSantaHead();
}

function drawVisualizer() {
  const vw = vizCanvas.width;
  const vh = vizCanvas.height;
  vctx.clearRect(0, 0, vw, vh);

  vctx.strokeStyle = "rgba(36, 33, 27, 0.14)";
  vctx.lineWidth = 1;
  vctx.beginPath();
  vctx.moveTo(0, vh * 0.5);
  vctx.lineTo(vw, vh * 0.5);
  vctx.stroke();

  if (!micEnabled || !freqData) {
    vctx.fillStyle = "#24211b";
    vctx.font = "bold 12px 'Trebuchet MS', sans-serif";
    vctx.fillText("Enable microphone to see live frequency bars (or use W / S / Space).", 14, vh / 2 + 4);
    return;
  }

  const bars = 64;
  const step = Math.max(1, Math.floor(freqData.length / bars));
  const barW = vw / bars;

  for (let i = 0; i < bars; i++) {
    const norm = freqData[i * step] / 255;
    const h = Math.max(3, norm * (vh - 10));
    const x = i * barW;
    const y = vh - h;

    vctx.fillStyle = norm > 0.65 ? "#d62828" : norm > 0.3 ? "#f8d548" : "#74b816";
    vctx.fillRect(x + 1, y, Math.max(2, barW - 2), h);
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

window.addEventListener("keydown", (e) => {
  if (e.key === "ArrowUp" || e.key === "w" || e.key === "W") keys.up = true;
  if (e.key === "ArrowDown" || e.key === "s" || e.key === "S") keys.down = true;
  if (e.code === "Space" && state === "playing") {
    e.preventDefault();
    bird.hasVoice = true;
    bird.holdFrames = VOLUME_HOLD_FRAMES;
    bird.targetY = Math.max(58, bird.y - 42);
  }
});

window.addEventListener("keyup", (e) => {
  if (e.key === "ArrowUp" || e.key === "w" || e.key === "W") keys.up = false;
  if (e.key === "ArrowDown" || e.key === "s" || e.key === "S") keys.down = false;
});

loop();