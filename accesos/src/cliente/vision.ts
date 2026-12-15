// Análisis de cada cuadro de la cámara con face-api (cargada como script global).
// Calcula descriptor 128D, apertura de ojos (EAR, para detectar parpadeo) y giro (yaw).

import type { Cuadro } from "./motorAcceso";

declare const faceapi: any;

type P = { x: number; y: number };
const d = (a: P, b: P) => Math.hypot(a.x - b.x, a.y - b.y);

/** Eye Aspect Ratio (Soukupová y Čech, 2016): ~0,3 abierto, <0,2 cerrado. */
function ear(o: P[]): number {
  return (d(o[1]!, o[5]!) + d(o[2]!, o[4]!)) / (2 * d(o[0]!, o[3]!));
}

/** Giro aproximado: <0 la persona gira a SU izquierda, >0 a su derecha. */
function yaw(pts: P[]): number {
  const izq = pts[36]!,
    der = pts[45]!,
    nariz = pts[30]!;
  const medio = { x: (izq.x + der.x) / 2, y: (izq.y + der.y) / 2 };
  // En la imagen de la cámara (sin espejo), al girar a su izquierda la nariz se va a la derecha.
  return (-(nariz.x - medio.x) / d(izq, der)) * 2;
}

let modelosListos: Promise<void> | null = null;
export function cargarModelos(): Promise<void> {
  modelosListos ??= (async () => {
    await faceapi.nets.tinyFaceDetector.loadFromUri("/modelos/");
    await faceapi.nets.faceLandmark68Net.loadFromUri("/modelos/");
    await faceapi.nets.faceRecognitionNet.loadFromUri("/modelos/");
  })();
  return modelosListos;
}

export async function analizar(video: HTMLVideoElement, t: number): Promise<Cuadro & { caja?: { x: number; y: number; w: number; h: number } }> {
  const res = await faceapi
    .detectAllFaces(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 }))
    .withFaceLandmarks()
    .withFaceDescriptors();
  if (!res.length) return { t, caras: 0, score: 0, ancho: 0, descriptor: null, ear: 0, yaw: 0 };
  // la cara más grande es la de quien está frente al torniquete
  const r = res.sort((a: any, b: any) => b.detection.box.width - a.detection.box.width)[0];
  const grandes = res.filter((x: any) => x.detection.box.width > r.detection.box.width * 0.6).length;
  const pts: P[] = r.landmarks.positions;
  const box = r.detection.box;
  return {
    t,
    caras: grandes,
    score: r.detection.score,
    ancho: box.width,
    descriptor: Array.from(r.descriptor as Float32Array, (x) => Math.round(x * 1e5) / 1e5),
    ear: (ear(pts.slice(36, 42)) + ear(pts.slice(42, 48))) / 2,
    yaw: yaw(pts),
    caja: { x: box.x, y: box.y, w: box.width, h: box.height },
  };
}

export async function encenderCamara(video: HTMLVideoElement): Promise<MediaStream> {
  const s = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" }, audio: false });
  video.srcObject = s;
  await video.play();
  return s;
}
