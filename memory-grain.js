// ── Memory Grain a520 エフェクトエンジン
// Polaroid a520（2002年発売想定・CCD/初期デジカメ）の「不完全さ」を再現する8パラメータ（01-05 基本 / 06-08 光の癖）:
// 01 MEMORY COLOR  → CCDの暖色系シフト。青緑は鮮やかに、赤は柔らかく深く
// 02 BLOOM         → ハイライトが白飛びせず、じわっと光に溶ける
// 03 SOFT EDGE     → 解像感はあるが強調しない、MTF的な柔らかい境界遷移
// 04 GRAIN         → CCD特有のノイズ。欠点ではなく記憶の質感
// 05 COMPRESS      → ダイナミックレンジ圧縮。ハイライト/シャドウを持ち上げて印象派的なトーンに
// 06 HAZE          → 黒浮き＋暖色のヴェール。空気ごと霞んだ記憶
// 07 VIGNETTE      → 四隅が落ちる周辺減光
// 08 LIGHT LEAK    → 画像の端からにじむ暖色の光漏れ（UNSTABLE時は出る辺が変わる）
// (2段階プレビュー処理・ノイズ関数・iOS保存はClair de Lune / Structural Driftの既存資産を移植)

const dropZone = document.getElementById('dropZone');
const fileInput = document.getElementById('fileInput');
const outputCanvas = document.getElementById('outputCanvas');
const canvasBadge = document.getElementById('canvasBadge');
const ctx = outputCanvas.getContext('2d');

const memoryColorSlider = document.getElementById('memoryColor');
const bloomSlider = document.getElementById('bloom');
const softEdgeSlider = document.getElementById('softEdge');
const grainSlider = document.getElementById('grain');
const compressSlider = document.getElementById('compress');
const hazeSlider = document.getElementById('haze');
const vignetteSlider = document.getElementById('vignette');
const leakSlider = document.getElementById('leak');
const monochromeCheckbox = document.getElementById('monochrome');
const unstableCheckbox = document.getElementById('unstable');
const isoBtns = document.querySelectorAll('.iso-btn');

const memoryColorVal = document.getElementById('memoryColorVal');
const bloomVal = document.getElementById('bloomVal');
const softEdgeVal = document.getElementById('softEdgeVal');
const grainVal = document.getElementById('grainVal');
const compressVal = document.getElementById('compressVal');
const hazeVal = document.getElementById('hazeVal');
const vignetteVal = document.getElementById('vignetteVal');
const leakVal = document.getElementById('leakVal');

const downloadBtn = document.getElementById('downloadBtn');
const resetBtn = document.getElementById('resetBtn');
const presetBtns = document.querySelectorAll('.profile-btn');
const themeBtns = document.querySelectorAll('.theme-btn');

let originalImage = null;
let originalImageData = null;

// ── ISO：GRAINの粒状感とUNSTABLEの暴れ幅（Predictability Meter）を両方動かす
const ISO_LEVELS = {
  100: { grainBoost: 1.0, variance: 0.15 }, // Stable
  200: { grainBoost: 1.4, variance: 0.35 }, // Sensitive
  400: { grainBoost: 1.9, variance: 0.65 }, // Unpredictable
  800: { grainBoost: 2.6, variance: 1.0  }, // Experimental
};
let currentISO = 100;
let applyGeneration = 0; // UNSTABLE用の「今回の当たり外れ」シード

// ── ファイル読み込み
dropZone.addEventListener('click', () => fileInput.click());
dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('drag-over'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');
  const file = e.dataTransfer.files[0];
  if (file && file.type.startsWith('image/')) loadFile(file);
});
fileInput.addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (file) loadFile(file);
});

