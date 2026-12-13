import { useEffect, useRef, useState, type CSSProperties } from "react";
import rawData from "../../data/arsenal-trajectory.json";

/* ── Types ─────────────────────────────────────────────────── */

type Vec3 = [number, number, number];

interface GateRaw {
  id: number;
  lapGate: string;
  label: string;
  pos: Vec3;
  axis: Vec3;
  stacked: boolean;
}

interface TrajRaw {
  id: string;
  name: string;
  shortName: string;
  color: string;
  glow: string;
  defaultVisible: boolean;
  duration: number;
  lap1: number;
  lap2: number;
  maxSpeed: number;
  maxTilt: number;
  maxG: number;
  badge: string;
  description: string;
  pts: number[][];
}

interface ArenaDataset {
  meta: {
    course: string;
    gateOuterM: number;
    gateInnerM: number;
    arenaBounds: {
      nMin: number;
      nMax: number;
      eMin: number;
      eMax: number;
      zMax: number;
    };
  };
  gates: GateRaw[];
  trajectories: TrajRaw[];
}

interface GateWorld extends GateRaw {
  worldPos: Vec3;
  worldAxis: Vec3;
  side: Vec3;
  up: Vec3;
}

interface WorldPt {
  t: number;
  pos: Vec3;
  spd: number;
  tilt: number;
  g: number;
  fwd: Vec3;
  up: Vec3;
  right: Vec3;
}

interface SampledPt extends WorldPt {
  tClamped: number;
  finished: boolean;
}

interface TrajWorld extends Omit<TrajRaw, "pts"> {
  worldPts: WorldPt[];
  peakTiltT: number;
  g9tT: number;
}

interface CamMatrix {
  pos: Vec3;
  fwd: Vec3;
  right: Vec3;
  up: Vec3;
  focal: number;
}

type PresetId = "overview" | "topdown" | "chase" | "gate6" | "gate9";

interface CamState {
  target: Vec3;
  yaw: number;
  pitch: number;
  dist: number;
}

interface Renderable {
  depth: number;
  draw: () => void;
}

/* ── Vector math (Right-handed ENU: x=East, y=North, z=Up) ── */

const DATA = rawData as unknown as ArenaDataset;

function neuToWorld(n: number, e: number, u: number): Vec3 {
  return [e, n, u];
}
function add3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}
function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function scale3(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}
function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}
function len3(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}
function norm3(a: Vec3): Vec3 {
  const l = len3(a);
  return l > 1e-9 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 1];
}
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
function lerp3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}
function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/* ── Palette mapped to portfolio instrument tokens ─────────── */

const TRAJ_COLORS: Record<string, string> = {
  race15_real: "#e8c547", // Instrument amber — live flight
  race15_plan: "#4788e8", // Cobalt — planned reference
  hybrid10: "#47e878",    // Active green — 9.85s inverted Split-S
  hybrid8: "#ff6b6b",     // Alert red — 8s physical wall
  lap60: "#8b95b5",       // Slate — Day 1 baseline
};

const INVERTED_COLOR = "#f472b6";

/* ── Precompute geometry once at module load ───────────────── */

const GATE_HO = DATA.meta.gateOuterM * 0.5;
const GATE_HI = DATA.meta.gateInnerM * 0.5;
const NEAR = 0.25;
const FOV_TAN = Math.tan((48 * Math.PI) / 360);

const GATES: GateWorld[] = DATA.gates.map((g) => {
  const worldPos = neuToWorld(g.pos[0], g.pos[1], g.pos[2]);
  const worldAxis = norm3(neuToWorld(g.axis[0], g.axis[1], g.axis[2]));
  const side = norm3(cross3(worldAxis, [0, 0, 1]));
  return { ...g, worldPos, worldAxis, side, up: [0, 0, 1] };
});

const TRAJS: TrajWorld[] = DATA.trajectories.map((tr) => {
  let peakTilt = -1;
  let peakTiltT = 0;
  const g9t = GATES.find((g) => g.lapGate === "9t");
  let g9tDistBest = 1e9;
  let g9tT = 0;

  const worldPts: WorldPt[] = tr.pts.map((p) => {
    const pos = neuToWorld(p[1], p[2], p[3]);
    const fwd = norm3(neuToWorld(p[7], p[8], p[9]));
    const up = norm3(neuToWorld(p[10], p[11], p[12]));
    const right = norm3(cross3(fwd, up));
    if (p[5] > peakTilt && p[0] < tr.lap1) {
      peakTilt = p[5];
      peakTiltT = p[0];
    }
    if (g9t && p[0] < tr.lap1) {
      const d = len3(sub3(pos, g9t.worldPos));
      if (d < g9tDistBest) {
        g9tDistBest = d;
        g9tT = p[0];
      }
    }
    return { t: p[0], pos, spd: p[4], tilt: p[5], g: p[6], fwd, up, right };
  });

  return {
    ...tr,
    color: TRAJ_COLORS[tr.id] ?? tr.color,
    worldPts,
    peakTiltT,
    g9tT,
  };
});

const PRESETS: Record<PresetId, CamState> = {
  overview: { target: [9.5, 2.5, 1.4], yaw: 2.38, pitch: 0.46, dist: 38.0 },
  topdown: { target: [9.5, 2.0, 1.4], yaw: 1.5708, pitch: 1.5, dist: 46.0 },
  chase: { target: [9.5, 2.5, 1.4], yaw: 2.38, pitch: 0.3, dist: 8.4 },
  gate6: { target: [8.6, 2.8, 2.2], yaw: 2.55, pitch: 0.34, dist: 12.5 },
  gate9: { target: [8.2, -16.2, 2.7], yaw: 1.15, pitch: 0.28, dist: 13.5 },
};

const PRESET_LABELS: { id: PresetId; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "topdown", label: "Top-Down" },
  { id: "chase", label: "Chase" },
  { id: "gate6", label: "Gate 6 Split-S" },
  { id: "gate9", label: "Gate 9t/9b" },
];

const SPEEDS = [0.25, 0.5, 1, 2];

