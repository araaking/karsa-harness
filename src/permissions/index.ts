export { createGate, policyContext, repoFacts, type GateOptions, type PolicyInputs } from "./gate";
export { inspectRepoConfig } from "./git-inspect";
export { decide, evaluate, explain, isMcpTool, type DecidingStep, type Decision, type Explanation, type PolicyContext, type Verdict } from "./policy";
export { PERMISSION_MODES, type PermissionMode } from "../config";
export { createFileRuleStore, createMemoryRuleStore, type RuleStore, type SavedRule } from "./store";
export { isInsideCwd, resolveConfigRules, type Rule } from "./rules";
export { isProtectedTarget } from "./protected";
export { clearsEstop, hardDeny, isCompound, extractPrefix, isReadOnlyCommand } from "./bash-analysis";
export {
  blockingFindings,
  hasScanFindings,
  scanBash,
  type ShellFinding,
  type ShellSeverity,
} from "./shell-scan";
export { reachesEstopState } from "./estop-guard";