function loadFile(file) {
  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      originalImage = img;
      setupCanvas(img);
      applyMemoryGrain();
      dropZone.style.display = 'none';
      canvasBadge.style.display = 'block';
      outputCanvas.style.display = 'block';
      downloadBtn.disabled = false;
      resetBtn.disabled = false;
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

let previewImageData = null; // ドラッグ中の軽量プレビュー用（縮小版）
let isDragging = false;

function setupCanvas(img) {
  const MAX_W = 1200;
  let w = img.width, h = img.height;
  if (w > MAX_W) { h = h * (MAX_W / w); w = MAX_W; }
  outputCanvas.width = w;
  outputCanvas.height = h;
  ctx.drawImage(img, 0, 0, w, h);
  originalImageData = ctx.getImageData(0, 0, w, h);

  // プレビュー用に縮小したImageDataも作っておく（ドラッグ中の高速処理用）
  const PREVIEW_MAX_W = 320;
  const pScale = Math.min(1, PREVIEW_MAX_W / w);
  const pw = Math.max(1, Math.round(w * pScale));
  const ph = Math.max(1, Math.round(h * pScale));
  const pCanvas = document.createElement('canvas');
  pCanvas.width = pw; pCanvas.height = ph;
  const pCtx = pCanvas.getContext('2d');
  pCtx.drawImage(img, 0, 0, pw, ph);
  previewImageData = pCtx.getImageData(0, 0, pw, ph);
}

// スロットリング（重い処理の連続実行を防ぐ）
let driftRAF = null;
function requestApply() {
  if (driftRAF) cancelAnimationFrame(driftRAF);
  driftRAF = requestAnimationFrame(() => {
    applyMemoryGrain(isDragging);
    driftRAF = null;
  });
}

// ── 決定論的な擬似ランダム（Clair de Luneより移植：GRAINのノイズ生成に使用）
function pseudoRandom(seed) {
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}
function pseudoRandom2D(x, y) {
  const v = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  return v - Math.floor(v);
}
function smoothNoise2D(x, y, scale) {
  const sx = x / scale, sy = y / scale;
  const x0 = Math.floor(sx), y0 = Math.floor(sy);
  const fx = sx - x0, fy = sy - y0;
  const v00 = pseudoRandom2D(x0, y0);
  const v10 = pseudoRandom2D(x0+1, y0);
  const v01 = pseudoRandom2D(x0, y0+1);
  const v11 = pseudoRandom2D(x0+1, y0+1);
  const sfx = fx*fx*(3-2*fx);
  const sfy = fy*fy*(3-2*fy);
  const top = v00 + (v10 - v00) * sfx;
  const bottom = v01 + (v11 - v01) * sfx;
  return top + (bottom - top) * sfy;
}
function cloudNoise(x, y) {
  return smoothNoise2D(x, y, 180) * 0.5
       + smoothNoise2D(x + 1000, y + 1000, 80) * 0.3
       + smoothNoise2D(x + 2000, y + 2000, 35) * 0.2;
}

function smoothstep(e0, e1, x) {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

// ── 軽いローパス（1-2-1フィルタ・浮動小数点配列用）：GRAINの粒を「砂」から「ふわっとした濁り」へ
function blur121(arr, w, h) {
  const tmp = new Float32Array(arr.length);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const xl = x > 0 ? x - 1 : 0, xr = x < w - 1 ? x + 1 : w - 1;
      tmp[row + x] = (arr[row + xl] + 2 * arr[row + x] + arr[row + xr]) * 0.25;
    }
  }
  for (let y = 0; y < h; y++) {
    const yu = (y > 0 ? y - 1 : 0) * w, yd = (y < h - 1 ? y + 1 : h - 1) * w, row = y * w;
    for (let x = 0; x < w; x++) {
      arr[row + x] = (tmp[yu + x] + 2 * tmp[row + x] + tmp[yd + x]) * 0.25;
    }
  }
  return arr;
}

// ── 簡易ボックスブラー（SOFT EDGE / BLOOMのベース処理）
function boxBlur(data, w, h, radius) {
  if (radius < 1) return data;
  const out = new Uint8ClampedArray(data.length);
  const r = Math.max(1, Math.round(radius));

  const temp = new Float32Array(data.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sr=0, sg=0, sb=0, sa=0, count=0;
      for (let dx = -r; dx <= r; dx++) {
        const sx = x + dx;
        if (sx < 0 || sx >= w) continue;
        const i = (y*w+sx)*4;
        sr += data[i]; sg += data[i+1]; sb += data[i+2]; sa += data[i+3];
        count++;
      }
      const oi = (y*w+x)*4;
      temp[oi] = sr/count; temp[oi+1] = sg/count; temp[oi+2] = sb/count; temp[oi+3] = sa/count;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let sr=0, sg=0, sb=0, sa=0, count=0;
      for (let dy = -r; dy <= r; dy++) {
        const sy = y + dy;
        if (sy < 0 || sy >= h) continue;
        const i = (sy*w+x)*4;
        sr += temp[i]; sg += temp[i+1]; sb += temp[i+2]; sa += temp[i+3];
        count++;
      }
      const oi = (y*w+x)*4;
      out[oi] = sr/count; out[oi+1] = sg/count; out[oi+2] = sb/count; out[oi+3] = sa/count;
    }
  }
  return out;
}

