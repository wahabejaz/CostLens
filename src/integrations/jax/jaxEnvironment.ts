import { CostFinding, OptimizationSuggestion } from '../../core/findings';
import { PythonToolchainStatus, ToolProbeStatus } from '../toolManager';

export const JAX_OPTIMIZATION_RULE_ID = 'py-opt-jax-accelerate';
export const JAX_REQUIRED_IMPORT = 'import jax, jax.numpy as jnp';
export const JAX_DEFAULT_INSTALL_HINT = 'pip install jax';

export function getJaxStatus(toolchain: PythonToolchainStatus | undefined): ToolProbeStatus {
  if (toolchain?.jax) {
    return toolchain.jax;
  }
  const pythonHint = toolchain?.python
    ? `${toolchain.python.displayPath} -m pip install jax`
    : JAX_DEFAULT_INSTALL_HINT;
  return {
    available: false,
    installHint: pythonHint,
    reason:
      'JAX availability has not been detected yet. JAX verification and benchmarking require the optional jax package.',
  };
}

export function getJaxInstallCommand(toolchain: PythonToolchainStatus | undefined): string {
  return (
    getJaxStatus(toolchain).installHint ??
    (toolchain?.python ? `${toolchain.python.displayPath} -m pip install jax` : JAX_DEFAULT_INSTALL_HINT)
  );
}

export function isJaxOptimizationSuggestion(
  suggestion: OptimizationSuggestion | undefined
): boolean {
  return Boolean(
    suggestion && (suggestion.ruleId === JAX_OPTIMIZATION_RULE_ID || suggestion.jax !== undefined)
  );
}

export function isJaxFinding(finding: CostFinding): boolean {
  return (
    Boolean(finding.jaxTransform) || isJaxOptimizationSuggestion(finding.optimization)
  );
}
