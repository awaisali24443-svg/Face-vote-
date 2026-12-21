// Wrapper service around face-api.js running in the browser

declare global {
  interface Window {
    faceapi: any;
  }
}

export interface LandmarkPoint {
  x: number;
  y: number;
}

export interface FullFaceValidation {
  isValidFullFace: boolean;
  completeness: number; // 0 to 100%
  statusMessage: string;
  missingFeatures: string[];
  zones: {
    forehead: boolean;
    eyes: boolean;
    nose: boolean;
    mouth: boolean;
    chin: boolean;
    jawline: boolean;
    inBounds: boolean;
  };
}

export interface FastLandmarkResult {
  faceCount: number;
  ear: number;
  leftEar: number;
  rightEar: number;
  box?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  landmarks?: any;
  headTilt?: number; // tilt angle in degrees
  fullFaceValidation?: FullFaceValidation;
}

export interface DetectionResult {
  faceCount: number;
  multipleFaces?: boolean;
  descriptor?: Float32Array;
  embedding?: number[];
  landmarks?: any;
  box?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  ear?: number;
}

// Resolve the local face-model directory from the page's own path, so the
// same build works at domain root (/models), on a GitHub Pages subpath
// (/Face-vote-/models), on the rawcdn demo (/<commit>/models) and in the
// APK shell (https://facevote.app/models). BASE_URL alone broke the Pages
// subpath: a root build requested /models there and fell back to the CDN.
export function resolveFaceModelUri(pathname: string): string {
  const path = pathname || '/';
  const dir = path.endsWith('/') ? path : path.slice(0, path.lastIndexOf('/') + 1) || '/';
  return `${dir}models`;
}

let modelsLoaded = false;
let loadPromise: Promise<boolean> | null = null;
let tinyOptionsFast: any = null;
let tinyOptionsAccurate: any = null;
let tinyOptionsFallback: any = null;

export async function loadFaceApiModels(): Promise<boolean> {
  if (modelsLoaded) return true;
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    // Wait for window.faceapi to be injected if not immediately available
    let retries = 0;
    while (!window.faceapi && retries < 25) {
      await new Promise((r) => setTimeout(r, 100));
      retries++;
    }

    if (!window.faceapi) {
      throw new Error('face-api.js failed to load from script tag.');
    }

    const faceapi = window.faceapi;
    const localUri = resolveFaceModelUri(window.location.pathname);
    const cdnUri = 'https://cdn.jsdelivr.net/gh/justadudewhohacks/face-api.js@0.22.2/weights';

    try {
      // First try local /models directory
      await Promise.all([
        faceapi.nets.tinyFaceDetector.loadFromUri(localUri),
        faceapi.nets.faceLandmark68Net.loadFromUri(localUri),
        faceapi.nets.faceRecognitionNet.loadFromUri(localUri),
      ]);
      modelsLoaded = true;
      initOptions();
      // Asynchronously pre-warm the detector with a blank canvas to compile WebGL shaders
      warmupPipeline().catch(() => {});
      return true;
    } catch (localErr) {
      console.warn(`Could not load models from ${localUri}, trying CDN fallback:`, localErr);
      try {
        await Promise.all([
          faceapi.nets.tinyFaceDetector.loadFromUri(cdnUri),
          faceapi.nets.faceLandmark68Net.loadFromUri(cdnUri),
          faceapi.nets.faceRecognitionNet.loadFromUri(cdnUri),
        ]);
        modelsLoaded = true;
        initOptions();
        warmupPipeline().catch(() => {});
        return true;
      } catch (cdnErr) {
        console.error('Failed to load face-api models from CDN:', cdnErr);
        throw new Error('Failed to initialize facial recognition models');
      }
    }
  })();

  // A failed load must not poison the cache: clear the rejected promise so
  // a later call retries loading the models instead of re-throwing forever.
  loadPromise.catch(() => {
    loadPromise = null;
  });

  return loadPromise;
}