// 高解像度書き出し用の高速ボックスブラー。
// boxBlurと同じ結果（窓が画像の外にはみ出す端では、範囲内の画素だけで平均する）を、
// スライディングウィンドウで計算する。半径が大きくなっても処理時間がほとんど増えない。
function boxBlurFast(data, w, h, radius) {
  if (radius < 1) return data;
  const r = Math.max(1, Math.round(radius));
  const out = new Uint8ClampedArray(data.length);
  const temp = new Float32Array(data.length);

  // 横方向
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    let sr=0, sg=0, sb=0, sa=0;
    const hi0 = Math.min(w - 1, r);
    for (let sx = 0; sx <= hi0; sx++) {
      const i = row + sx*4;
      sr += data[i]; sg += data[i+1]; sb += data[i+2]; sa += data[i+3];
    }
    for (let x = 0; x < w; x++) {
      const count = Math.min(w - 1, x + r) - Math.max(0, x - r) + 1;
      const oi = row + x*4;
      temp[oi] = sr/count; temp[oi+1] = sg/count; temp[oi+2] = sb/count; temp[oi+3] = sa/count;
      const addX = x + r + 1, remX = x - r;
      if (addX < w) { const i = row + addX*4; sr += data[i]; sg += data[i+1]; sb += data[i+2]; sa += data[i+3]; }
      if (remX >= 0) { const i = row + remX*4; sr -= data[i]; sg -= data[i+1]; sb -= data[i+2]; sa -= data[i+3]; }
    }
  }
  // 縦方向
  for (let x = 0; x < w; x++) {
    let sr=0, sg=0, sb=0, sa=0;
    const hi0 = Math.min(h - 1, r);
    for (let sy = 0; sy <= hi0; sy++) {
      const i = (sy*w+x)*4;
      sr += temp[i]; sg += temp[i+1]; sb += temp[i+2]; sa += temp[i+3];
    }
    for (let y = 0; y < h; y++) {
      const count = Math.min(h - 1, y + r) - Math.max(0, y - r) + 1;
      const oi = (y*w+x)*4;
      out[oi] = sr/count; out[oi+1] = sg/count; out[oi+2] = sb/count; out[oi+3] = sa/count;
      const addY = y + r + 1, remY = y - r;
      if (addY < h) { const i = (addY*w+x)*4; sr += temp[i]; sg += temp[i+1]; sb += temp[i+2]; sa += temp[i+3]; }
      if (remY >= 0) { const i = (remY*w+x)*4; sr -= temp[i]; sg -= temp[i+1]; sb -= temp[i+2]; sa -= temp[i+3]; }
    }
  }
  return out;
}

