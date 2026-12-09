export interface ModelItemConfig {
  name: string;
  reasoning_effort?: string | null;
}

export interface RouteConfig {
  provider_id: string;
  model_id: string;
  timeout_ms: number;
}

export interface ProviderItemConfig {
  model_chat?: string | null;
  model_reasoner?: string | null;
  api_base: string;
  /** 仅作为编辑态输入；服务端 ConfigView.config_public 绝不返回真实密钥 */
  api_key?: string;
  reasoning_effort?: string | null;
  enabled?: boolean;
  models?: Record<string, ModelItemConfig>;
}

export interface AgentsConfig {
  mode: 'stub' | 'provider';
  ui_provider: string;
  reasoning_provider: string;
  review_provider: string;
  routes?: Record<'intake' | 'reasoning' | 'review', RouteConfig>;
}

export interface ServerConfig {
  host: string;
  port: number;
  port_range: string;
}

export interface OpenVikingConfig {
  host: string;
  port: number;
  account: string;
  user: string;
  shared_namespace: string;
  user_namespace: string;
  timeout_ms: number;
  calibration_status: string;
}

export interface WeightsAndMeasuresConfig {
  liang_to_gram: number;
  qian_to_gram: number;
  standard: string;
}

export interface TraditionalUnitRule {
  unit: string;
  grams_per_unit: number;
  basis: string;
  source: string;
  rule_version: string;
  applicability: { herb: string | null; form: string | null; text_source: string | null };
  enabled: boolean;
}

export interface TraditionalUnitsConfig {
  default_action: 'preserve_raw';
  version: string;
  rules: TraditionalUnitRule[];
}

export interface SystemConfig {
  app_name: string;
  version: string;
  server: ServerConfig;
  openviking: OpenVikingConfig;
  providers: Record<string, ProviderItemConfig>;
  agents: AgentsConfig;
  weights_and_measures: WeightsAndMeasuresConfig;
  traditional_units?: TraditionalUnitsConfig;
  prompts?: Record<string, unknown>;
  engineering_thresholds?: Record<string, unknown>;
}

/** 配置视图（sample_config_view.v1）：公共配置与凭据状态严格分离 */
export interface ConfigView {
  schema_version: 'sample_config_view.v1';
  version: number;
  saved_revision: string | null;
  runtime_revision: string | null;
  component_revisions: { models: string | null; openviking: string | null };
  pending_restart: string[];
  saved_config_not_effective?: boolean;
  pending_prompt_error?: string | null;
  config_public: Record<string, unknown>;
  runtime_unit_rules?: { weights_and_measures: WeightsAndMeasuresConfig | null; traditional_units_version: string | null } | null;
  credentials: Record<string, { configured: boolean }>;
  startup_mode: 'normal' | 'repair';
  errors: Array<Record<string, unknown>>;
}

/** 配置写响应（ConfigApplyResponse） */
export interface ConfigWriteResponse {
  result: 'saved' | 'applied' | 'pending_restart' | 'idempotent_replay';
  config_state: ConfigView;
}

export type ConfigWriteError = {
  error_type?: string;
  code?: string;
  message?: string;
  field?: string | null;
  reason?: string;
  detail?: string | { field?: string; reason?: string };
};

export type HealthStatus = 'unknown' | 'checking' | 'ready' | 'missing' | 'unavailable' | 'failed';
export interface HealthComponent {
  status: HealthStatus;
  reason_code: string | null;
  repair_action: string | null;
}

export interface ProviderCheck {
  configured: boolean;
  verified_scope: Array<'chat' | 'reasoner' | 'review_route'>;
  last_edit_version: string | null;
}

/** 健康视图（sample_health.v1）：组件状态来自真实探针 */
export interface HealthView {
  schema_version: 'sample_health.v1';
  server_instance_id: string;
  startup_mode: 'normal' | 'repair';
  checked_at: number;
  components: Record<string, HealthComponent>;
  saved_revision: string | null;
  runtime_revision: string | null;
  pending_restart: string[];
  provider_checks: Record<string, ProviderCheck>;
  data_revision: number;
}

export interface ProviderTestResult {
  ok: boolean;
  provider: string;
  model?: string;
  model_chat?: string;
  model_reasoner?: string;
  latency_ms?: number | null;
  usage?: Record<string, unknown>;
  error_category?: string;
  reason?: string;
  verified_scope?: string[];
}

/** 授权与四层能力投影（sample_capabilities.v1） */
export interface CapabilityFeature {
  feature_id: 'analysis' | 'knowledge' | 'cpm' | 'longitudinal';
  entitled: boolean;
  runtime: 'unknown' | 'unavailable' | 'ready';
  preference: 'on' | 'off' | 'not_applicable';
  available: boolean;
  reason_code: string | null;
}

export interface CapabilitiesView {
  schema_version: 'sample_capabilities.v1';
  authorization: {
    state: 'not_configured' | 'test_loaded' | 'invalid' | 'expired';
    source: 'none' | 'test_fixture';
    fixture_id: string | null;
    valid_until_ms: number | null;
  };
  features: CapabilityFeature[];
  safety: { mandatory: boolean; checks_loaded: boolean };
  checked_at: number;
}

export type SettingsTabId = 'preferences' | 'operator' | 'data' | 'providers' | 'seats' | 'knowledge' | 'diagnostics' | 'about';