function initOptions() {
  if (!window.faceapi) return;
  // Fast detector for the live tracking/liveness loop (runs many times a second)
  tinyOptionsFast = new window.faceapi.TinyFaceDetectorOptions({
    inputSize: 320,
    scoreThreshold: 0.15,
  });
  // Accurate detector for the ONE-SHOT descriptor pass (enrollment + check-in):
  // 512px input gives a tighter face box and better landmarks, which makes the
  // 128-D descriptor noticeably more consistent between enrollment and voting.
  tinyOptionsAccurate = new window.faceapi.TinyFaceDetectorOptions({
    inputSize: 512,
    scoreThreshold: 0.25,
  });
  // Last-resort detector for dim lighting or distant faces: highest resolution.
  tinyOptionsFallback = new window.faceapi.TinyFaceDetectorOptions({
    inputSize: 608,
    scoreThreshold: 0.08,
  });
}

async function warmupPipeline(): Promise<void> {
  if (typeof document === 'undefined' || !window.faceapi) return;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#333333';
      ctx.fillRect(0, 0, 64, 64);
      // Run quick lightweight pass through detector
      await window.faceapi.detectSingleFace(canvas, tinyOptionsFast);
    }
  } catch {
    // Warmup is non-critical optimization
  }
}

function euclideanDistance(p1: LandmarkPoint, p2: LandmarkPoint): number {
  return Math.hypot(p1.x - p2.x, p1.y - p2.y);
}

/**
 * Calculates the Eye Aspect Ratio (EAR) from 68 face landmarks.
 * Left eye: 36-41, Right eye: 42-47.
 * Standard formula: (||p2-p6|| + ||p3-p5||) / (2 * ||p1-p4||)
 */
export function calculateEyeMetrics(landmarks: any): { ear: number; leftEar: number; rightEar: number } {
  if (!landmarks || !landmarks.positions) return { ear: 0, leftEar: 0, rightEar: 0 };
  const points: LandmarkPoint[] = landmarks.positions;
  if (points.length < 48) return { ear: 0, leftEar: 0, rightEar: 0 };

  // Left eye (points 36 to 41)
  const p36 = points[36];
  const p37 = points[37];
  const p38 = points[38];
  const p39 = points[39];
  const p40 = points[40];
  const p41 = points[41];

  const leftDistV1 = euclideanDistance(p37, p41);
  const leftDistV2 = euclideanDistance(p38, p40);
  const leftDistH = euclideanDistance(p36, p39);
  const leftEar = leftDistH > 0 ? (leftDistV1 + leftDistV2) / (2 * leftDistH) : 0;

  // Right eye (points 42 to 47)
  const p42 = points[42];
  const p43 = points[43];
  const p44 = points[44];
  const p45 = points[45];
  const p46 = points[46];
  const p47 = points[47];

  const rightDistV1 = euclideanDistance(p43, p47);
  const rightDistV2 = euclideanDistance(p44, p46);
  const rightDistH = euclideanDistance(p42, p45);
  const rightEar = rightDistH > 0 ? (rightDistV1 + rightDistV2) / (2 * rightDistH) : 0;

  const ear = (leftEar + rightEar) / 2;
  return { ear, leftEar, rightEar };
}


/**
 * Validates whether the entire face (forehead, both eyes, nose, mouth, chin, jawline)
 * is fully present, uncropped, and centered inside the camera frame.
 * Prevents partial face captures where only eyes or forehead are visible.
 */