// ── フィルター本体（解像度に依存しない関数）
// radiusScale：基準解像度（画面用キャンバス＝最大幅1200px）に対する横幅の比率。
//   プレビュー=約0.27／画面表示=1／高解像度書き出し=1より大きい値
//   1より大きい時だけ、ピクセル単位で決めている長さ（ぼかし・粒の大きさ）をこの比率に合わせる。
// ※ UNSTABLEの「今回のロール」(applyGeneration)はここでは更新しない（読むだけ）。
//    高解像度の書き出しでも、画面に出ているのと同じロールで描画するため。更新は applyMemoryGrain 側で行う。
function renderMemoryGrain(useData, radiusScale) {
  const w = useData.width;
  const h = useData.height;
  const px = Math.max(1, radiusScale);
  const blur = radiusScale > 1 ? boxBlurFast : boxBlur;

  let memoryColor = parseInt(memoryColorSlider.value) / 100;
  let bloom = parseInt(bloomSlider.value) / 100;
  let softEdge = parseInt(softEdgeSlider.value) / 100;
  let grain = parseInt(grainSlider.value) / 100;
  let compress = parseInt(compressSlider.value) / 100;
  const haze = parseInt(hazeSlider.value) / 100;
  const vignette = parseInt(vignetteSlider.value) / 100;
  let leak = parseInt(leakSlider.value) / 100;
  const mono = monochromeCheckbox.checked;
  const unstable = unstableCheckbox.checked;
  const isoInfo = ISO_LEVELS[currentISO] || ISO_LEVELS[100];

  // ── UNSTABLE：ISOが高いほど「今日は当たりか外れか分からない」揺らぎが大きくなる
  let exposureShift = 0;
  if (unstable) {
    const v = isoInfo.variance;
    const seed = applyGeneration * 13.7;
    memoryColor = Math.max(0, Math.min(1, memoryColor + (pseudoRandom(seed + 1) - 0.5) * v * 0.7));
    compress    = Math.max(0, Math.min(1, compress    + (pseudoRandom(seed + 2) - 0.5) * v * 0.7));
    // ブルームは裏技の「白飛び」を再現するため、プラス側に偏らせる（たまに大暴れする）
    bloom = Math.max(0, Math.min(1, bloom + Math.max(0, pseudoRandom(seed + 3) - 0.35) * v * 1.4));
    exposureShift = (pseudoRandom(seed + 4) - 0.5) * v * 90;
    // 光漏れは「今日は出る日」だけ顔を出す（出る辺も毎回変わる）
    leak  = Math.max(0, Math.min(1, leak  + Math.max(0, pseudoRandom(seed + 6) - 0.4) * v * 1.0));
  }

  const src = useData.data;
  let out = new Uint8ClampedArray(src.length);

  // ── STEP 1: MEMORY COLOR + COMPRESS + EXPOSURE（1パスの per-pixel 処理）
  // 過激化版：CCD色科学の効きを強め、ダイナミックレンジ圧縮も大胆に
  const blackPoint = compress * 70;
  const whitePoint = 255 - compress * 70;
  const range = Math.max(1, whitePoint - blackPoint);

  for (let i = 0; i < src.length; i += 4) {
    let r = src[i], g = src[i+1], b = src[i+2];
    const avg = (r + g + b) / 3;

    // CCD Color Science: 青緑を鮮やかに、赤を柔らかく深く（強化版）
    g = avg + (g - avg) * (1 + 1.2 * memoryColor);
    b = avg + (b - avg) * (1 + 0.9 * memoryColor);
    r = avg + (r - avg) * (1 - 0.6 * memoryColor);
    r = r * (1 - 0.35 * memoryColor);
    // 全体の暖色シフト（強化版）
    r += 30 * memoryColor;
    b -= 18 * memoryColor;

    // 露出のブレ（UNSTABLE時のみ）
    if (exposureShift !== 0) { r += exposureShift; g += exposureShift; b += exposureShift; }

    // ダイナミックレンジ圧縮（トーンカーブ・強化版）
    r = blackPoint + (Math.max(0, Math.min(255, r)) / 255) * range;
    g = blackPoint + (Math.max(0, Math.min(255, g)) / 255) * range;
    b = blackPoint + (Math.max(0, Math.min(255, b)) / 255) * range;

    out[i] = r; out[i+1] = g; out[i+2] = b; out[i+3] = src[i+3];
  }

  // ── STEP 2: SOFT EDGE（強化版：最大までかけると輪郭がかなり溶ける）
  if (softEdge > 0.01) {
    const blurRadius = softEdge * 8 * Math.max(radiusScale, 0.35);
    const blurred = blur(out, w, h, blurRadius);
    const mixed = new Uint8ClampedArray(out.length);
    const keepSharp = 1 - softEdge * 0.9;
    for (let i = 0; i < out.length; i += 4) {
      mixed[i]   = out[i]   * keepSharp + blurred[i]   * (1 - keepSharp);
      mixed[i+1] = out[i+1] * keepSharp + blurred[i+1] * (1 - keepSharp);
      mixed[i+2] = out[i+2] * keepSharp + blurred[i+2] * (1 - keepSharp);
      mixed[i+3] = out[i+3];
    }
    out = mixed;
  }

  // ── STEP 3: BLOOM（強化版：threshold自体が下がり、最大では画面全体が白飛びに向かう）
  if (bloom > 0.01) {
    const threshold = 210 - bloom * 160;
    const highlights = new Uint8ClampedArray(out.length);
    for (let i = 0; i < out.length; i += 4) {
      const lum = out[i]*0.299 + out[i+1]*0.587 + out[i+2]*0.114;
      const amt = Math.max(0, lum - threshold) / Math.max(1, 255 - threshold);
      highlights[i]   = out[i]   * amt;
      highlights[i+1] = out[i+1] * amt;
      highlights[i+2] = out[i+2] * amt;
      highlights[i+3] = 255;
    }
    const bloomRadius = 4 * px + bloom * 34 * Math.max(radiusScale, 0.35);
    const bloomed = blur(highlights, w, h, bloomRadius);
    const bloomStrength = Math.min(1, bloom * 1.15);
    for (let i = 0; i < out.length; i += 4) {
      out[i]   = 255 - (255 - out[i])   * (1 - (bloomed[i]/255)   * bloomStrength);
      out[i+1] = 255 - (255 - out[i+1]) * (1 - (bloomed[i+1]/255) * bloomStrength);
      out[i+2] = 255 - (255 - out[i+2]) * (1 - (bloomed[i+2]/255) * bloomStrength);
    }
  }

  // ── STEP 3b: LIGHT LEAK（画像の端からにじむ暖色の光。UNSTABLE時は出る辺が毎回変わる）
  if (leak > 0.01) {
    const side = unstable ? Math.floor(pseudoRandom(applyGeneration * 13.7 + 7) * 4) % 4 : 0; // 0左 1右 2上 3下
    const alongLen = (side < 2) ? h : w;
    const alongNoise = new Float32Array(alongLen + 1);
    for (let k = 0; k <= alongLen; k++) {
      alongNoise[k] = smoothNoise2D((k / alongLen) * 900 + side * 300, 77, 260);
    }
    const core = [255, 90, 40], outer = [255, 200, 120];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let u, idx;
        if (side === 0)      { u = x / w;       idx = y; }
        else if (side === 1) { u = 1 - x / w;   idx = y; }
        else if (side === 2) { u = y / h;       idx = x; }
        else                 { u = 1 - y / h;   idx = x; }
        const reach = 0.10 + 0.30 * alongNoise[idx];
        const t = u / reach;
        if (t >= 1) continue;
        const s = (1 - t) * (1 - t) * leak * 0.85;
        const i = (y*w+x)*4;
        const lr = (core[0] + (outer[0] - core[0]) * t) / 255;
        const lg = (core[1] + (outer[1] - core[1]) * t) / 255;
        const lb = (core[2] + (outer[2] - core[2]) * t) / 255;
        out[i]   = 255 - (255 - out[i])   * (1 - Math.min(1, s * lr));
        out[i+1] = 255 - (255 - out[i+1]) * (1 - Math.min(1, s * lg));
        out[i+2] = 255 - (255 - out[i+2]) * (1 - Math.min(1, s * lb));
      }
    }
  }

  // ── STEP 3c: HAZE（黒を持ち上げ、暖色のヴェールをかける。暗部ほど深く霞む）
  if (haze > 0.01) {
    const vr = 238, vg = 230, vb = 216;
    for (let i = 0; i < out.length; i += 4) {
      const lum = out[i]*0.299 + out[i+1]*0.587 + out[i+2]*0.114;
      const m = haze * 0.5 * (1 - (lum / 255) * 0.45);
      out[i]   = out[i]   * (1 - m) + vr * m;
      out[i+1] = out[i+1] * (1 - m) + vg * m;
      out[i+2] = out[i+2] * (1 - m) + vb * m;
    }
  }

  // ── STEP 3d: VIGNETTE（四隅が落ちる。粒子より前＝レンズ側の癖として掛ける）
  if (vignette > 0.01) {
    const vcx = w / 2, vcy = h / 2;
    for (let y = 0; y < h; y++) {
      const ny = (y - vcy) / vcy;
      for (let x = 0; x < w; x++) {
        const nx = (x - vcx) / vcx;
        const d = Math.sqrt(nx*nx + ny*ny) / 1.4142;
        const m = 1 - vignette * 0.8 * smoothstep(0.3, 1.0, d);
        const i = (y*w+x)*4;
        out[i] *= m; out[i+1] *= m; out[i+2] *= m;
      }
    }
  }

  // ── STEP 4: GRAIN（見直し版）
  // ・ノイズは軽くなじませて「砂粒」ではなく「ふわっとした濁り」に
  // ・色ノイズは数pxの塊にして、CCDの色むらっぽく
  // ・明るい部分では弱く、暗部〜中間調で強く（実機の傾向に合わせる）
  // ・ISOに応じた増幅（grainBoost）は従来どおり
  if (grain > 0.01) {
    const grainSeedOffset = 5000;
    const g2 = grain * isoInfo.grainBoost;
    let lumNoise;
    if (px > 1) {
      // 高解像度：基準解像度の格子でノイズを作って「なじませ」、双線形補間で引き伸ばす。
      // （画素ごとに独立のノイズを作ると、画面で見た時より粒が細かくなってしまうため）
      const gw = Math.ceil(w / px) + 1, gh = Math.ceil(h / px) + 1;
      const gridNoise = new Float32Array(gw * gh);
      for (let gy = 0; gy < gh; gy++) {
        for (let gx = 0; gx < gw; gx++) {
          gridNoise[gy*gw+gx] = (pseudoRandom2D(gx + grainSeedOffset, gy + grainSeedOffset) - 0.5) * 2;
        }
      }
      blur121(gridNoise, gw, gh);
      const xi0 = new Int32Array(w), xi1 = new Int32Array(w), xt = new Float32Array(w);
      for (let x = 0; x < w; x++) {
        const fx = Math.max(0, Math.min(gw - 1, (x + 0.5) / px - 0.5));
        const x0 = Math.floor(fx);
        xi0[x] = x0; xi1[x] = Math.min(gw - 1, x0 + 1); xt[x] = fx - x0;
      }
      lumNoise = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        const fy = Math.max(0, Math.min(gh - 1, (y + 0.5) / px - 0.5));
        const y0 = Math.floor(fy), y1 = Math.min(gh - 1, y0 + 1), ty = fy - y0;
        const r0 = y0 * gw, r1 = y1 * gw;
        for (let x = 0; x < w; x++) {
          const tx = xt[x];
          const top = gridNoise[r0 + xi0[x]] * (1 - tx) + gridNoise[r0 + xi1[x]] * tx;
          const bot = gridNoise[r1 + xi0[x]] * (1 - tx) + gridNoise[r1 + xi1[x]] * tx;
          lumNoise[y*w+x] = top * (1 - ty) + bot * ty;
        }
      }
      // 補間で粒のコントラストが少し落ちるので、画面表示と同じ強さに戻す
      let sg = 0, sl = 0;
      for (let k = 0; k < gridNoise.length; k++) sg += gridNoise[k] * gridNoise[k];
      for (let k = 0; k < lumNoise.length; k++) sl += lumNoise[k] * lumNoise[k];
      const gain = Math.sqrt((sg / gridNoise.length) / Math.max(1e-9, sl / lumNoise.length));
      for (let k = 0; k < lumNoise.length; k++) lumNoise[k] *= gain;
    } else {
      lumNoise = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          lumNoise[y*w+x] = (pseudoRandom2D(x + grainSeedOffset, y + grainSeedOffset) - 0.5) * 2;
        }
      }
      blur121(lumNoise, w, h); // なじませると振幅が落ちるので、下の係数で補正する
    }
    const LUM_AMP = 45 * 2.4;
    const CHROMA_AMP = 22;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = y*w+x, i = p*4;
        const lum = out[i]*0.299 + out[i+1]*0.587 + out[i+2]*0.114;
        const wgt = 1 - 0.8 * smoothstep(110, 235, lum);
        const ln = lumNoise[p] * g2 * LUM_AMP * wgt;
        const cn = (smoothNoise2D(x - grainSeedOffset, y + grainSeedOffset, 3 * px) - 0.5) * 2 * g2 * CHROMA_AMP * wgt;

        out[i]   = out[i]   + ln + cn;
        out[i+1] = out[i+1] + ln;
        out[i+2] = out[i+2] + ln - cn;
      }
    }
  }

  if (mono) {
    for (let i = 0; i < out.length; i += 4) {
      const gray = out[i]*0.299 + out[i+1]*0.587 + out[i+2]*0.114;
      out[i] = out[i+1] = out[i+2] = gray;
    }
  }

  return new ImageData(out, w, h);
}

