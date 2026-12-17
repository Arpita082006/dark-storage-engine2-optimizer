import Database from 'better-sqlite3';
import { loadGraph } from '../graph/loadGraph.js';
import { dijkstra } from '../graph/dijkstra.js';
import { loadPlacementSnapshot } from './snapshot.js';
import { evaluateBin } from './filter.js';
import { scoreCandidate, FactorBreakdown } from './score.js';

export interface RecommendOptions {
  sku: string;
  qty: number;
  allow_partial?: boolean;
  include_all?: boolean;
  max_alternatives?: number;
}

export interface ScoredCandidate {
  bin_code: string;
  shelf_code: string;
  level: number;
  capacity: number;
  current_qty: number;
  current_sku: string | null;
  free_capacity: number;
  can_fit_full: boolean;
  suggested_qty: number;
  distance: number;
  distance_unit: 'm';
  score: number;
  breakdown: FactorBreakdown[];
  reason: string;
}

export interface SplitPlanItem {
  bin_code: string;
  qty: number;
}

export interface AllBinsItem {
  bin_code: string;
  valid: boolean;
  reason?: string;
  score?: number;
}

export interface RecommendationResponse {
  requested_qty: number;
  generated_at: string;
  scoring: {
    weights: Record<string, number>;
    velocity_applied: boolean;
    velocity_note: string;
  };
  recommended: ScoredCandidate | null;
  alternatives: ScoredCandidate[];
  split_plan: SplitPlanItem[];
  split_plan_complete: boolean;
  rejected_summary: Record<string, number>;
  all_bins?: AllBinsItem[];
}

function describeFactor(factor: FactorBreakdown['factor'], dist: number): string {
  switch (factor) {
    case 'distance':
      return `close to receiving (${dist.toFixed(1)} m)`;
    case 'utilization':
      return 'good capacity utilization';
    case 'affinity':
      return 'matches nearby product category';
    case 'consolidation':
      return 'supports SKU consolidation';
    case 'velocity':
      return 'suited for pick velocity';
    default:
      return 'balanced placement';
  }
}

function buildReasonText(
  candidate: {
    breakdown: FactorBreakdown[];
    distance: number;
    can_fit_full: boolean;
    current_sku: string | null;
    current_qty: number;
    capacity: number;
    free_capacity: number;
    level: number;
  },
  isConsolidation: boolean,
  rank: number,
  recommendedDistance?: number
): string {
  const sorted = [...candidate.breakdown].sort((a, b) => b.contribution - a.contribution);
  const distanceTied = recommendedDistance !== undefined && Math.abs(candidate.distance - recommendedDistance) < 0.001;
  const primary = (rank > 0 && distanceTied && sorted[0]?.factor === 'distance')
    ? (sorted.find((f) => f.factor !== 'distance') ?? sorted[0])
    : sorted[0];
  const secondary = sorted.find((f) => f.factor !== primary.factor && f.contribution > 0);

  const parts: string[] = [];
  const prefix = rank === 0 ? 'Best match' : `Alternative ${rank}`;

  if (isConsolidation) {
    parts.push(
      candidate.can_fit_full
        ? 'same SKU already stored here and full quantity fits'
        : 'same SKU already stored here with partial-fit capacity'
    );
    if (primary.factor !== 'consolidation') {
      parts.push(describeFactor(primary.factor, candidate.distance));
    } else if (secondary) {
      parts.push(describeFactor(secondary.factor, candidate.distance));
    }
  } else {
    parts.push(describeFactor(primary.factor, candidate.distance));
    if (secondary) parts.push(describeFactor(secondary.factor, candidate.distance));
  }

  parts.push(`level ${candidate.level}, ${candidate.free_capacity}/${candidate.capacity} free`);

  const mentionsDistance = primary.factor === 'distance' || secondary?.factor === 'distance';
  if (!mentionsDistance) {
    parts.push(distanceTied ? `same distance (${candidate.distance.toFixed(1)} m)` : `${candidate.distance.toFixed(1)} m from receiving`);
  } else if (rank > 0 && distanceTied) {
    parts.push('same distance as best match');
  }

  return `${prefix}: ${parts.join('; ')}.`;
}

