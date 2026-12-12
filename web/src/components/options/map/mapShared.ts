import { useSyncExternalStore } from 'react';

/** Geometría del lienzo del mapa (coordenadas del viewBox). */
export interface MapGeometry {
  W: number;
  H: number;
  L: number;
  T: number;
  B: number;
  xToday: number;
  xExp: number;
  xStrip: number;
  xAxis: number;
  yMin: number;
  yMax: number;
  pToY: (p: number) => number;
  yToP: (y: number) => number;
  dayToX: (d: number) => number;
  xToDay: (x: number) => number;
}

/** Posición SVG y anclaje relativo al contenedor HTML de la misma lectura. */
export interface MapPointer {
  x: number;
  y: number;
  anchorX: number;
  anchorY: number;
  price: number;
  elapsed: number;
}

export interface TooltipInfo {
  price: number;
  date: string;
  movePct: number;
  above: boolean;
  prob: number;
  probHist: number;
  strat?: { label: string; pnl: number; pctOfRisk: number | null };
}

export interface PointerStore {
  get: () => MapPointer | null;
  set: (p: MapPointer | null) => void;
  subscribe: (fn: () => void) => () => void;
}

/**
 * El SVG agrupa los movimientos antes de leer su geometría. Publicar en ese
 * mismo cuadro evita retrasar la mira y el tooltip un segundo frame.
 */
export function createPointerStore(): PointerStore {
  let state: MapPointer | null = null;
  const subs = new Set<() => void>();
  return {
    get: () => state,
    set: (p) => {
      if (state === p) return;
      state = p;
      subs.forEach((fn) => fn());
    },
    subscribe: (fn) => {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
  };
}

export function usePointer(store: PointerStore): MapPointer | null {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