function applyMemoryGrain(preview) {
  if (!originalImageData) return;

  const useData = (preview && previewImageData) ? previewImageData : originalImageData;
  const w = useData.width;
  const h = useData.height;
  const radiusScale = preview ? (w / outputCanvas.width) : 1;

  // フル解像度の本番描画のたびに「今回のロール」を更新する（UNSTABLE用）
  if (!preview) applyGeneration++;

  const resultData = renderMemoryGrain(useData, radiusScale);

  if (preview && previewImageData) {
    let tempCanvas = applyMemoryGrain._tempCanvas;
    if (!tempCanvas) {
      tempCanvas = document.createElement('canvas');
      applyMemoryGrain._tempCanvas = tempCanvas;
    }
    tempCanvas.width = w; tempCanvas.height = h;
    tempCanvas.getContext('2d').putImageData(resultData, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(tempCanvas, 0, 0, w, h, 0, 0, outputCanvas.width, outputCanvas.height);
  } else {
    ctx.putImageData(resultData, 0, 0);
  }
}

// ── UIイベント
const allSliders = [memoryColorSlider, bloomSlider, softEdgeSlider, grainSlider, compressSlider, hazeSlider, vignetteSlider, leakSlider];

allSliders.forEach(slider => {
  slider.addEventListener('pointerdown', () => { isDragging = true; });
  slider.addEventListener('touchstart', () => { isDragging = true; }, { passive: true });
});
function endDrag() {
  if (!isDragging) return;
  isDragging = false;
  requestApply();
}
allSliders.forEach(slider => {
  slider.addEventListener('pointerup', endDrag);
  slider.addEventListener('touchend', endDrag);
  slider.addEventListener('change', endDrag);
});
window.addEventListener('pointerup', () => { if (isDragging) endDrag(); });
window.addEventListener('touchend', () => { if (isDragging) endDrag(); });

memoryColorSlider.addEventListener('input', () => {
  memoryColorVal.textContent = memoryColorSlider.value + '%';
  clearPresetActive();
  requestApply();
});
bloomSlider.addEventListener('input', () => {
  bloomVal.textContent = bloomSlider.value + '%';
  clearPresetActive();
  requestApply();
});
softEdgeSlider.addEventListener('input', () => {
  softEdgeVal.textContent = softEdgeSlider.value + '%';
  clearPresetActive();
  requestApply();
});
grainSlider.addEventListener('input', () => {
  grainVal.textContent = grainSlider.value + '%';
  clearPresetActive();
  requestApply();
});
compressSlider.addEventListener('input', () => {
  compressVal.textContent = compressSlider.value + '%';
  clearPresetActive();
  requestApply();
});
hazeSlider.addEventListener('input', () => {
  hazeVal.textContent = hazeSlider.value + '%';
  clearPresetActive();
  requestApply();
});
vignetteSlider.addEventListener('input', () => {
  vignetteVal.textContent = vignetteSlider.value + '%';
  clearPresetActive();
  requestApply();
});
leakSlider.addEventListener('input', () => {
  leakVal.textContent = leakSlider.value + '%';
  clearPresetActive();
  requestApply();
});
monochromeCheckbox.addEventListener('change', () => applyMemoryGrain());

// ── ISO：粒状感とUNSTABLEの暴れ幅を決める
isoBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    currentISO = parseInt(btn.dataset.iso, 10);
    isoBtns.forEach(b => b.classList.toggle('active', b === btn));
    requestApply();
  });
});