export function recommendPlacement(
  db: Database.Database,
  opts: RecommendOptions
): RecommendationResponse {
  const { sku, qty, allow_partial = true, include_all = false, max_alternatives = 10 } = opts;

  const snapshot = loadPlacementSnapshot(db, sku);
  const graph = loadGraph(db);
  const { distances } = dijkstra('DOCK', graph);

  // Compute maxDist from DOCK to any shelf node
  let maxDist = 1;
  for (const b of snapshot.bins) {
    const d = distances.get(b.nav_node_id);
    if (d !== undefined && d !== Infinity && d > maxDist) {
      maxDist = d;
    }
  }

  // Pre-calculate which shelves hold this SKU
  const shelvesHoldingSku = new Set<string>();
  for (const b of snapshot.bins) {
    if (b.current_sku && b.current_sku.toUpperCase() === sku.toUpperCase() && b.current_qty > 0) {
      shelvesHoldingSku.add(b.shelf_code);
    }
  }

  // Velocity calculations
  const skuPickedUnits = snapshot.pickHistory.get(sku.toUpperCase()) ?? 0;
  const totalPickHistorySkus = snapshot.pickHistory.size;
  let skusWithStrictlyFewerPicks = 0;
  for (const picked of snapshot.pickHistory.values()) {
    if (picked < skuPickedUnits) {
      skusWithStrictlyFewerPicks++;
    }
  }

  const rejectedSummary: Record<string, number> = {
    SKU_CONFLICT: 0,
    BIN_BLOCKED: 0,
    BIN_DAMAGED: 0,
    SHELF_UNAVAILABLE: 0,
    STORAGE_CLASS_MISMATCH: 0,
    BIN_FULL: 0,
    INSUFFICIENT_CAPACITY: 0,
    RECOUNT_REQUIRED: 0
  };

  const allBinsList: AllBinsItem[] = [];
  const validCandidates: ScoredCandidate[] = [];
  let scoringMeta: { weights: Record<string, number>; velocity_applied: boolean; velocity_note: string } | null = null;

  for (const bin of snapshot.bins) {
    const filterRes = evaluateBin(bin, snapshot.product, qty, allow_partial);

    if (!filterRes.valid) {
      rejectedSummary[filterRes.reason] = (rejectedSummary[filterRes.reason] || 0) + 1;
      if (include_all) {
        allBinsList.push({
          bin_code: bin.bin_code,
          valid: false,
          reason: filterRes.reason
        });
      }
      continue;
    }

    // Bin is valid
    const dist = distances.get(bin.nav_node_id) ?? 0;

    // Neighbours at the same nav node
    const nodeBins = snapshot.binsByNode.get(bin.nav_node_id) || [];
    const occupiedNeighbours = nodeBins.filter(o => o.bin_code !== bin.bin_code && o.current_qty > 0);
    const sameCategoryCount = occupiedNeighbours.filter(o => o.current_category === snapshot.product.category).length;

    const isConsolidation = Boolean(bin.current_sku && bin.current_sku.toUpperCase() === sku.toUpperCase());

    const scoreRes = scoreCandidate({
      distFromDock: dist,
      maxDist,
      currentSku: bin.current_sku,
      productSku: sku,
      canFitFull: filterRes.can_fit_full,
      shelfHoldsSku: shelvesHoldingSku.has(bin.shelf_code),
      currentQty: bin.current_qty,
      suggestedQty: filterRes.suggested_qty,
      capacity: bin.capacity,
      sameCategoryNeighbours: sameCategoryCount,
      occupiedNeighbours: occupiedNeighbours.length,
      skuPickedUnits,
      totalPickHistorySkus,
      skusWithStrictlyFewerPicks
    });

    if (!scoringMeta) {
      scoringMeta = {
        weights: scoreRes.weights,
        velocity_applied: scoreRes.velocity_applied,
        velocity_note: scoreRes.velocity_note
      };
    }

    const candidate: ScoredCandidate = {
      bin_code: bin.bin_code,
      shelf_code: bin.shelf_code,
      level: bin.level,
      capacity: bin.capacity,
      current_qty: bin.current_qty,
      current_sku: bin.current_sku,
      free_capacity: bin.free_capacity,
      can_fit_full: filterRes.can_fit_full,
      suggested_qty: filterRes.suggested_qty,
      distance: dist,
      distance_unit: 'm',
      score: scoreRes.score,
      breakdown: scoreRes.breakdown,
      reason: ''
    };
    candidate.reason = buildReasonText(candidate, isConsolidation, 0);

    validCandidates.push(candidate);

    if (include_all) {
      allBinsList.push({
        bin_code: bin.bin_code,
        valid: true,
        score: candidate.score
      });
    }
  }

  // Fallback scoringMeta if no bins were valid
  if (!scoringMeta) {
    const dummyScore = scoreCandidate({
      distFromDock: 0,
      maxDist,
      currentSku: null,
      productSku: sku,
      canFitFull: false,
      shelfHoldsSku: false,
      currentQty: 0,
      suggestedQty: 0,
      capacity: 100,
      sameCategoryNeighbours: 0,
      occupiedNeighbours: 0,
      skuPickedUnits,
      totalPickHistorySkus,
      skusWithStrictlyFewerPicks
    });
    scoringMeta = {
      weights: dummyScore.weights,
      velocity_applied: dummyScore.velocity_applied,
      velocity_note: dummyScore.velocity_note
    };
  }

  // Deterministic sorting: score DESC, then prefer full fit, closer distance, better level fit, then bin_code
  validCandidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.can_fit_full !== b.can_fit_full) return Number(b.can_fit_full) - Number(a.can_fit_full);
    if (a.distance !== b.distance) return a.distance - b.distance;
    if (a.level !== b.level) return a.level - b.level;
    if (b.free_capacity !== a.free_capacity) return b.free_capacity - a.free_capacity;
    return a.bin_code.localeCompare(b.bin_code);
  });

  const recommended = validCandidates.length > 0 ? validCandidates[0] : null;
  const alternatives = validCandidates.slice(1, 1 + max_alternatives).map((candidate, idx) => ({
    ...candidate,
    reason: buildReasonText(
      candidate,
      Boolean(candidate.current_sku && candidate.current_sku.toUpperCase() === sku.toUpperCase()),
      idx + 1,
      recommended?.distance
    )
  }));

  if (recommended) {
    recommended.reason = buildReasonText(
      recommended,
      Boolean(recommended.current_sku && recommended.current_sku.toUpperCase() === sku.toUpperCase()),
      0
    );
  }

  // Split plan
  const splitPlan: SplitPlanItem[] = [];
  let remaining = qty;
  for (const c of validCandidates) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, c.free_capacity);
    if (take > 0) {
      splitPlan.push({ bin_code: c.bin_code, qty: take });
      remaining -= take;
    }
  }

  const splitPlanComplete = remaining === 0;

  return {
    requested_qty: qty,
    generated_at: new Date().toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: true
}) + ' IST',
    scoring: scoringMeta,
    recommended,
    alternatives,
    split_plan: splitPlan,
    split_plan_complete: splitPlanComplete,
    rejected_summary: rejectedSummary,
    ...(include_all ? { all_bins: allBinsList } : {})
  };
}