function sampleTrajectory(tr: TrajWorld, tQuery: number): SampledPt {
  const pts = tr.worldPts;
  const n = pts.length;
  if (tQuery <= 0) return { ...pts[0], finished: false, tClamped: 0 };
  if (tQuery >= tr.duration) {
    return { ...pts[n - 1], finished: true, tClamped: tr.duration };
  }
  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].t <= tQuery) lo = mid;
    else hi = mid;
  }
  const a = pts[lo];
  const b = pts[hi];
  const dt = b.t - a.t;
  const alpha = dt > 1e-6 ? clamp((tQuery - a.t) / dt, 0, 1) : 0;

  const pos = lerp3(a.pos, b.pos, alpha);
  const up = norm3(lerp3(a.up, b.up, alpha));
  let fwd = lerp3(a.fwd, b.fwd, alpha);
  fwd = norm3(sub3(fwd, scale3(up, dot3(fwd, up))));
  const right = norm3(cross3(fwd, up));
  const tilt = (Math.acos(clamp(up[2], -1, 1)) * 180) / Math.PI;

  return {
    t: tQuery,
    tClamped: tQuery,
    pos,
    spd: lerp(a.spd, b.spd, alpha),
    tilt,
    g: lerp(a.g, b.g, alpha),
    fwd,
    up,
    right,
    finished: false,
  };
}

function nearestGate(worldPos: Vec3): { gate: GateWorld; dist: number } {
  let bestD = 1e9;
  let bestG = GATES[0];
  for (let i = 0; i < GATES.length; i++) {
    const d = len3(sub3(worldPos, GATES[i].worldPos));
    if (d < bestD) {
      bestD = d;
      bestG = GATES[i];
    }
  }
  return { gate: bestG, dist: bestD };
}

/* ── Shared inline style helpers ───────────────────────────── */

const mono: CSSProperties = {
  fontFamily: "var(--font-mono)",
};

function chipStyle(active: boolean, accent?: string): CSSProperties {
  return {
    ...mono,
    fontSize: "0.68rem",
    fontWeight: active ? 600 : 500,
    padding: "0.3rem 0.6rem",
    borderRadius: "4px",
    border: `1px solid ${
      active ? accent ?? "var(--color-accent)" : "var(--color-border)"
    }`,
    background: active ? "var(--color-bg-card-hover)" : "transparent",
    color: active ? "var(--color-text-bright)" : "var(--color-text-muted)",
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    gap: "0.35rem",
    transition: "border-color 0.15s, color 0.15s, background 0.15s",
    whiteSpace: "nowrap",
  };
}

/* ── Component ─────────────────────────────────────────────── */