export function validateFullFaceInFrame(
  landmarks: any,
  box: { x: number; y: number; width: number; height: number },
  videoEl: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement
): FullFaceValidation {
  const defaultValidation: FullFaceValidation = {
    isValidFullFace: false,
    completeness: 0,
    statusMessage: 'NO_FACE_DETECTED',
    missingFeatures: ['Full facial biometric signature missing'],
    zones: {
      forehead: false,
      eyes: false,
      nose: false,
      mouth: false,
      chin: false,
      jawline: false,
      inBounds: false,
    },
  };

  if (!landmarks || !landmarks.positions || landmarks.positions.length < 68 || !box) {
    return defaultValidation;
  }

  const points: LandmarkPoint[] = landmarks.positions;
  const vw = (videoEl as HTMLVideoElement).videoWidth || (videoEl as HTMLImageElement).naturalWidth || (videoEl as any).width || (landmarks.imageWidth || 640);
  const vh = (videoEl as HTMLVideoElement).videoHeight || (videoEl as HTMLImageElement).naturalHeight || (videoEl as any).height || (landmarks.imageHeight || 480);

  // Check that face is centered in the sensor viewport
  const inBounds = box.x >= 0 && box.y >= 0 && box.x+box.width <= vw && box.y+box.height <= vh && points.every(pt=>pt && pt.x>=0 && pt.x<=vw && pt.y>=0 && pt.y<=vh) && box.width >= 35 && box.height >= 35;

  const leftEyeCenter = {
    x: (points[36].x + points[39].x) * 0.5,
    y: (points[36].y + points[39].y) * 0.5,
  };
  const rightEyeCenter = {
    x: (points[42].x + points[45].x) * 0.5,
    y: (points[42].y + points[45].y) * 0.5,
  };
  const noseTip = points[33] || points[30];
  const mouthCenter = {
    x: (points[48].x + points[54].x) * 0.5,
    y: (points[51].y + points[57].y) * 0.5,
  };
  const chin = points[8];

  const eyesVisible = inBounds && points[36].x >= 0 && points[45].x <= vw;
  const foreheadVisible = inBounds && points[19].y <= leftEyeCenter.y && points[24].y <= rightEyeCenter.y;
  const noseVisible = inBounds && noseTip.y >= Math.min(leftEyeCenter.y, rightEyeCenter.y) - 5;
  const mouthVisible = inBounds && mouthCenter.y >= noseTip.y - 5;
  const chinVisible = inBounds && chin.y >= mouthCenter.y - 5;
  const jawlineVisible = inBounds && points[0].x >= 0 && points[16].x <= vw;

  // Every zone must be present: a cropped forehead, chin, or jawline is a
  // partial face, even when eyes/nose/mouth are all visible.
  const zoneChecks: { label: string; ok: boolean }[] = [
    { label: 'Forehead', ok: foreheadVisible },
    { label: 'Eyes', ok: eyesVisible },
    { label: 'Nose', ok: noseVisible },
    { label: 'Mouth', ok: mouthVisible },
    { label: 'Chin', ok: chinVisible },
    { label: 'Jawline', ok: jawlineVisible },
    { label: 'Face in frame', ok: inBounds },
  ];
  const missingZones = zoneChecks.filter((z) => !z.ok);
  const isValidFullFace = missingZones.length === 0;
  // Completeness reflects the zones actually present — a cropped face is
  // never reported as 100%.
  const completeness = Math.round(((zoneChecks.length - missingZones.length) / zoneChecks.length) * 100);

  return {
    isValidFullFace,
    completeness,
    statusMessage: isValidFullFace ? 'FULL_FACE_VERIFIED' : 'POSITION_FACE_IN_FRAME',
    missingFeatures: isValidFullFace ? [] : missingZones.map((z) => `${z.label} not fully in frame`),
    zones: {
      forehead: foreheadVisible,
      eyes: eyesVisible,
      nose: noseVisible,
      mouth: mouthVisible,
      chin: chinVisible,
      jawline: jawlineVisible,
      inBounds,
    },
  };
}

/**
 * High-performance lightweight landmark detector.
 * Skips descriptor extraction for high FPS tracking and responsive liveness loops.
 */
let activeLandmarkPromise: Promise<FastLandmarkResult> | null = null;
let fallbackCounter = 0;