// ── UNSTABLE：撮るたびに色味・露出・ブルームが揺らぐ気まぐれモード
unstableCheckbox.addEventListener('change', () => applyMemoryGrain());

// ── Camera Mood プリセット（過激化版）
const CAMERA_MOOD_PROFILES = {
  a520:      { memoryColor: 45, bloom: 30, softEdge: 25, grain: 12, compress: 30, haze: 18, vignette: 25, leak: 10 }, // 標準
  faded:     { memoryColor: 55, bloom: 40, softEdge: 35, grain: 32, compress: 50, haze: 40, vignette: 20, leak: 15 }, // 色褪せた記憶
  nostalgia: { memoryColor: 75, bloom: 60, softEdge: 50, grain: 45, compress: 70, haze: 30, vignette: 45, leak: 30 }, // 強くノスタルジック
  blowout:   { memoryColor: 20, bloom: 95, softEdge: 30, grain: 20, compress: 15, haze: 45, vignette: 10, leak: 20 }, // 白飛び・裏技風
};

presetBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    const profile = CAMERA_MOOD_PROFILES[btn.dataset.profile];
    if (!profile) return;
    memoryColorSlider.value = profile.memoryColor;
    memoryColorVal.textContent = profile.memoryColor + '%';
    bloomSlider.value = profile.bloom;
    bloomVal.textContent = profile.bloom + '%';
    softEdgeSlider.value = profile.softEdge;
    softEdgeVal.textContent = profile.softEdge + '%';
    grainSlider.value = profile.grain;
    grainVal.textContent = profile.grain + '%';
    compressSlider.value = profile.compress;
    compressVal.textContent = profile.compress + '%';
    hazeSlider.value = profile.haze;
    hazeVal.textContent = profile.haze + '%';
    vignetteSlider.value = profile.vignette;
    vignetteVal.textContent = profile.vignette + '%';
    leakSlider.value = profile.leak;
    leakVal.textContent = profile.leak + '%';
    presetBtns.forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    requestApply();
  });
});

