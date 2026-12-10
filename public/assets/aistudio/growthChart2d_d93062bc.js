// High-DPI HTML5 2D Canvas Corporate/Fintech Growth Chart Motion Graphic
// Zero text, zero letters, zero numbers, zero logos, zero humans.

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

const easeOutCubic = (x) => 1 - Math.pow(1 - clamp01(x), 3);
const easeOutQuart = (x) => 1 - Math.pow(1 - clamp01(x), 4);
const easeInOutCubic = (x) => {
  const t = clamp01(x);
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
};

function catmullRomPoint(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x:
      0.5 *
      (2 * p1.x +
        (-p0.x + p2.x) * t +
        (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
        (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
    y:
      0.5 *
      (2 * p1.y +
        (-p0.y + p2.y) * t +
        (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
        (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3)
  };
}

function buildCurveLookup(controlPts, samplesPerSeg = 70) {
  const pts = [];
  const milestoneIndices = [];

  for (let i = 0; i < controlPts.length - 1; i++) {
    const p0 = controlPts[Math.max(0, i - 1)];
    const p1 = controlPts[i];
    const p2 = controlPts[i + 1];
    const p3 = controlPts[Math.min(controlPts.length - 1, i + 2)];

    if (i === 0) milestoneIndices.push(0);
    for (let s = 1; s <= samplesPerSeg; s++) {
      pts.push(catmullRomPoint(p0, p1, p2, p3, s / samplesPerSeg));
      if (s === samplesPerSeg) {
        milestoneIndices.push(pts.length - 1);
      }
    }
  }
  pts.unshift(controlPts[0]);
  for (let m = 1; m < milestoneIndices.length; m++) {
    milestoneIndices[m] += 1;
  }

  const cumLen = [0];
  let totalLen = 0;
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i].x - pts[i - 1].x;
    const dy = pts[i].y - pts[i - 1].y;
    totalLen += Math.hypot(dx, dy);
    cumLen.push(totalLen);
  }

  const normalizedArc = cumLen.map((l) => (totalLen > 0 ? l / totalLen : 0));
  const milestoneU = milestoneIndices.map((idx) => normalizedArc[idx]);

  return { pts, normalizedArc, milestoneU, totalLen };
}

function sampleCurveAtU(lookup, u) {
  const target = clamp01(u);
  const { pts, normalizedArc } = lookup;
  let lo = 0;
  let hi = normalizedArc.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (normalizedArc[mid] <= target) lo = mid;
    else hi = mid;
  }
  const u0 = normalizedArc[lo];
  const u1 = normalizedArc[hi];
  const frac = u1 > u0 ? (target - u0) / (u1 - u0) : 0;
  const pA = pts[lo];
  const pB = pts[hi];
  const x = pA.x + (pB.x - pA.x) * frac;
  const y = pA.y + (pB.y - pA.y) * frac;

  const prev = pts[Math.max(0, lo - 2)];
  const next = pts[Math.min(pts.length - 1, hi + 2)];
  const angle = Math.atan2(next.y - prev.y, next.x - prev.x);

  return { x, y, angle, maxIndex: lo, partialPoint: { x, y } };
}

function drawRoundedTopBar(ctx, x, y, w, h, radius) {
  const r = Math.min(radius, w * 0.5, Math.max(0, h));
  ctx.beginPath();
  ctx.moveTo(x, y + h);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h);
  ctx.closePath();
}