export async function detectFastLandmarks(videoEl: HTMLVideoElement): Promise<FastLandmarkResult> {
  if (activeLandmarkPromise) {
    return activeLandmarkPromise;
  }

  activeLandmarkPromise = (async () => {
    try {
      if (!videoEl || videoEl.paused || videoEl.ended || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) {
        return { faceCount: 0, ear: 0, leftEar: 0, rightEar: 0 };
      }

      await loadFaceApiModels();
      const faceapi = window.faceapi;
      if (!tinyOptionsFast) initOptions();

      let detections = await faceapi
        .detectAllFaces(videoEl, tinyOptionsFast)
        .withFaceLandmarks();

      // If initial high-speed pass found nothing, try the fallback detector for dim lighting / distances
      fallbackCounter += 1;
      if ((!detections || detections.length === 0) && tinyOptionsFallback && fallbackCounter % 4 === 0) {
        try {
          detections = await faceapi
            .detectAllFaces(videoEl, tinyOptionsFallback)
            .withFaceLandmarks();
        } catch {
          // fallback failed
        }
      }

      if (!detections || detections.length === 0) {
        return { faceCount: 0, ear: 0, leftEar: 0, rightEar: 0 };
      }

      // Filter out low-confidence background noise/artifacts
      const validDetections = detections.filter((d: any) => {
        const box = d.detection?.box || d.box;
        const score = d.detection?.score || d.score || 0;
        return box && box.width >= 30 && box.height >= 30 && score >= 0.12;
      });

      if (validDetections.length === 0) {
        return { faceCount: 0, ear: 0, leftEar: 0, rightEar: 0 };
      }

      // Sort by bounding box area descending (largest face first)
      validDetections.sort((a: any, b: any) => {
        const areaA = (a.detection?.box.width || 0) * (a.detection?.box.height || 0);
        const areaB = (b.detection?.box.width || 0) * (b.detection?.box.height || 0);
        return areaB - areaA;
      });

      const primary = validDetections[0];

      // Check if there is genuinely another voter in frame (not a minor false artifact in background)
      let genuineFaceCount = 1;
      if (validDetections.length > 1) {
        const primaryArea = primary.detection.box.width * primary.detection.box.height;
        const secondary = validDetections[1];
        const secondaryArea = secondary.detection.box.width * secondary.detection.box.height;
        const secondaryScore = secondary.detection?.score || secondary.score || 0;
        // Only count secondary face if it has at least 35% of primary area and significant confidence
        if (secondaryArea >= primaryArea * 0.35 && secondaryScore >= 0.35) {
          genuineFaceCount = validDetections.length;
        }
      }

      const { ear, leftEar, rightEar } = calculateEyeMetrics(primary.landmarks);

      // Calculate subtle head tilt angle (degrees) based on eye alignment
      let headTilt = 0;
      if (primary.landmarks?.positions?.length >= 46) {
        const leftEyeCenterPoint = primary.landmarks.positions[36];
        const rightEyeCenterPoint = primary.landmarks.positions[45];
        const dy = rightEyeCenterPoint.y - leftEyeCenterPoint.y;
        const dx = rightEyeCenterPoint.x - leftEyeCenterPoint.x;
        headTilt = Math.atan2(dy, dx) * (180 / Math.PI);
      }

      const box = {
        x: primary.detection.box.x,
        y: primary.detection.box.y,
        width: primary.detection.box.width,
        height: primary.detection.box.height,
      };

      const fullFaceValidation = validateFullFaceInFrame(primary.landmarks, box, videoEl);

      return {
        faceCount: genuineFaceCount,
        ear,
        leftEar,
        rightEar,
        box,
        landmarks: primary.landmarks,
        headTilt,
        fullFaceValidation,
      };
    } catch {
      return { faceCount: 0, ear: 0, leftEar: 0, rightEar: 0 };
    }
  })();
  const p = activeLandmarkPromise;
  p.then(()=>{ if(activeLandmarkPromise===p) activeLandmarkPromise=null; },()=>{ if(activeLandmarkPromise===p) activeLandmarkPromise=null; });
  return p;
}

