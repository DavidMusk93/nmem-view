export interface AuthStatus {
  auth_enabled: boolean;
  authenticated: boolean;
  triggers_installed: boolean;
  public_url: string | null;
}

export interface EdgeSyncStatus {
  tailscale: string;
  cloudflare: string;
  lag_generations: number | null;
  degraded: boolean;
}

export interface HealthStatus {
  status: string;
  store_generation: number;
  newest_write_at_unix_ms: number | null;
  version: string;
  /** Absent or null when the local gateway cannot be reached at all. */
  edge_sync?: EdgeSyncStatus | null;
}

export interface SpaceSummary {
  space_id: string;
  memory_count: number;
}

export interface TagCount {
  label: string;
  count: number;
}

export interface LintStructure {
  sections: string[];
  profiles: string[];
  has_conclusion: boolean;
  has_evidence: boolean;
  has_next_actions: boolean;
  has_ascii_diagram: boolean;
  has_latex: boolean;
  has_metrics_table: boolean;
  table_count: number;
  code_block_count: number;
  ascii_diagram_count: number;
  schema_tier: 'full' | 'base' | 'freeform' | string;
}

export interface RelatedMemoryBrief {
  edge_id: string;
  public_id: string;
  title: string;
  relation_type: string;
  unit_type: string;
  recorded_at_unix_ms: number | null;
}

export interface EvolutionState {
  status: 'active' | 'superseded' | 'disputed' | string;
  superseded_by: RelatedMemoryBrief[];
  evolves_from: RelatedMemoryBrief[];
  confirmed_by_count: number;
  disputed_by_count: number;
}

export interface MemorySummary {
  edge_id: string;
  public_id: string;
  space_id: string;
  title: string;
  excerpt: string;
  unit_type: string;
  labels: string[];
  importance: number;
  source: string | null;
  origin: string;
  generation: number;
  recorded_at_unix_ms: number | null;
  event_start: string | null;
  created_at_unix_ms: number;
  updated_at_unix_ms: number;
  relation_count: number;
  evolution: EvolutionState;
  structure: LintStructure;
}

export interface MemoryDetail {
  summary: MemorySummary;
  content: string;
  canonical_digest: string;
  temporal_context: string | null;
  inbound_relations: RelatedMemoryBrief[];
  outbound_relations: RelatedMemoryBrief[];
}

export interface MemoryListResponse {
  items: MemorySummary[];
  total: number;
  store_generation: number;
  newest_write_at_unix_ms?: number | null;
}

export interface GraphNode {
  edge_id: string;
  public_id: string;
  title: string;
  unit_type: string;
  labels: string[];
  recorded_at_unix_ms: number | null;
  evolution_status: 'active' | 'superseded' | 'disputed' | string;
  is_focus: boolean;
  hop: number;
  profiles: string[];
}

export interface GraphEdge {
  relationship_id: string;
  from_edge_id: string;
  to_edge_id: string;
  relation_type: string;
  category: 'evolution' | 'confirmation' | 'dispute' | 'semantic' | string;
}

export interface MemoryGraphResponse {
  focus_edge_id: string;
  depth: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface ShareLinkItem {
  token: string;
  edge_id: string;
  label: string | null;
  created_at_unix_ms: number;
  expires_at_unix_ms: number;
  max_views: number | null;
  view_count: number;
  revoked: boolean;
  include_graph: boolean;
  url: string;
  active: boolean;
}

export interface PublicSharePayload {
  memory: MemoryDetail;
  graph: MemoryGraphResponse | null;
  share: {
    label: string | null;
    created_at_unix_ms: number;
    expires_at_unix_ms: number;
    remaining_seconds: number;
    view_count: number;
    max_views: number | null;
    include_graph: boolean;
  };
}

export interface ChangeEvent {
  seq: number;
  store_generation: number;
  table_name: string;
  op: string;
  entity_id: string;
  occurred_at_unix_ms: number;
}
