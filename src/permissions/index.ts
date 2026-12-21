export { createGate, type GateOptions } from "./gate";
export { PERMISSION_MODES, type PermissionMode } from "../config";
export { createFileRuleStore, createMemoryRuleStore, type RuleStore, type SavedRule } from "./store";
export type { Rule } from "./rules";
export { hardDeny, isCompound, extractPrefix, isReadOnlyCommand } from "./bash-analysis";
export {
  blockingFindings,
  hasScanFindings,
  scanBash,
  type ShellFinding,
  type ShellSeverity,
} from "./shell-scan";