/**
 * Accuracy refinement: when the detected face is small in the frame, crop
 * around it (with margin), upscale the crop, and re-extract the descriptor
 * from the crop. Descriptors computed from a well-filled frame are far more
 * consistent than ones from a small distant face. The original detection's
 * box/landmarks are kept (they are in source coordinates); only the
 * descriptor is upgraded.
 */
async function refineDetectionWithCrop(
  sourceEl: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  detection: any
): Promise<any> {
  try {
    const faceapi = window.faceapi;
    const srcW =
      (sourceEl as HTMLVideoElement).videoWidth ||
      (sourceEl as HTMLImageElement).naturalWidth ||
      (sourceEl as any).width ||
      0;
    const srcH =
      (sourceEl as HTMLVideoElement).videoHeight ||
      (sourceEl as HTMLImageElement).naturalHeight ||
      (sourceEl as any).height ||
      0;
    const box = detection?.detection?.box;
    if (!srcW || !srcH || !box) return detection;
    if (box.width >= srcW * 0.45) return detection; // face already fills the frame

    const margin = box.width * 0.45;
    const x = Math.max(0, box.x - margin);
    const y = Math.max(0, box.y - margin);
    const w = Math.min(srcW - x, box.width + margin * 2);
    const h = Math.min(srcH - y, box.height + margin * 2);
    if (w < 40 || h < 40) return detection;

    const canvas = document.createElement('canvas');
    const scale = Math.max(1, 320 / w);
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return detection;
    ctx.drawImage(sourceEl as any, x, y, w, h, 0, 0, canvas.width, canvas.height);

    const refined = await faceapi
      .detectSingleFace(canvas, tinyOptionsAccurate)
      .withFaceLandmarks()
      .withFaceDescriptor();

    if (refined && refined.descriptor) {
      return {
        descriptor: refined.descriptor,
        landmarks: detection.landmarks,
        detection: detection.detection,
      };
    }
    return detection;
  } catch {
    return detection;
  }
}

/**
 * Extracts a high-precision 128-d face descriptor for matching or enrollment.
 * Only called ONCE when a valid face is confirmed or when liveness completes.
 * Refuses extraction if only a partial face or just eyes are in the frame.
 */
export async function extractFaceDescriptor(
  videoEl: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  // Strict by default: enrolment and check-in must never accept a partial
  // face. EnrollmentView passes true explicitly; CheckInView relies on this
  // default (its call site should pass true explicitly too).
  requireStrictFullFace = true
): Promise<{ descriptor: Float32Array; embedding: number[]; box: any; fullFaceValidation?: FullFaceValidation } | null> {
  await loadFaceApiModels();
  const faceapi = window.faceapi;
  if (!tinyOptionsAccurate) initOptions();

  let detection = await faceapi
    .detectSingleFace(videoEl, tinyOptionsAccurate || new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.15 }))
    .withFaceLandmarks()
    .withFaceDescriptor();

  if (!detection && tinyOptionsFallback) {
    try {
      detection = await faceapi
        .detectSingleFace(videoEl, tinyOptionsFallback)
        .withFaceLandmarks()
        .withFaceDescriptor();
    } catch {}
  }

  if (!detection || !detection.descriptor) {
    return null;
  }

  detection = await refineDetectionWithCrop(videoEl, detection);

  const box = {
    x: detection.detection.box.x,
    y: detection.detection.box.y,
    width: detection.detection.box.width,
    height: detection.detection.box.height,
  };

  const fullFaceValidation = validateFullFaceInFrame(detection.landmarks, box, videoEl);

  if (requireStrictFullFace && !fullFaceValidation.isValidFullFace) {
    console.warn('extractFaceDescriptor rejected partial face:', fullFaceValidation.statusMessage);
    return null;
  }

  return {
    descriptor: detection.descriptor,
    embedding: Array.from(detection.descriptor),
    box,
    fullFaceValidation,
  };
}