function clearPresetActive() { presetBtns.forEach(b => b.classList.remove('active')); }

// ── テーマ切り替え（Memory / Silver / Silicone）
const THEME_CLASS_MAP = { memory: null, silver: 'theme-silver', silicone: 'theme-silicone' };

function applyTheme(themeKey) {
  if (!(themeKey in THEME_CLASS_MAP)) return;
  Object.values(THEME_CLASS_MAP).forEach(cls => { if (cls) document.body.classList.remove(cls); });
  const cls = THEME_CLASS_MAP[themeKey];
  if (cls) document.body.classList.add(cls);
  themeBtns.forEach(b => b.classList.toggle('active', b.dataset.theme === themeKey));
  try { localStorage.setItem('memorygrain-theme', themeKey); } catch(e) {}
}

themeBtns.forEach(btn => {
  btn.addEventListener('click', () => applyTheme(btn.dataset.theme));
});

try {
  const savedTheme = localStorage.getItem('memorygrain-theme');
  if (savedTheme && (savedTheme in THEME_CLASS_MAP)) {
    applyTheme(savedTheme);
  } else if (savedTheme) {
    localStorage.removeItem('memorygrain-theme');
  }
} catch(e) {}

// ── 保存（iOS対応：オーバーレイ方式。Clair de Luneより移植）
// 高解像度での書き出し
// 画面上のキャンバスは軽さのため最大幅1200pxだが、保存時だけ元写真の解像度（長辺の上限あり）で
// フィルターをかけ直す。スマホのメモリ対策として上限を設け、失敗したら小さいサイズで再試行する。
// UNSTABLE（気まぐれモード）は、画面に出ている「今回のロール」をそのまま使う（保存で振り直さない）。
const EXPORT_MAX_LONG_SIDE = 2400;
const EXPORT_FALLBACK_LONG_SIDE = 1600;