export function ArsenalTrajectoryViewer() {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // Live 60 fps DOM refs (avoid React re-renders per frame)
  const timeRef = useRef<HTMLSpanElement | null>(null);
  const speedRef = useRef<HTMLSpanElement | null>(null);
  const altRef = useRef<HTMLSpanElement | null>(null);
  const tiltRef = useRef<HTMLSpanElement | null>(null);
  const thrustRef = useRef<HTMLSpanElement | null>(null);
  const gateRef = useRef<HTMLSpanElement | null>(null);
  const scrubberRef = useRef<HTMLInputElement | null>(null);
  const timeCodeRef = useRef<HTMLSpanElement | null>(null);
  const invBadgeRef = useRef<HTMLSpanElement | null>(null);

  // UI state
  const [playing, setPlaying] = useState(true);
  const [ghostRace, setGhostRace] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [preset, setPreset] = useState<PresetId>("overview");
  const [focusedId, setFocusedId] = useState<string>("race15_real");
  const [visibleMap, setVisibleMap] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(TRAJS.map((t) => [t.id, t.defaultVisible]))
  );

  // Mutable animation engine state synced from React state
  const simRef = useRef({
    playing: true,
    ghostRace: true,
    speed: 1,
    simTime: 0,
    focusedId: "race15_real",
    preset: "overview" as PresetId,
    visibleMap: Object.fromEntries(TRAJS.map((t) => [t.id, t.defaultVisible])),
    cam: {
      target: [...PRESETS.overview.target] as Vec3,
      yaw: PRESETS.overview.yaw,
      pitch: PRESETS.overview.pitch,
      dist: PRESETS.overview.dist,
    },
    camGoal: {
      target: [...PRESETS.overview.target] as Vec3,
      yaw: PRESETS.overview.yaw,
      pitch: PRESETS.overview.pitch,
      dist: PRESETS.overview.dist,
    },
    userOrbiting: false,
    rotorPhase: 0,
  });

  useEffect(() => {
    simRef.current.playing = playing;
  }, [playing]);
  useEffect(() => {
    simRef.current.ghostRace = ghostRace;
  }, [ghostRace]);
  useEffect(() => {
    simRef.current.speed = speed;
  }, [speed]);
  useEffect(() => {
    simRef.current.focusedId = focusedId;
  }, [focusedId]);
  useEffect(() => {
    simRef.current.visibleMap = visibleMap;
  }, [visibleMap]);

  function applyPreset(next: PresetId) {
    setPreset(next);
    simRef.current.preset = next;
    if (next !== "chase") {
      const p = PRESETS[next];
      simRef.current.camGoal = {
        target: [...p.target] as Vec3,
        yaw: p.yaw,
        pitch: p.pitch,
        dist: p.dist,
      };
    }
  }

  function jumpToSplitS() {
    const h10 = TRAJS.find((t) => t.id === "hybrid10");
    if (h10) {
      setVisibleMap((prev) => ({ ...prev, hybrid10: true }));
      setFocusedId("hybrid10");
      simRef.current.simTime = Math.max(0, h10.peakTiltT - 0.85);
      setSpeed(0.5);
      setPlaying(true);
    }
    applyPreset("gate6");
  }

  function jumpToGate9() {
    const foc =
      TRAJS.find((t) => t.id === simRef.current.focusedId) ?? TRAJS[0];
    simRef.current.simTime = Math.max(0, foc.g9tT - 0.9);
    setSpeed(0.5);
    setPlaying(true);
    applyPreset("gate9");
  }

  function toggleTraj(id: string) {
    setVisibleMap((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      // Keep at least one trajectory visible
      if (!Object.values(next).some(Boolean)) {
        next[id] = true;
      }
      if (next[id]) {
        setFocusedId(id);
      } else if (id === focusedId) {
        const firstVis = TRAJS.find((t) => next[t.id]);
        if (firstVis) setFocusedId(firstVis.id);
      }
      return next;
    });
  }

  function focusTraj(id: string) {
    setVisibleMap((prev) => ({ ...prev, [id]: true }));
    setFocusedId(id);
  }

  useEffect(() => {
    const stageEl = stageRef.current;
    const canvasEl = canvasRef.current;
    if (!stageEl || !canvasEl) return;
    const ctx = canvasEl.getContext("2d");
    if (!ctx) return;

    let viewW = 760;
    let viewH = 440;
    let dpr = 1;

    function resizeCanvas() {
      if (!stageEl || !canvasEl || !ctx) return;
      const rect = stageEl.getBoundingClientRect();
      viewW = Math.max(300, Math.floor(rect.width));
      viewH = Math.max(300, Math.floor(rect.height));
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvasEl.width = Math.floor(viewW * dpr);
      canvasEl.height = Math.floor(viewH * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    resizeCanvas();
    const ro = new ResizeObserver(resizeCanvas);
    ro.observe(stageEl);

    function computeCameraMatrix(): CamMatrix {
      const { target, yaw, pitch, dist } = simRef.current.cam;
      const cp = Math.cos(pitch);
      const sp = Math.sin(pitch);
      const sy = Math.sin(yaw);
      const cy = Math.cos(yaw);
      const pos: Vec3 = [
        target[0] + dist * cp * sy,
        target[1] + dist * cp * cy,
        target[2] + dist * sp,
      ];
      const fwd = norm3(sub3(target, pos));
      const worldUp: Vec3 =
        Math.abs(fwd[2]) > 0.992 ? [-sy, -cy, 0] : [0, 0, 1];
      const right = norm3(cross3(fwd, worldUp));
      const up = cross3(right, fwd);
      const focal = (viewH * 0.5) / FOV_TAN;
      return { pos, fwd, right, up, focal };
    }

    function worldToCam(p: Vec3, cam: CamMatrix): Vec3 {
      const r = sub3(p, cam.pos);
      return [dot3(r, cam.right), dot3(r, cam.up), dot3(r, cam.fwd)];
    }

    function camToScreen(c: Vec3, cam: CamMatrix): Vec3 {
      const invZ = cam.focal / c[2];
      return [viewW * 0.5 + c[0] * invZ, viewH * 0.5 - c[1] * invZ, c[2]];
    }

    function projectPoint(p: Vec3, cam: CamMatrix): Vec3 | null {
      const c = worldToCam(p, cam);
      if (c[2] <= NEAR) return null;
      return camToScreen(c, cam);
    }

    function clipAndDrawSegment(
      pA: Vec3,
      pB: Vec3,
      cam: CamMatrix,
      strokeStyle: string,
      lineWidth: number,
      alpha?: number
    ) {
      if (!ctx) return;
      let cA = worldToCam(pA, cam);
      let cB = worldToCam(pB, cam);
      if (cA[2] <= NEAR && cB[2] <= NEAR) return;
      if (cA[2] <= NEAR) {
        const t = (NEAR - cA[2]) / (cB[2] - cA[2]);
        cA = [lerp(cA[0], cB[0], t), lerp(cA[1], cB[1], t), NEAR];
      } else if (cB[2] <= NEAR) {
        const t = (NEAR - cB[2]) / (cA[2] - cB[2]);
        cB = [lerp(cB[0], cA[0], t), lerp(cB[1], cA[1], t), NEAR];
      }
      const sA = camToScreen(cA, cam);
      const sB = camToScreen(cB, cam);
      ctx.save();
      if (alpha !== undefined) ctx.globalAlpha = alpha;
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = lineWidth;
      ctx.beginPath();
      ctx.moveTo(sA[0], sA[1]);
      ctx.lineTo(sB[0], sB[1]);
      ctx.stroke();
      ctx.restore();
    }

    function clipPolyToNear(camPts: Vec3[]): Vec3[] {
      const out: Vec3[] = [];
      const n = camPts.length;
      for (let i = 0; i < n; i++) {
        const a = camPts[i];
        const b = camPts[(i + 1) % n];
        const aIn = a[2] >= NEAR;
        const bIn = b[2] >= NEAR;
        if (aIn) out.push(a);
        if (aIn !== bIn) {
          const t = (NEAR - a[2]) / (b[2] - a[2]);
          out.push([lerp(a[0], b[0], t), lerp(a[1], b[1], t), NEAR]);
        }
      }
      return out;
    }

    function drawQuad3D(
      ptsWorld: Vec3[],
      cam: CamMatrix,
      fillStyle: string | null,
      strokeStyle: string | null,
      lineWidth = 1
    ) {
      if (!ctx) return;
      const camPts = ptsWorld.map((p) => worldToCam(p, cam));
      const clipped = clipPolyToNear(camPts);
      if (clipped.length < 3) return;
      const scr = clipped.map((c) => camToScreen(c, cam));
      ctx.beginPath();
      ctx.moveTo(scr[0][0], scr[0][1]);
      for (let i = 1; i < scr.length; i++) ctx.lineTo(scr[i][0], scr[i][1]);
      ctx.closePath();
      if (fillStyle) {
        ctx.fillStyle = fillStyle;
        ctx.fill();
      }
      if (strokeStyle) {
        ctx.strokeStyle = strokeStyle;
        ctx.lineWidth = lineWidth;
        ctx.stroke();
      }
    }

    function drawFloorGrid(cam: CamMatrix) {
      if (!ctx) return;
      const b = DATA.meta.arenaBounds;
      drawQuad3D(
        [
          neuToWorld(b.nMin, b.eMin, 0),
          neuToWorld(b.nMax, b.eMin, 0),
          neuToWorld(b.nMax, b.eMax, 0),
          neuToWorld(b.nMin, b.eMax, 0),
        ],
        cam,
        "rgba(17, 22, 39, 0.72)",
        "rgba(42, 53, 88, 0.9)",
        1.1
      );

      for (let n = b.nMin; n <= b.nMax; n += 2) {
        const major = n % 10 === 0;
        clipAndDrawSegment(
          neuToWorld(n, b.eMin, 0),
          neuToWorld(n, b.eMax, 0),
          cam,
          major ? "rgba(107, 115, 148, 0.28)" : "rgba(107, 115, 148, 0.09)",
          major ? 1.0 : 0.7
        );
      }
      for (let e = b.eMin; e <= b.eMax; e += 2) {
        const major = e % 10 === 0;
        clipAndDrawSegment(
          neuToWorld(b.nMin, e, 0),
          neuToWorld(b.nMax, e, 0),
          cam,
          major ? "rgba(107, 115, 148, 0.28)" : "rgba(107, 115, 148, 0.09)",
          major ? 1.0 : 0.7
        );
      }

      // Start Pad
      const padS = 0.65;
      drawQuad3D(
        [
          neuToWorld(-padS, -padS, 0.02),
          neuToWorld(padS, -padS, 0.02),
          neuToWorld(padS, padS, 0.02),
          neuToWorld(-padS, padS, 0.02),
        ],
        cam,
        "rgba(71, 232, 120, 0.2)",
        "#47e878",
        1.4
      );
      const padLabel = projectPoint(neuToWorld(0, 0, 0.3), cam);
      if (padLabel) {
        ctx.save();
        ctx.font = "700 9.5px 'JetBrains Mono', monospace";
        ctx.textAlign = "center";
        ctx.fillStyle = "#47e878";
        ctx.fillText("START PAD", padLabel[0], padLabel[1]);
        ctx.restore();
      }

      // North compass arrow
      clipAndDrawSegment(
        neuToWorld(24.8, -0.5, 0.05),
        neuToWorld(27.8, -0.5, 0.05),
        cam,
        "#6b7394",
        1.6
      );
      const compScreen = projectPoint(neuToWorld(28.5, -0.5, 0.15), cam);
      if (compScreen) {
        ctx.save();
        ctx.font = "700 10px 'JetBrains Mono', monospace";
        ctx.textAlign = "center";
        ctx.fillStyle = "#6b7394";
        ctx.fillText("N (+X)", compScreen[0], compScreen[1]);
        ctx.restore();
      }
    }

    function buildGateRenderables(
      cam: CamMatrix,
      activeGateLabel: string | null
    ): Renderable[] {
      const items: Renderable[] = [];
      for (let i = 0; i < GATES.length; i++) {
        const g = GATES[i];
        const c = g.worldPos;
        const s = g.side;
        const u = g.up;
        const isNear = g.label === activeGateLabel;
        const pt = (ds: number, du: number): Vec3 =>
          add3(add3(c, scale3(s, ds)), scale3(u, du));

        const oBL = pt(-GATE_HO, -GATE_HO);
        const oBR = pt(GATE_HO, -GATE_HO);
        const oTR = pt(GATE_HO, GATE_HO);
        const oTL = pt(-GATE_HO, GATE_HO);
        const iBL = pt(-GATE_HI, -GATE_HI);
        const iBR = pt(GATE_HI, -GATE_HI);
        const iTR = pt(GATE_HI, GATE_HI);
        const iTL = pt(-GATE_HI, GATE_HI);

        const camC = worldToCam(c, cam);
        if (camC[2] <= -3.0) continue;

        const viewDir = norm3(sub3(cam.pos, c));
        const facing = Math.abs(dot3(viewDir, g.worldAxis));
        const shade = 0.62 + 0.38 * facing;
        const rCol = Math.round((isNear ? 245 : 215) * shade);
        const gCol = Math.round((isNear ? 88 : 54) * shade);
        const bCol = Math.round((isNear ? 68 : 66) * shade);
        const frameFill = `rgba(${rCol}, ${gCol}, ${bCol}, ${
          isNear ? 0.92 : 0.8
        })`;
        const frameEdge = isNear ? "#e8c547" : "rgba(232, 236, 244, 0.35)";

        const bars: Vec3[][] = [
          [oTL, oTR, iTR, iTL],
          [iBL, iBR, oBR, oBL],
          [oBL, iBL, iTL, oTL],
          [iBR, oBR, oTR, iTR],
        ];

        items.push({
          depth: camC[2],
          draw: () => {
            if (!ctx) return;
            if (g.lapGate !== "9t") {
              const floorC: Vec3 = [c[0], c[1], 0.03];
              const tip = add3(floorC, scale3(g.worldAxis, 1.4));
              const back = add3(floorC, scale3(g.worldAxis, -0.5));
              const wingL = add3(
                add3(floorC, scale3(g.worldAxis, 0.85)),
                scale3(s, -0.36)
              );
              const wingR = add3(
                add3(floorC, scale3(g.worldAxis, 0.85)),
                scale3(s, 0.36)
              );
              clipAndDrawSegment(
                back,
                tip,
                cam,
                "rgba(232, 92, 74, 0.45)",
                1.4
              );
              clipAndDrawSegment(
                wingL,
                tip,
                cam,
                "rgba(232, 92, 74, 0.45)",
                1.2
              );
              clipAndDrawSegment(
                wingR,
                tip,
                cam,
                "rgba(232, 92, 74, 0.45)",
                1.2
              );
            }

            for (let b = 0; b < 4; b++) {
              drawQuad3D(bars[b], cam, frameFill, frameEdge, isNear ? 1.3 : 0.7);
            }

            const innerLoop = [iBL, iBR, iTR, iTL];
            for (let k = 0; k < 4; k++) {
              clipAndDrawSegment(
                innerLoop[k],
                innerLoop[(k + 1) % 4],
                cam,
                isNear ? "#ffffff" : "rgba(232, 236, 244, 0.75)",
                isNear ? 2.1 : 1.25
              );
            }

            const labelPos = pt(0, GATE_HO + (g.lapGate === "9t" ? 0.55 : 0.42));
            const scr = projectPoint(labelPos, cam);
            if (scr && scr[2] < 72) {
              ctx.save();
              ctx.font = "700 10px 'JetBrains Mono', monospace";
              const txt = g.label;
              const tw = ctx.measureText(txt).width + 9;
              const x = scr[0] - tw * 0.5;
              const y = scr[1] - 9;
              ctx.fillStyle = isNear
                ? "rgba(232, 197, 71, 0.95)"
                : "rgba(10, 14, 26, 0.85)";
              ctx.strokeStyle = isNear ? "#e8c547" : "#2a3558";
              ctx.lineWidth = 1;
              ctx.fillRect(x, y, tw, 16);
              ctx.strokeRect(x, y, tw, 16);
              ctx.fillStyle = isNear ? "#0a0e1a" : "#e8ecf4";
              ctx.textAlign = "center";
              ctx.textBaseline = "middle";
              ctx.fillText(txt, scr[0], y + 8.5);
              ctx.restore();
            }
          },
        });
      }
      return items;
    }

    function drawTrajectoryPreviewRibbons(cam: CamMatrix) {
      if (!ctx) return;
      const st = simRef.current;
      for (let ti = 0; ti < TRAJS.length; ti++) {
        const tr = TRAJS[ti];
        if (!st.visibleMap[tr.id]) continue;
        const isFocused = tr.id === st.focusedId;
        const pts = tr.worldPts;

        ctx.save();
        ctx.strokeStyle = tr.color;
        ctx.lineWidth = isFocused ? 1.8 : 1.1;
        ctx.globalAlpha = isFocused ? 0.34 : 0.16;
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < pts.length; i += 2) {
          const s = projectPoint(pts[i].pos, cam);
          if (!s) {
            started = false;
            continue;
          }
          if (!started) {
            ctx.moveTo(s[0], s[1]);
            started = true;
          } else {
            ctx.lineTo(s[0], s[1]);
          }
        }
        ctx.stroke();
        ctx.restore();
      }
    }

    function drawActiveTrail(tr: TrajWorld, curTime: number, cam: CamMatrix) {
      const isFocused = tr.id === simRef.current.focusedId;
      const trailDur = tr.id === "lap60" ? 8.0 : 3.2;
      const tEnd = Math.min(curTime, tr.duration);
      const tStart = Math.max(0, tEnd - trailDur);
      if (tEnd <= 0.02) return;

      const pts = tr.worldPts;
      for (let i = 1; i < pts.length; i++) {
        const p0 = pts[i - 1];
        const p1 = pts[i];
        if (p1.t < tStart) continue;
        if (p0.t > tEnd) break;
        const frac = clamp((p1.t - tStart) / Math.max(0.05, tEnd - tStart), 0, 1);
        const inverted = p1.tilt > 85.0;
        const col = inverted ? INVERTED_COLOR : tr.color;
        const lw = (isFocused ? 3.2 : 2.1) * (0.35 + 0.65 * frac);
        clipAndDrawSegment(p0.pos, p1.pos, cam, col, lw, 0.15 + 0.85 * frac);
      }
    }

    function buildDroneRenderable(
      tr: TrajWorld,
      sample: SampledPt,
      cam: CamMatrix
    ): Renderable | null {
      const camC = worldToCam(sample.pos, cam);
      if (camC[2] <= NEAR) return null;
      const isFocused = tr.id === simRef.current.focusedId;
      const inverted = sample.tilt > 85.0;

      return {
        depth: camC[2] - 0.15,
        draw: () => {
          if (!ctx) return;
          const p = sample.pos;
          const f = sample.fwd;
          const r = sample.right;
          const u = sample.up;

          const shadowScr = projectPoint([p[0], p[1], 0.03], cam);
          if (shadowScr) {
            ctx.save();
            ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
            ctx.beginPath();
            ctx.ellipse(shadowScr[0], shadowScr[1], 6, 3, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }

          if (isFocused) {
            clipAndDrawSegment(
              p,
              [p[0], p[1], 0.03],
              cam,
              "rgba(107, 115, 148, 0.28)",
              1.0
            );
          }

          const arm = isFocused ? 0.54 : 0.44;
          const dirs: Vec3[] = [
            norm3(add3(f, r)),
            norm3(sub3(f, r)),
            norm3(sub3(scale3(f, -1), r)),
            norm3(add3(scale3(f, -1), r)),
          ];
          const motors = dirs.map((d) => add3(p, scale3(d, arm)));

          // Camera frustum cone
          const frustLen = isFocused ? 1.55 : 1.05;
          const frustW = frustLen * 0.44;
          const frustH = frustLen * 0.28;
          const fc = add3(p, scale3(f, frustLen));
          const fTL = add3(add3(fc, scale3(r, -frustW)), scale3(u, frustH));
          const fTR = add3(add3(fc, scale3(r, frustW)), scale3(u, frustH));
          const fBR = add3(add3(fc, scale3(r, frustW)), scale3(u, -frustH));
          const fBL = add3(add3(fc, scale3(r, -frustW)), scale3(u, -frustH));
          const frustCol = inverted
            ? "rgba(244, 114, 182, 0.55)"
            : "rgba(200, 205, 216, 0.35)";
          clipAndDrawSegment(p, fTL, cam, frustCol, 0.9);
          clipAndDrawSegment(p, fTR, cam, frustCol, 0.9);
          clipAndDrawSegment(p, fBR, cam, frustCol, 0.9);
          clipAndDrawSegment(p, fBL, cam, frustCol, 0.9);
          drawQuad3D(
            [fTL, fTR, fBR, fBL],
            cam,
            inverted ? "rgba(244, 114, 182, 0.12)" : "rgba(232, 197, 71, 0.05)",
            frustCol,
            0.8
          );

          // Thrust vector
          const plumeLen = clamp(sample.g * 0.32, 0.25, 1.3);
          clipAndDrawSegment(
            p,
            add3(p, scale3(u, -plumeLen)),
            cam,
            inverted ? INVERTED_COLOR : tr.color,
            isFocused ? 2.1 : 1.4,
            0.75
          );

          // X-frame arms
          clipAndDrawSegment(
            motors[0],
            motors[2],
            cam,
            "#e8ecf4",
            isFocused ? 2.6 : 1.8
          );
          clipAndDrawSegment(
            motors[1],
            motors[3],
            cam,
            "#e8ecf4",
            isFocused ? 2.6 : 1.8
          );

          // Rotor discs
          const propR = arm * 0.45;
          for (let m = 0; m < 4; m++) {
            const mc = motors[m];
            const isFront = m < 2;
            const bladeAngle = simRef.current.rotorPhase + m * 1.1;
            const bDir = add3(
              scale3(f, Math.cos(bladeAngle)),
              scale3(r, Math.sin(bladeAngle))
            );
            clipAndDrawSegment(
              add3(mc, scale3(bDir, -propR)),
              add3(mc, scale3(bDir, propR)),
              cam,
              isFront ? (inverted ? INVERTED_COLOR : tr.color) : "#c8cdd8",
              isFocused ? 2.0 : 1.3
            );
            const ms = projectPoint(mc, cam);
            if (ms) {
              const rad = clamp((cam.focal / ms[2]) * propR * 0.7, 2.0, 10);
              ctx.save();
              ctx.strokeStyle = isFront
                ? inverted
                  ? INVERTED_COLOR
                  : tr.color
                : "rgba(200, 205, 216, 0.55)";
              ctx.lineWidth = 1.1;
              ctx.beginPath();
              ctx.arc(ms[0], ms[1], rad, 0, Math.PI * 2);
              ctx.stroke();
              ctx.restore();
            }
          }

          // Center marker & tag
          const centerScr = projectPoint(p, cam);
          if (centerScr) {
            ctx.save();
            ctx.fillStyle = inverted ? INVERTED_COLOR : tr.color;
            ctx.strokeStyle = "#0a0e1a";
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.arc(centerScr[0], centerScr[1], isFocused ? 4.8 : 3.6, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();

            ctx.font = "700 9.5px 'JetBrains Mono', monospace";
            const tag = inverted
              ? `${tr.shortName} · INV ${sample.tilt.toFixed(0)}°`
              : tr.shortName;
            const tw = ctx.measureText(tag).width + 9;
            const lx = centerScr[0] - tw * 0.5;
            const ly = centerScr[1] - 22;
            ctx.fillStyle = inverted
              ? "rgba(244, 114, 182, 0.92)"
              : "rgba(10, 14, 26, 0.86)";
            ctx.strokeStyle = inverted ? "#ffffff" : tr.color;
            ctx.lineWidth = 1;
            ctx.fillRect(lx, ly, tw, 15);
            ctx.strokeRect(lx, ly, tw, 15);
            ctx.fillStyle = inverted ? "#0a0e1a" : "#e8ecf4";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(tag, centerScr[0], ly + 8);
            ctx.restore();
          }
        },
      };
    }

    function getMaxDuration(): number {
      const st = simRef.current;
      const foc = TRAJS.find((t) => t.id === st.focusedId) ?? TRAJS[0];
      if (!st.ghostRace) return foc.duration;
      const vis = TRAJS.filter((t) => st.visibleMap[t.id]);
      if (!vis.length) return foc.duration;
      const nonSlow = vis.filter((t) => t.id !== "lap60");
      if (st.focusedId === "lap60" || !nonSlow.length) {
        return Math.max(...vis.map((t) => t.duration));
      }
      return Math.max(...nonSlow.map((t) => t.duration));
    }

    // Pointer orbit/pan/zoom handlers
    let pointerActive = false;
    let pointerMode: "orbit" | "pan" = "orbit";
    let lastX = 0;
    let lastY = 0;
    let pinchDist = 0;

    const onPointerDown = (e: PointerEvent) => {
      pointerActive = true;
      pointerMode = e.shiftKey || e.button === 2 ? "pan" : "orbit";
      lastX = e.clientX;
      lastY = e.clientY;
      simRef.current.userOrbiting = true;
      stageEl.setPointerCapture(e.pointerId);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!pointerActive) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      const st = simRef.current;
      if (pointerMode === "orbit") {
        st.camGoal.yaw -= dx * 0.007;
        st.camGoal.pitch = clamp(st.camGoal.pitch + dy * 0.006, 0.05, 1.53);
        st.cam.yaw = st.camGoal.yaw;
        st.cam.pitch = st.camGoal.pitch;
      } else {
        const cam = computeCameraMatrix();
        const panScale = st.cam.dist * 0.0016;
        const move = add3(
          scale3(cam.right, -dx * panScale),
          scale3(cam.up, dy * panScale)
        );
        st.camGoal.target = add3(st.camGoal.target, move);
        st.cam.target = [...st.camGoal.target] as Vec3;
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!pointerActive) return;
      pointerActive = false;
      simRef.current.userOrbiting = false;
      try {
        stageEl.releasePointerCapture(e.pointerId);
      } catch {
        // ignore if pointer already released
      }
    };

    const onContextMenu = (e: MouseEvent) => e.preventDefault();

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = Math.exp(e.deltaY * 0.0011);
      simRef.current.camGoal.dist = clamp(
        simRef.current.camGoal.dist * factor,
        5.5,
        78.0
      );
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        pinchDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && pinchDist > 0) {
        const d = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        const factor = pinchDist / Math.max(10, d);
        simRef.current.camGoal.dist = clamp(
          simRef.current.camGoal.dist * factor,
          5.5,
          78.0
        );
        pinchDist = d;
      }
    };

    stageEl.addEventListener("pointerdown", onPointerDown);
    stageEl.addEventListener("pointermove", onPointerMove);
    stageEl.addEventListener("pointerup", onPointerUp);
    stageEl.addEventListener("pointercancel", onPointerUp);
    stageEl.addEventListener("contextmenu", onContextMenu);
    stageEl.addEventListener("wheel", onWheel, { passive: false });
    stageEl.addEventListener("touchstart", onTouchStart, { passive: true });
    stageEl.addEventListener("touchmove", onTouchMove, { passive: true });

    // Animation loop
    let rafId = 0;
    let lastTs = performance.now();

    function frame(now: number) {
      if (!ctx) return;
      const dt = Math.min(0.05, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;

      const st = simRef.current;
      const maxD = getMaxDuration();
      if (st.playing) {
        st.simTime += dt * st.speed;
        if (st.simTime > maxD + 1.1) st.simTime = 0;
        st.rotorPhase += dt * 36.0;
      }

      const focusedTr = TRAJS.find((t) => t.id === st.focusedId) ?? TRAJS[0];
      const focusedSample = sampleTrajectory(focusedTr, st.simTime);

      if (st.preset === "chase") {
        const backHoriz = norm3([focusedSample.fwd[0], focusedSample.fwd[1], 0]);
        st.camGoal.target = add3(
          focusedSample.pos,
          scale3(focusedSample.fwd, 1.4)
        );
        if (!st.userOrbiting) {
          const behindYaw = Math.atan2(-backHoriz[0], -backHoriz[1]);
          let dYaw = behindYaw - st.camGoal.yaw;
          while (dYaw > Math.PI) dYaw -= Math.PI * 2;
          while (dYaw < -Math.PI) dYaw += Math.PI * 2;
          st.camGoal.yaw += dYaw * Math.min(1, dt * 4.2);
          st.camGoal.pitch = 0.28;
          st.camGoal.dist = 8.4;
        }
      }

      const kCam = 1 - Math.exp(-dt * 8.5);
      st.cam.target = lerp3(st.cam.target, st.camGoal.target, kCam);
      st.cam.yaw = lerp(st.cam.yaw, st.camGoal.yaw, kCam);
      st.cam.pitch = lerp(st.cam.pitch, st.camGoal.pitch, kCam);
      st.cam.dist = lerp(st.cam.dist, st.camGoal.dist, kCam);

      ctx.clearRect(0, 0, viewW, viewH);
      const cam = computeCameraMatrix();

      drawFloorGrid(cam);
      drawTrajectoryPreviewRibbons(cam);

      const activeDrones = st.ghostRace
        ? TRAJS.filter((t) => st.visibleMap[t.id])
        : [focusedTr];

      const activeSamples = activeDrones.map((tr) => ({
        tr,
        sample: sampleTrajectory(tr, st.simTime),
      }));

      activeSamples.forEach(({ tr }) => drawActiveTrail(tr, st.simTime, cam));

      const near = nearestGate(focusedSample.pos);
      const highlightGate = near.dist < 4.5 ? near.gate.label : null;
      const renderables = buildGateRenderables(cam, highlightGate);
      activeSamples.forEach(({ tr, sample }) => {
        const r = buildDroneRenderable(tr, sample, cam);
        if (r) renderables.push(r);
      });

      renderables.sort((a, b) => b.depth - a.depth);
      for (let i = 0; i < renderables.length; i++) renderables[i].draw();

      // Update live instrument readouts via DOM refs
      const inv = focusedSample.tilt > 85.0;
      const lapStr = focusedSample.finished
        ? "FIN"
        : focusedSample.tClamped < focusedTr.lap1
          ? "L1"
          : "L2";

      if (timeRef.current) timeRef.current.textContent = `${st.simTime.toFixed(2)} s`;
      if (speedRef.current) speedRef.current.textContent = `${focusedSample.spd.toFixed(1)} m/s`;
      if (altRef.current) altRef.current.textContent = `${focusedSample.pos[2].toFixed(2)} m`;
      if (tiltRef.current) {
        tiltRef.current.textContent = `${focusedSample.tilt.toFixed(1)}°`;
        tiltRef.current.style.color = inv
          ? INVERTED_COLOR
          : "var(--color-text-bright)";
      }
      if (thrustRef.current) thrustRef.current.textContent = `${focusedSample.g.toFixed(2)} g`;
      if (gateRef.current) gateRef.current.textContent = `${near.gate.label} · ${lapStr}`;
      if (invBadgeRef.current) {
        invBadgeRef.current.style.display = inv ? "inline-flex" : "none";
        if (inv) {
          invBadgeRef.current.textContent = `INVERTED ${focusedSample.tilt.toFixed(1)}°`;
        }
      }
      if (scrubberRef.current) {
        scrubberRef.current.max = maxD.toFixed(2);
        scrubberRef.current.value = clamp(st.simTime, 0, maxD).toFixed(2);
      }
      if (timeCodeRef.current) {
        timeCodeRef.current.textContent = `${st.simTime.toFixed(1)} / ${maxD.toFixed(1)} s`;
      }

      rafId = requestAnimationFrame(frame);
    }

    rafId = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      stageEl.removeEventListener("pointerdown", onPointerDown);
      stageEl.removeEventListener("pointermove", onPointerMove);
      stageEl.removeEventListener("pointerup", onPointerUp);
      stageEl.removeEventListener("pointercancel", onPointerUp);
      stageEl.removeEventListener("contextmenu", onContextMenu);
      stageEl.removeEventListener("wheel", onWheel);
      stageEl.removeEventListener("touchstart", onTouchStart);
      stageEl.removeEventListener("touchmove", onTouchMove);
    };
  }, []);

  const focusedTraj = TRAJS.find((t) => t.id === focusedId) ?? TRAJS[0];

  return (
    <div
      style={{
        margin: "2rem 0",
        background: "var(--color-bg-card)",
        border: "1px solid var(--color-border)",
        borderRadius: "var(--radius-lg)",
        overflow: "hidden",
      }}
    >
      {/* Top header + camera presets */}
      <div
        style={{
          padding: "0.75rem 1rem",
          background: "var(--color-bg-raised)",
          borderBottom: "1px solid var(--color-border)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "0.6rem",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "0.6rem" }}>
          <span
            style={{
              ...mono,
              fontSize: "0.7rem",
              fontWeight: 700,
              color: "var(--color-text-bright)",
              textTransform: "uppercase",
              letterSpacing: "0.08em",
            }}
          >
            Arsenal-1 · 3D Telemetry
          </span>
          <span
            style={{
              ...mono,
              fontSize: "0.64rem",
              color: "var(--color-text-muted)",
            }}
          >
            11 walked gates · 44 × 22 m
          </span>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.35rem" }}>
          {PRESET_LABELS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => applyPreset(p.id)}
              style={chipStyle(preset === p.id)}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {/* Trajectory toggles + quick jumps */}
      <div
        style={{
          padding: "0.6rem 1rem",
          background: "var(--color-bg-raised)",
          borderBottom: "1px solid var(--color-border)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "0.5rem",
        }}
      >
        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.35rem" }}>
          {TRAJS.map((tr) => {
            const vis = Boolean(visibleMap[tr.id]);
            const isFoc = tr.id === focusedId;
            return (
              <button
                key={tr.id}
                type="button"
                title={`${tr.name} — Click to toggle; double-click to focus`}
                onClick={() => toggleTraj(tr.id)}
                onDoubleClick={() => focusTraj(tr.id)}
                style={chipStyle(vis, isFoc ? tr.color : "var(--color-border-bright)")}
              >
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: "50%",
                    background: tr.color,
                    opacity: vis ? 1 : 0.3,
                  }}
                />
                <span>{tr.shortName}</span>
                {isFoc && (
                  <span style={{ color: tr.color, fontSize: "0.6rem" }}>●</span>
                )}
              </button>
            );
          })}
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.35rem" }}>
          <button
            type="button"
            onClick={() => setGhostRace((v) => !v)}
            style={chipStyle(ghostRace)}
          >
            Ghost Race: {ghostRace ? "ON" : "OFF"}
          </button>
          <button
            type="button"
            onClick={jumpToSplitS}
            style={chipStyle(false)}
          >
            Jump: Split-S
          </button>
          <button
            type="button"
            onClick={jumpToGate9}
            style={chipStyle(false)}
          >
            Jump: Gate 9
          </button>
        </div>
      </div>

      {/* 3D Canvas Stage */}
      <div
        ref={stageRef}
        style={{
          position: "relative",
          width: "100%",
          height: "clamp(320px, 52vw, 460px)",
          background: "var(--color-bg)",
          cursor: "grab",
          touchAction: "none",
          userSelect: "none",
        }}
      >
        <canvas
          ref={canvasRef}
          style={{ width: "100%", height: "100%", display: "block" }}
        />

        {/* Top-left focused run readout */}
        <div
          style={{
            position: "absolute",
            top: 10,
            left: 10,
            pointerEvents: "none",
            display: "flex",
            alignItems: "center",
            gap: "0.5rem",
            flexWrap: "wrap",
            padding: "0.35rem 0.6rem",
            background: "rgba(10, 14, 26, 0.86)",
            border: "1px solid var(--color-border)",
            borderRadius: "4px",
          }}
        >
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: "50%",
              background: focusedTraj.color,
            }}
          />
          <span
            style={{
              ...mono,
              fontSize: "0.7rem",
              fontWeight: 600,
              color: "var(--color-text-bright)",
            }}
          >
            {focusedTraj.name}
          </span>
          <span
            style={{
              ...mono,
              fontSize: "0.62rem",
              color: "var(--color-text-muted)",
            }}
          >
            {focusedTraj.badge}
          </span>
          <span
            ref={invBadgeRef}
            style={{
              ...mono,
              display: "none",
              fontSize: "0.62rem",
              fontWeight: 700,
              padding: "1px 6px",
              borderRadius: "3px",
              background: "rgba(244, 114, 182, 0.18)",
              border: `1px solid ${INVERTED_COLOR}`,
              color: INVERTED_COLOR,
            }}
          >
            INVERTED
          </span>
        </div>

        {/* Bottom-left interaction hint */}
        <div
          style={{
            position: "absolute",
            bottom: 8,
            left: 10,
            pointerEvents: "none",
            ...mono,
            fontSize: "0.6rem",
            color: "var(--color-text-muted)",
            background: "rgba(10, 14, 26, 0.72)",
            padding: "2px 6px",
            borderRadius: "3px",
          }}
        >
          Drag: orbit · Shift+Drag: pan · Scroll: zoom
        </div>
      </div>

      {/* Live Instrument Readout Strip */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(105px, 1fr))",
          borderTop: "1px solid var(--color-border)",
          background: "var(--color-bg-raised)",
        }}
      >
        {[
          { label: "Elapsed", ref: timeRef, init: "0.00 s" },
          { label: "Speed", ref: speedRef, init: "0.0 m/s" },
          { label: "Alt AGL", ref: altRef, init: "0.00 m" },
          { label: "Tilt", ref: tiltRef, init: "0.0°" },
          { label: "Thrust", ref: thrustRef, init: "1.00 g" },
          { label: "Gate / Lap", ref: gateRef, init: "G1 · L1" },
        ].map((item, idx) => (
          <div
            key={item.label}
            style={{
              padding: "0.55rem 0.75rem",
              borderLeft: idx > 0 ? "1px solid var(--color-border)" : "none",
              borderBottom: "1px solid var(--color-border)",
            }}
          >
            <div
              style={{
                ...mono,
                fontSize: "0.56rem",
                textTransform: "uppercase",
                letterSpacing: "0.09em",
                color: "var(--color-text-muted)",
              }}
            >
              {item.label}
            </div>
            <span
              ref={item.ref}
              style={{
                ...mono,
                fontSize: "0.82rem",
                fontWeight: 700,
                color: "var(--color-text-bright)",
              }}
            >
              {item.init}
            </span>
          </div>
        ))}
      </div>

      {/* Playback Controls */}
      <div
        style={{
          padding: "0.65rem 1rem",
          background: "var(--color-bg-card)",
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "0.6rem",
        }}
      >
        <button
          type="button"
          onClick={() => setPlaying((p) => !p)}
          style={chipStyle(playing)}
        >
          {playing ? "Pause" : "Play"}
        </button>
        <button
          type="button"
          onClick={() => {
            simRef.current.simTime = 0;
            setPlaying(true);
          }}
          style={chipStyle(false)}
        >
          Reset
        </button>

        <input
          ref={scrubberRef}
          type="range"
          min={0}
          max={30.46}
          step={0.05}
          defaultValue={0}
          aria-label="Flight timeline scrubber"
          onInput={(e) => {
            simRef.current.simTime =
              parseFloat((e.target as HTMLInputElement).value) || 0;
          }}
          style={{
            flex: "1 1 160px",
            accentColor: "var(--color-accent)",
            cursor: "pointer",
          }}
        />

        <span
          ref={timeCodeRef}
          style={{
            ...mono,
            fontSize: "0.68rem",
            color: "var(--color-text-muted)",
            minWidth: "88px",
            textAlign: "right",
          }}
        >
          0.0 / 30.5 s
        </span>

        <div style={{ display: "flex", gap: "0.25rem" }}>
          {SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setSpeed(s)}
              style={chipStyle(speed === s)}
            >
              {s}×
            </button>
          ))}
        </div>
      </div>

      {/* Caption footer */}
      <div
        style={{
          padding: "0.55rem 1rem",
          borderTop: "1px solid var(--color-border)",
          background: "var(--color-bg-raised)",
          ...mono,
          fontSize: "0.68rem",
          color: "var(--color-text-muted)",
          lineHeight: 1.5,
        }}
      >
        Real walked Arsenal-1 gate map (<code>pq1_walked_frodo_0212</code>) with
        live Gimli <code>0100_auto</code> telemetry vs. planned reference,{" "}
        <code>hybrid10</code> inverted Split-S, <code>hybrid8</code> saturation
        limit, and Day 1 <code>lap60</code> baseline. Magenta segments mark{" "}
        &gt;85° inverted attitude.
      </div>
    </div>
  );
}