/**
 * Multi-frame averaged descriptor: samples the live camera a few times over
 * about half a second and averages the 128-D descriptors. A single frame is
 * noisy (lighting, micro-movement, compression); the average sits much
 * closer to the person's true descriptor, which means fewer false rejects
 * for genuine voters and fewer false accepts for strangers.
 *
 * Requires at least 2 successful samples — a single sample is never passed
 * off as an average — and renormalises the mean to unit length, since the
 * matching thresholds assume unit descriptors.
 */
export async function extractAveragedFaceDescriptor(
  videoEl: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
  samples = 3,
  // Strict by default: see extractFaceDescriptor.
  requireStrictFullFace = true,
  gapMs = 160
): Promise<{ embedding: number[]; box: any; samplesUsed: number } | null> {
  const embeddings: number[][] = [];
  let lastBox: any = null;

  for (let attempt = 0; attempt < samples + 2 && embeddings.length < samples; attempt++) {
    const result = await extractFaceDescriptor(videoEl, requireStrictFullFace);
    if (result && Array.isArray(result.embedding) && result.embedding.length === 128) {
      embeddings.push(result.embedding);
      lastBox = result.box;
    }
    if (embeddings.length < samples) {
      await new Promise((r) => setTimeout(r, gapMs));
    }
  }

  // Fewer than 2 successful samples is not an average: refuse rather than
  // returning a single frame's descriptor labelled as averaged.
  if (embeddings.length < 2) return null;

  const mean = new Array<number>(128).fill(0);
  for (const emb of embeddings) {
    for (let j = 0; j < 128; j++) mean[j] += emb[j] / embeddings.length;
  }

  // Renormalise the mean to unit length: the mean of unit vectors is shorter
  // than unit length, and matching thresholds assume unit descriptors.
  const norm = Math.hypot(...mean);
  if (norm === 0) return null;
  const normalized = mean.map((v) => v / norm);

  return { embedding: normalized, box: lastBox, samplesUsed: embeddings.length };
}

/**
 * Legacy combined face detection (for backwards compatibility).
 */
export function captureSnapshot(videoEl: HTMLVideoElement): string {
  const canvas = document.createElement('canvas');
  canvas.width = videoEl.videoWidth || 640;
  canvas.height = videoEl.videoHeight || 480;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.85);
  }
  return '';
}

/**
 * Extracts 128-d biometric descriptor from an image URL or base64 string.
 * Supports uploaded portrait files, passport photos, and presets.
 */
export async function extractDescriptorFromImageSource(
  imageSource: string
): Promise<{
  embedding: number[];
  photo: string;
  faceDetected: boolean;
  landmarks?: any;
  box?: any;
}> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = async () => {
      try {
        await loadFaceApiModels();
        const faceapi = window.faceapi;
        if (!tinyOptionsAccurate) initOptions();

        let detection = await faceapi
          .detectSingleFace(img, tinyOptionsAccurate || new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.12 }))
          .withFaceLandmarks()
          .withFaceDescriptor();

        if (!detection && tinyOptionsFallback) {
          try {
            detection = await faceapi
              .detectSingleFace(img, tinyOptionsFallback)
              .withFaceLandmarks()
              .withFaceDescriptor();
          } catch {}
        }

        if (detection && detection.descriptor) {
          detection = await refineDetectionWithCrop(img, detection);
        }

        // Draw onto a canvas to create a clean normalized base64 photo
        const canvas = document.createElement('canvas');
        canvas.width = Math.min(img.naturalWidth || 640, 800);
        canvas.height = Math.min(img.naturalHeight || 480, 800);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        }
        const cleanPhoto = canvas.toDataURL('image/jpeg', 0.88);

        if (detection && detection.descriptor) {
          resolve({
            embedding: Array.from(detection.descriptor),
            photo: cleanPhoto,
            faceDetected: true,
            landmarks: detection.landmarks,
            box: detection.detection.box,
          });
          return;
        }

        // No face was detected in this image. Report that honestly — the
        // previous code fabricated a "biometric" embedding from raw pixel
        // data and still reported faceDetected: true, letting non-faces be
        // enrolled and later matched.
        resolve({
          embedding: [],
          photo: cleanPhoto,
          faceDetected: false,
        });
      } catch (err) {
        console.warn('Error processing image descriptor:', err);
        resolve({
          embedding: [],
          photo: imageSource,
          faceDetected: false,
        });
      }
    };

    img.onerror = () => {
      resolve({
        embedding: [],
        photo: imageSource,
        faceDetected: false,
      });
    };

    img.src = imageSource;
  });
}