function renderExportCanvas(longSide) {
  const nw = originalImage.naturalWidth || originalImage.width;
  const nh = originalImage.naturalHeight || originalImage.height;
  const s = Math.min(1, longSide / Math.max(nw, nh));
  const ew = Math.max(1, Math.round(nw * s));
  const eh = Math.max(1, Math.round(nh * s));
  if (ew <= outputCanvas.width) return null; // 画面用と同じかそれ以下なら、今のキャンバスをそのまま保存

  const c = document.createElement('canvas');
  c.width = ew; c.height = eh;
  const cctx = c.getContext('2d');
  cctx.imageSmoothingEnabled = true;
  cctx.imageSmoothingQuality = 'high';
  cctx.drawImage(originalImage, 0, 0, ew, eh);
  const base = cctx.getImageData(0, 0, ew, eh);
  const result = renderMemoryGrain(base, ew / originalImageData.width);
  cctx.putImageData(result, 0, 0);
  return c;
}

downloadBtn.addEventListener('click', () => {
  if (!originalImage) return;
  // バッジの文言・表示状態を保存して、書き出しが終わったら元に戻す
  const prevBadgeText = canvasBadge.textContent;
  const prevBadgeDisplay = canvasBadge.style.display;
  canvasBadge.textContent = '高解像度で書き出し中… EXPORTING';
  canvasBadge.style.display = 'block';
  downloadBtn.disabled = true;

  const finish = () => {
    canvasBadge.textContent = prevBadgeText;
    canvasBadge.style.display = prevBadgeDisplay;
    downloadBtn.disabled = false;
  };

  // バッジを表示してから重い処理に入る
  setTimeout(() => {
    try {
      let exportCanvas = null;
      for (const size of [EXPORT_MAX_LONG_SIDE, EXPORT_FALLBACK_LONG_SIDE]) {
        try { exportCanvas = renderExportCanvas(size); break; }
        catch (err) { console.warn('書き出しサイズを下げて再試行します:', size, err); exportCanvas = null; }
      }
      const target = exportCanvas || outputCanvas;

      target.toBlob((blob) => {
        finish();
        if (!blob) {
          alert('画像の保存に失敗しました。ブラウザを再読み込みしてもう一度お試しください。');
          return;
        }
        const url = URL.createObjectURL(blob);
        const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
                      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        if (isIOS) {
          showSaveOverlay(url);
        } else {
          const link = document.createElement('a');
          link.download = 'memory-grain-a520.png';
          link.href = url;
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
          setTimeout(() => URL.revokeObjectURL(url), 10000);
        }
      }, 'image/png');
    } catch (err) {
      console.error('PNG保存に失敗しました:', err);
      finish();
      alert('画像の保存に失敗しました。ブラウザを再読み込みしてもう一度お試しください。');
    }
  }, 30);
});

function showSaveOverlay(imageUrl) {
  const overlay = document.createElement('div');
  overlay.style.cssText = `
    position: fixed; inset: 0; z-index: 9999;
    background: rgba(10,10,10,0.96);
    display: flex; flex-direction: column;
    align-items: center; justify-content: center;
    padding: 20px; box-sizing: border-box;
  `;
  const img = document.createElement('img');
  img.src = imageUrl;
  img.style.cssText = 'max-width: 100%; max-height: 75vh; border-radius: 2px;';

  const hint = document.createElement('p');
  hint.innerHTML = '画像を長押しして「写真に保存」を選んでください<br><span style="color:#888; font-size:11px;">Press and hold the image, then tap "Save to Photos"</span>';
  hint.style.cssText = 'color: #ccc; font-family: sans-serif; font-size: 13px; margin-top: 16px; text-align: center; line-height: 1.6;';

  const closeBtn = document.createElement('button');
  closeBtn.textContent = '閉じる / Close';
  closeBtn.style.cssText = `
    margin-top: 20px; padding: 10px 24px;
    background: transparent; color: white;
    border: 1px solid #666; border-radius: 2px;
    font-family: sans-serif; font-size: 13px; cursor: pointer;
  `;
  closeBtn.addEventListener('click', () => { overlay.remove(); if (imageUrl.startsWith('blob:')) URL.revokeObjectURL(imageUrl); });

  overlay.appendChild(img);
  overlay.appendChild(hint);
  overlay.appendChild(closeBtn);
  document.body.appendChild(overlay);
}

resetBtn.addEventListener('click', () => {
  originalImage = null;
  originalImageData = null;
  outputCanvas.style.display = 'none';
  canvasBadge.style.display = 'none';
  dropZone.style.display = 'flex';
  downloadBtn.disabled = true;
  resetBtn.disabled = true;
  fileInput.value = '';
});
