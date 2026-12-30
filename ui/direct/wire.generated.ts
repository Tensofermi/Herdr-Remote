// Generated from core/src/contract.rs. Do not edit by hand.
// cargo test --manifest-path core/Cargo.toml contract::wire_types::write -- --ignored

export type LaunchState = "ready" | "not_sent" | "unconfirmed";

export type Role = "user" | "assistant" | "activity";

export type Kind = "cx" | "cc" | "gm";

export type QuotaSource = "codex" | "agy" | "claude";

export type QuotaGroup = "codex" | "gemini" | "agy_shared" | "claude" | "opus" | "sonnet" | "oauth";

export type QuotaError = "missing" | "login" | "timeout" | "unavailable" | "unsupported";

export type QuotaRow = {
  group: QuotaGroup;
  windowMinutes: number;
  remaining: number;
  resetsAt?: number | null;
};

export type QuotaProvider = {
  id: QuotaSource;
  updatedAt?: number | null;
  error?: QuotaError | null;
  rows: Array<QuotaRow>;
};

export type QuotaReport = {
  checkedAt?: number | null;
  providers: Array<QuotaProvider>;
};

export type Pane = {
  pane_id: string;
  terminal_id: string;
  tab_id: string;
  workspace_id?: string | null;
  focused?: boolean | null;
  agent?: string | null;
  agent_status?: string | null;
  just_finished?: boolean | null;
  terminal_title_stripped?: string | null;
  cwd?: string | null;
  revision?: number | null;
  can_close?: boolean | null;
  close_reason?: string | null;
  shell?: boolean | null;
  shell_ready?: boolean | null;
  binding?: string | null;
  managed?: Kind | null;
  processBinding?: string | null;
  sessionId?: string | null;
  updatedAt?: number | null;
  sharedName?: string | null;
  nameRevision?: number | null;
  requestId?: string | null;
  launchState?: LaunchState | null;
  identityReason?: string | null;
};

export type PaneResult = {
  panes: Array<Pane>;
  watching?: boolean | null;
};

export type PaneList = {
  result: PaneResult;
};

export type Session = {
  id: string;
  title: string;
  updated: number;
  busy?: boolean | null;
  paneId?: string | null;
  terminalId?: string | null;
  sharedName?: string | null;
  nameRevision?: number | null;
};

export type RenameResult = {
  sharedName: string;
  nameRevision: number;
  conflict: boolean;
};

export type Catalog = {
  sessions: Array<Session>;
  warning?: string | null;
};

export type Model = {
  id: string;
  name: string;
  efforts: Array<string>;
  requiresEffort?: boolean | null;
  fallback?: boolean | null;
};

export type Models = {
  models: Array<Model>;
};

export type Receipt = {
  paneId: string;
  terminalId: string;
  requestId: string;
  state: LaunchState;
  pending?: boolean | null;
};

export type Part = {
  id: string;
  index: number;
  count: number;
};

export type Message = {
  id: string;
  role: Role;
  text: string;
  part?: Part | null;
};

export type History = {
  messages: Array<Message>;
  more: boolean;
  newer?: boolean | null;
  limited?: boolean | null;
  snapshot?: string | null;
  warning?: string | null;
};

export type Prompt = {
  id: string;
  text: string;
};

export type Outline = {
  prompts: Array<Prompt>;
  limited: boolean;
  warning?: string | null;
};