export interface FacialMotionSnapshot {
  timestamp: number;
  ear: number;
  mouthApertureRatio: number;
  eyebrowElevationRatio: number;
  headTilt: number;
}

export interface MicroMotionResult {
  hasMotion: boolean;
  isStaticSpoof: boolean;
  vitalityScore: number; // 0 to 100
  delta: number;
  reason: string;
}

/**
 * Extracts normalized facial metrics across eyes, mouth, brow, and head pose.
 * Normalizes by inter-ocular distance to isolate natural biological motion from camera jitter.
 */
export function extractMotionSnapshot(landmarks: any, ear: number, headTilt: number): FacialMotionSnapshot | null {
  if (!landmarks?.positions || landmarks.positions.length < 68) return null;
  const p = landmarks.positions;

  // Inter-ocular distance for normalization
  const leftEyeCenter = p[36];
  const rightEyeCenter = p[45];
  const eyeDist = Math.hypot(rightEyeCenter.x - leftEyeCenter.x, rightEyeCenter.y - leftEyeCenter.y) || 60;

  // Mouth aperture (upper lip 51 to lower lip 57)
  const mouthDist = Math.hypot(p[57].x - p[51].x, p[57].y - p[51].y);
  const mouthApertureRatio = mouthDist / eyeDist;

  // Eyebrow elevation (average brow height above eyes)
  const browDist = ((p[36].y - p[19].y) + (p[45].y - p[24].y)) / 2;
  const eyebrowElevationRatio = browDist / eyeDist;

  return {
    timestamp: performance.now(),
    ear,
    mouthApertureRatio,
    eyebrowElevationRatio,
    headTilt,
  };
}

/**
 * Evaluates live facial micro-motion across consecutive video frames.
 * Instantly verifies real humans based on any micro-movement (blink, smile, head angle, tremor)
 * while identifying static printed photos or frozen screens.
 */