export function createGrowthChart2DScene(width, height, ctx) {
  const scaleX = width / 1920;
  const scaleY = height / 1080;

  // Chart layout metrics in 1920x1080 reference space
  const chart = {
    left: 270,
    right: 1650,
    top: 185,
    bottom: 875
  };
  chart.width = chart.right - chart.left;
  chart.height = chart.bottom - chart.top;

  const barRatios = [0.24, 0.34, 0.43, 0.56, 0.72, 0.90];
  const barWidth = 122;
  const barCount = barRatios.length;
  const sidePad = 85;
  const usableW = chart.width - sidePad * 2;
  const stepX = (usableW - barWidth) / (barCount - 1);

  const bars = barRatios.map((ratio, i) => {
    const x = chart.left + sidePad + i * stepX;
    const targetH = ratio * chart.height;
    const topY = chart.bottom - targetH;
    return {
      x,
      cx: x + barWidth * 0.5,
      w: barWidth,
      targetH,
      topY,
      startSec: 0.8 + i * 0.28,
      durSec: 1.0 // last bar ends at 0.8 + 5*0.28 + 1.0 = 3.20s
    };
  });

  // Control points for golden trend curve: rises gracefully above the 6 bar peaks + final arrow tip
  const peakPts = bars.map((b) => ({ x: b.cx, y: b.topY - 54 }));
  const arrowTipPt = { x: chart.right - 34, y: chart.top + 8 };
  const controlPts = [
    { x: chart.left + 28, y: peakPts[0].y + 52 },
    ...peakPts,
    arrowTipPt
  ];
  const curveLookup = buildCurveLookup(controlPts, 72);
  // Indices 1..6 correspond to the 6 bar peak milestone dots
  const milestonePoints = peakPts.map((pt, idx) => ({
    x: pt.x,
    y: pt.y,
    uThreshold: curveLookup.milestoneU[idx + 1]
  }));

  function renderFrame(frameIndex, totalFrames) {
    const fps = 30;
    const tSec = frameIndex / fps;

    ctx.save();
    ctx.scale(scaleX, scaleY);

    // 1. Deep Slate-Navy Corporate Studio Background
    const bgGrad = ctx.createRadialGradient(960, 500, 120, 960, 540, 1180);
    bgGrad.addColorStop(0, '#10203d');
    bgGrad.addColorStop(0.55, '#0a1428');
    bgGrad.addColorStop(1, '#050b17');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, 1920, 1080);

    // Subtle geometric architectural micro-dot grid
    ctx.fillStyle = 'rgba(130, 175, 225, 0.055)';
    for (let gx = 60; gx <= 1860; gx += 60) {
      for (let gy = 60; gy <= 1020; gy += 60) {
        ctx.fillRect(gx - 1, gy - 1, 2, 2);
      }
    }

    // Subtle ambient emerald-teal aura behind rising bars
    const auraStrength = easeOutCubic((tSec - 0.8) / 2.6);
    if (auraStrength > 0.001) {
      const aura = ctx.createRadialGradient(1120, 620, 40, 1120, 620, 620);
      aura.addColorStop(0, `rgba(20, 184, 166, ${0.12 * auraStrength})`);
      aura.addColorStop(0.6, `rgba(14, 116, 144, ${0.05 * auraStrength})`);
      aura.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = aura;
      ctx.fillRect(200, 100, 1520, 900);
    }

    // Subtle dark glass presentation frame
    const frameFade = easeOutCubic(tSec / 0.75);
    ctx.save();
    ctx.globalAlpha = frameFade;
    ctx.fillStyle = 'rgba(8, 17, 34, 0.42)';
    ctx.strokeStyle = 'rgba(148, 188, 232, 0.11)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(185, 115, 1550, 845, 22);
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // 2. Horizontal & Vertical Grid Lines + Clean Axes (0.0s - 1.0s)
    const hGridCount = 5;
    for (let i = 1; i <= hGridCount; i++) {
      const p = easeOutQuart((tSec - i * 0.07) / 0.58);
      if (p <= 0) continue;
      const y = chart.bottom - (i / hGridCount) * chart.height;
      ctx.strokeStyle = 'rgba(148, 188, 232, 0.10)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(chart.left, y);
      ctx.lineTo(chart.left + chart.width * p, y);
      ctx.stroke();
    }

    for (let i = 0; i < bars.length; i++) {
      const p = easeOutQuart((tSec - 0.1 - i * 0.06) / 0.55);
      if (p <= 0) continue;
      ctx.strokeStyle = 'rgba(148, 188, 232, 0.065)';
      ctx.lineWidth = 1.0;
      ctx.beginPath();
      ctx.moveTo(bars[i].cx, chart.bottom);
      ctx.lineTo(bars[i].cx, chart.bottom - chart.height * p);
      ctx.stroke();
    }

    const axisP = easeOutQuart(tSec / 0.85);
    if (axisP > 0) {
      ctx.strokeStyle = 'rgba(195, 220, 248, 0.48)';
      ctx.lineWidth = 2.5;
      ctx.lineCap = 'round';

      // Vertical axis
      ctx.beginPath();
      ctx.moveTo(chart.left, chart.bottom);
      ctx.lineTo(chart.left, chart.bottom - chart.height * axisP);
      ctx.stroke();

      // Horizontal baseline
      ctx.beginPath();
      ctx.moveTo(chart.left, chart.bottom);
      ctx.lineTo(chart.left + chart.width * axisP, chart.bottom);
      ctx.stroke();

      // Minimal geometric tick marks on vertical axis (zero text/numbers)
      for (let i = 1; i <= hGridCount; i++) {
        const tickThresh = i / hGridCount;
        if (axisP > tickThresh * 0.85) {
          const tickFade = clamp01((axisP - tickThresh * 0.85) / 0.15);
          const y = chart.bottom - tickThresh * chart.height;
          ctx.strokeStyle = `rgba(195, 220, 248, ${0.42 * tickFade})`;
          ctx.lineWidth = 2.0;
          ctx.beginPath();
          ctx.moveTo(chart.left - 10, y);
          ctx.lineTo(chart.left, y);
          ctx.stroke();
        }
      }
    }

    // 3. Six Sleek Rounded-Top Teal-to-Emerald Gradient Bars (0.8s - 3.2s)
    const endShimmer = tSec > 4.5 ? 0.5 + 0.5 * Math.sin(((tSec - 4.5) / 1.5) * Math.PI * 2) : 0;

    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      const prog = easeOutQuart((tSec - b.startSec) / b.durSec);
      if (prog <= 0.001) continue;

      const curH = b.targetH * prog;
      const curY = chart.bottom - curH;
      const cornerR = Math.min(14, curH * 0.5);

      ctx.save();
      // Subtle soft drop shadow
      ctx.shadowColor = 'rgba(4, 12, 26, 0.55)';
      ctx.shadowBlur = 22;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 8;

      const barGrad = ctx.createLinearGradient(0, curY, 0, chart.bottom);
      barGrad.addColorStop(0, '#36f1b4');
      barGrad.addColorStop(0.28, '#10b99e');
      barGrad.addColorStop(1, '#064663');
      ctx.fillStyle = barGrad;

      drawRoundedTopBar(ctx, b.x, curY, b.w, curH, cornerR);
      ctx.fill();
      ctx.restore();

      // Subtle glass bevel highlight on left & top edge of bar
      ctx.save();
      drawRoundedTopBar(ctx, b.x, curY, b.w, curH, cornerR);
      ctx.clip();

      const sideShine = ctx.createLinearGradient(b.x, 0, b.x + 28, 0);
      sideShine.addColorStop(0, 'rgba(255, 255, 255, 0.16)');
      sideShine.addColorStop(1, 'rgba(255, 255, 255, 0.0)');
      ctx.fillStyle = sideShine;
      ctx.fillRect(b.x, curY, 28, curH);

      // Crisp top highlight cap
      const capHeight = Math.min(6, curH);
      const capAlpha = 0.78 + 0.16 * endShimmer;
      ctx.fillStyle = `rgba(176, 255, 232, ${capAlpha})`;
      ctx.fillRect(b.x, curY, b.w, capHeight);
      ctx.restore();

      // Subtle floor reflection below baseline
      ctx.save();
      ctx.beginPath();
      ctx.rect(b.x - 4, chart.bottom + 2, b.w + 8, 44);
      ctx.clip();
      const reflGrad = ctx.createLinearGradient(0, chart.bottom + 2, 0, chart.bottom + 44);
      reflGrad.addColorStop(0, 'rgba(20, 184, 166, 0.14)');
      reflGrad.addColorStop(1, 'rgba(20, 184, 166, 0.0)');
      ctx.fillStyle = reflGrad;
      ctx.fillRect(b.x, chart.bottom + 2, b.w, 42);
      ctx.restore();
    }

    // Re-crisp baseline on top of bar bottoms
    if (axisP > 0) {
      ctx.strokeStyle = 'rgba(210, 232, 255, 0.55)';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(chart.left, chart.bottom);
      ctx.lineTo(chart.left + chart.width * axisP, chart.bottom);
      ctx.stroke();
    }

    // 4. Luminous Golden-Amber Trend Line, Under-Curve Glow, Milestones & Arrowhead (2.2s - 4.5s)
    const curveU = easeInOutCubic((tSec - 2.2) / 2.3);
    if (curveU > 0.002) {
      const sample = sampleCurveAtU(curveLookup, curveU);
      const { pts } = curveLookup;

      // Build active polyline points up to sample.partialPoint
      const activePts = pts.slice(0, sample.maxIndex + 1);
      activePts.push(sample.partialPoint);

      // Soft translucent golden-amber glow under the drawn curve
      if (activePts.length >= 2) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(activePts[0].x, chart.bottom);
        for (let i = 0; i < activePts.length; i++) {
          ctx.lineTo(activePts[i].x, activePts[i].y);
        }
        ctx.lineTo(sample.x, chart.bottom);
        ctx.closePath();

        const underGrad = ctx.createLinearGradient(0, chart.top, 0, chart.bottom);
        underGrad.addColorStop(0, 'rgba(251, 191, 36, 0.19)');
        underGrad.addColorStop(0.55, 'rgba(245, 158, 11, 0.06)');
        underGrad.addColorStop(1, 'rgba(245, 158, 11, 0.0)');
        ctx.fillStyle = underGrad;
        ctx.fill();
        ctx.restore();
      }

      // 3-pass glowing golden-amber curve stroke
      const strokeActiveCurve = () => {
        ctx.beginPath();
        ctx.moveTo(activePts[0].x, activePts[0].y);
        for (let i = 1; i < activePts.length; i++) {
          ctx.lineTo(activePts[i].x, activePts[i].y);
        }
      };

      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      // Pass 1: wide outer bloom
      strokeActiveCurve();
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.24)';
      ctx.lineWidth = 18;
      ctx.stroke();

      // Pass 2: warm amber mid glow
      strokeActiveCurve();
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.55)';
      ctx.lineWidth = 9;
      ctx.stroke();

      // Pass 3: crisp luminous golden core
      const lineGrad = ctx.createLinearGradient(controlPts[0].x, 0, arrowTipPt.x, 0);
      lineGrad.addColorStop(0, '#f59e0b');
      lineGrad.addColorStop(0.55, '#ffd166');
      lineGrad.addColorStop(1, '#fff3c4');
      strokeActiveCurve();
      ctx.strokeStyle = lineGrad;
      ctx.lineWidth = 4.5;
      ctx.stroke();
      ctx.restore();

      // 4b. Traveling shimmer pulse along the golden curve during 4.5s - 6.0s
      if (tSec > 4.55 && tSec < 5.95) {
        const shimmerU = easeInOutCubic((tSec - 4.55) / 1.25);
        const sPt = sampleCurveAtU(curveLookup, shimmerU);
        const shimmerGlow = ctx.createRadialGradient(sPt.x, sPt.y, 0, sPt.x, sPt.y, 34);
        shimmerGlow.addColorStop(0, 'rgba(255, 250, 224, 0.92)');
        shimmerGlow.addColorStop(0.35, 'rgba(255, 209, 102, 0.45)');
        shimmerGlow.addColorStop(1, 'rgba(245, 158, 11, 0.0)');
        ctx.fillStyle = shimmerGlow;
        ctx.beginPath();
        ctx.arc(sPt.x, sPt.y, 34, 0, Math.PI * 2);
        ctx.fill();
      }

      // 4c. Crisp glowing circular milestone dots as curve passes each peak
      for (let i = 0; i < milestonePoints.length; i++) {
        const mp = milestonePoints[i];
        if (curveU < mp.uThreshold) continue;

        const since = clamp01((curveU - mp.uThreshold) / 0.08);
        const pop = easeOutCubic(since);
        const isFinalPeak = i === milestonePoints.length - 1;
        const finalPulse = isFinalPeak && tSec > 4.5 ? 1 + 0.14 * Math.sin(((tSec - 4.5) / 1.5) * Math.PI * 2) : 1;

        // Soft expanding milestone ring right when passed
        if (since < 1.0) {
          ctx.strokeStyle = `rgba(255, 224, 130, ${(1 - since) * 0.72})`;
          ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.arc(mp.x, mp.y, 12 + since * 26, 0, Math.PI * 2);
          ctx.stroke();
        }

        // Outer radial glow
        const haloR = (isFinalPeak ? 32 : 24) * pop * finalPulse;
        const halo = ctx.createRadialGradient(mp.x, mp.y, 0, mp.x, mp.y, haloR);
        halo.addColorStop(0, 'rgba(255, 228, 148, 0.85)');
        halo.addColorStop(0.45, 'rgba(245, 158, 11, 0.35)');
        halo.addColorStop(1, 'rgba(245, 158, 11, 0.0)');
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(mp.x, mp.y, haloR, 0, Math.PI * 2);
        ctx.fill();

        // Dark slate collar + luminous gold-white dot core
        ctx.fillStyle = '#091426';
        ctx.beginPath();
        ctx.arc(mp.x, mp.y, 9.5 * pop, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = '#ffd166';
        ctx.lineWidth = 3.0;
        ctx.beginPath();
        ctx.arc(mp.x, mp.y, 9.5 * pop, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = '#fff9e6';
        ctx.beginPath();
        ctx.arc(mp.x, mp.y, 4.6 * pop, 0, Math.PI * 2);
        ctx.fill();
      }

      // 4d. Crisp Golden Arrowhead at live curve tip + final ambient aura pulse (4.5s - 6.0s)
      const arrowScale = clamp01(curveU / 0.06);
      const endPulse = tSec > 4.5 ? 0.5 + 0.5 * Math.sin(((tSec - 4.5) / 1.5) * Math.PI * 2) : 0;

      if (tSec > 4.4) {
        const tipFade = clamp01((tSec - 4.4) / 0.3);
        const auraR = 46 + endPulse * 14;
        const tipGlow = ctx.createRadialGradient(sample.x, sample.y, 0, sample.x, sample.y, auraR);
        tipGlow.addColorStop(0, `rgba(255, 240, 185, ${(0.55 + 0.25 * endPulse) * tipFade})`);
        tipGlow.addColorStop(0.45, `rgba(251, 191, 36, ${(0.28 + 0.14 * endPulse) * tipFade})`);
        tipGlow.addColorStop(1, 'rgba(245, 158, 11, 0.0)');
        ctx.fillStyle = tipGlow;
        ctx.beginPath();
        ctx.arc(sample.x, sample.y, auraR, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.save();
      ctx.translate(sample.x, sample.y);
      ctx.rotate(sample.angle);
      const s = 1.05 * arrowScale * (1 + endPulse * 0.06);
      ctx.scale(s, s);

      ctx.shadowColor = 'rgba(255, 209, 102, 0.85)';
      ctx.shadowBlur = 16 + endPulse * 10;

      ctx.fillStyle = '#fff5cf';
      ctx.beginPath();
      ctx.moveTo(15, 0);
      ctx.lineTo(-11, -11);
      ctx.lineTo(-5, 0);
      ctx.lineTo(-11, 11);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();
  }

  return {
    mode: '2d',
    renderFrame,
    dispose() {}
  };
}
