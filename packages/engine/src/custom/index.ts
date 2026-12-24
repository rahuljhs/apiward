/** Custom rules (FR-RU, docs/rules.md): Tier 1 declarative rules, Tier 3 sandboxed modules, rule tests. */
export { compileRules, isOverride } from "./compile.ts";
export { RULE_FUNCTIONS, type RuleFunction } from "./functions.ts";
export { runRuleTests, type RuleTestCase, type RuleTestOptions, type RuleTestResult } from "./tests.ts";
export {
  tier3Rules,
  tier3Warnings,
  validateTier3Definition,
  type Tier3Definition,
  type Tier3Finding,
  type Tier3Job,
  type Tier3Module,
  type Tier3RunResult,
  type Tier3Runner,
  type Tier3Set,
  type Tier3Target,
} from "./tier3.ts";
export type { RuleCompileOptions, RuleCompileResult, RuleDefinitionError, CustomRule, FunctionResult, FunctionTarget, RuleTests } from "./types.ts";