export function evaluateMicroMotion(history: FacialMotionSnapshot[]): MicroMotionResult {
  if (history.length < 3) {
    return {
      hasMotion: false,
      isStaticSpoof: false,
      vitalityScore: 40,
      delta: 0,
      reason: 'ACQUIRING_BASELINE',
    };
  }

  // Check variance across recent snapshots (last 4 to 8 snapshots)
  const recent = history.slice(-8);

  const ears = recent.map((s) => s.ear);
  const mouths = recent.map((s) => s.mouthApertureRatio);
  const brows = recent.map((s) => s.eyebrowElevationRatio);
  const tilts = recent.map((s) => s.headTilt);

  const earDelta = Math.max(...ears) - Math.min(...ears);
  const mouthDelta = Math.max(...mouths) - Math.min(...mouths);
  const browDelta = Math.max(...brows) - Math.min(...brows);
  const tiltDelta = Math.max(...tilts) - Math.min(...tilts);

  // Biological motion thresholds:
  const isEyeBlink = earDelta >= 0.032;
  const isMouthMove = mouthDelta >= 0.022;
  const isBrowMove = browDelta >= 0.018;
  const isHeadTilt = tiltDelta >= 0.85;
  const isSubtleTremor = (earDelta * 2 + mouthDelta * 3 + browDelta * 2 + tiltDelta * 0.05) >= 0.065;

  const totalDelta = earDelta + mouthDelta + browDelta + (tiltDelta * 0.02);

  if (isEyeBlink || isMouthMove || isBrowMove || isHeadTilt || isSubtleTremor) {
    const score = Math.min(100, Math.round(78 + totalDelta * 180));
    return {
      hasMotion: true,
      isStaticSpoof: false,
      vitalityScore: score,
      delta: totalDelta,
      reason: isEyeBlink
        ? 'OCULAR_BLINK_CONFIRMED'
        : isMouthMove
        ? 'ORAL_MOTION_CONFIRMED'
        : isHeadTilt
        ? 'HEAD_ROTATION_CONFIRMED'
        : 'FACIAL_MICRO_MOTION_CONFIRMED',
    };
  }

  // If history has lasted >= 5 frames and variance remains virtually zero, flag as static photo/spoof
  const isStaticSpoof = recent.length >= 5 && totalDelta < 0.032;
  const vitalityScore = Math.max(12, Math.round(totalDelta * 380));

  return {
    hasMotion: false,
    isStaticSpoof,
    vitalityScore,
    delta: totalDelta,
    reason: isStaticSpoof ? 'STATIC_PHOTO_SUSPECTED' : 'AWAITING_MOTION',
  };
}

/* ------------------------------------------------------------------ */
/* Optional head-turn bonus (v1.6) — NON-BLOCKING by design.           */
/*                                                                     */
/* Easy + working beats security at the expo (Awais): check-in uses    */
/* the proven blink / micro-motion check, and turning the head is      */
/* only a decorative bonus tick in the UI. Nothing here may gate,      */
/* delay, or fail a voter. Pure + exported for unit testing with       */
/* synthetic landmarks.                                                */
/* ------------------------------------------------------------------ */

/** Head-turn direction from the VOTER's point of view (their left/right). */
export type HeadTurnDirection = 'left' | 'right';
export type HeadTurnReading = HeadTurnDirection | 'center';

/**
 * Normalized nose offset: (noseX - eyeMidpointX) / interEyeDistance.
 * Frontal face ≈ 0. Landmarks are in raw camera coordinates, where the
 * voter's left is the image's right, so a POSITIVE offset means the
 * voter turned toward THEIR left (which is also screen-left in the
 * mirrored preview). Returns null when landmarks are unusable.
 */
export function headTurnOffset(landmarks: any): number | null {
  const p = landmarks?.positions;
  if (!p || p.length < 48) return null;
  const leftEyeX = (p[36].x + p[39].x) / 2;
  const rightEyeX = (p[42].x + p[45].x) / 2;
  const interEye = Math.abs(rightEyeX - leftEyeX);
  if (!Number.isFinite(interEye) || interEye < 8) return null;
  // Average nose bridge (30) and nose base (33) for a steadier reading.
  const noseX = p[33] ? (p[30].x + p[33].x) / 2 : p[30].x;
  const offset = (noseX - (leftEyeX + rightEyeX) / 2) / interEye;
  return Number.isFinite(offset) ? offset : null;
}

/** ~0.15 ≈ a 12° turn: small for a person, far above detector noise. */
export const HEAD_TURN_OFFSET_THRESHOLD = 0.15;

export function detectHeadTurn(
  landmarks: any,
  threshold: number = HEAD_TURN_OFFSET_THRESHOLD
): HeadTurnReading {
  const offset = headTurnOffset(landmarks);
  if (offset === null) return 'center';
  if (offset >= threshold) return 'left';
  if (offset <= -threshold) return 'right';
  return 'center';
}
