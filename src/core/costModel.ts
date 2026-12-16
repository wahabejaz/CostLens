import * as path from 'path';
import { CppStaticAnalysisRawResult } from '../integrations/cpp/cppStaticAnalyzer';
import { JaxStaticAnalysisRawResult } from '../integrations/jax/jaxStaticAnalyzer';
import { PythonStaticAnalysisRawResult, RawRadonFileResult } from '../integrations/python/pythonStaticAnalyzer';
import { toPosixPath } from '../utils/platform';
import {
  AnalyzedFunctionSummary,
  CostFinding,
  FindingSeverity,
  JaxSuitabilityAnalysis,
  JaxSuitabilityDiagnostic,
  JaxTransformDetails,
  StaticAnalysisSummary,
} from './findings';

const CPU_CATEGORIES = new Set([
  'nested-loop',
  'repeated-computation',
  'inefficient-lookup',
  'inefficient-algorithm',
  'recursion',
]);

const MEMORY_CATEGORIES = new Set(['memory-allocation']);

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function makeRelative(rootPath: string, filePath: string): string {
  const rel = path.relative(rootPath, filePath);
  return toPosixPath(rel || path.basename(filePath));
}

function classifyComplexityBucket(complexity: string): string {
  const normalized = complexity.toLowerCase();
  if (normalized.includes('2^n') || normalized.includes('exponential')) {
    return 'O(2^n) / Exponential';
  }
  if (normalized.includes('n^3') || normalized.includes('n^4') || /n\^\d+/.test(normalized)) {
    return normalized.includes('n^2') ? 'O(n^2) / Quadratic' : 'O(n^k), k >= 3';
  }
  if (normalized.includes('n log n')) {
    return 'O(n log n)';
  }
  if (normalized.includes('log n')) {
    return 'O(log n)';
  }
  if (normalized.includes('o(n)')) {
    return 'O(n) / Linear';
  }
  if (normalized.includes('o(1)')) {
    return 'O(1) / Constant';
  }
  return 'Other / Unknown';
}

export interface NormalizedPythonAnalysis {
  summary: StaticAnalysisSummary;
  findings: CostFinding[];
}

/**
 * Normalizes raw Python AST and Radon results into the CostLens Unified IR.
 */
export function normalizePythonStaticAnalysis(options: {
  rootPath: string;
  raw: PythonStaticAnalysisRawResult;
  durationMs: number;
  cyclomaticThreshold?: number;
}): NormalizedPythonAnalysis {
  const ccThreshold = options.cyclomaticThreshold ?? 10;
  const radonByFile = new Map<string, RawRadonFileResult>();
  for (const r of options.raw.radonResults) {
    radonByFile.set(path.resolve(r.filePath), r);
  }

  const functions: AnalyzedFunctionSummary[] = [];
  const findings: CostFinding[] = [];
  const complexityDistribution: Record<string, number> = {};
  const parseErrors: Array<{ relativePath: string; error: string }> = [];
  let classesFound = 0;
  let findingCounter = 1;

  const nextId = (prefix: string) => `${prefix}-${findingCounter++}`;

  for (const fileRes of options.raw.astResults) {
    const resolvedFile = path.resolve(fileRes.filePath);
    const relativePath = makeRelative(options.rootPath, resolvedFile);

    if (fileRes.error) {
      parseErrors.push({ relativePath, error: fileRes.error });
      continue;
    }

    classesFound += fileRes.classes.length;
    const radonFile = radonByFile.get(resolvedFile);
    const radonFnMap = new Map<string, { complexity: number; rank: string }>();
    if (radonFile && !radonFile.error) {
      for (const rf of radonFile.functions) {
        radonFnMap.set(`${rf.qualifiedName}:${rf.lineno}`, {
          complexity: rf.complexity,
          rank: rf.rank,
        });
      }
    }

    const fnCcByQName = new Map<string, number>();

    for (const fn of fileRes.functions) {
      const radonMatch = radonFnMap.get(`${fn.qualifiedName}:${fn.range.start.line}`);
      if (radonMatch) {
        fnCcByQName.set(fn.qualifiedName, radonMatch.complexity);
      }

      const fnSummary: AnalyzedFunctionSummary = {
        language: 'python',
        filePath: resolvedFile,
        relativePath,
        name: fn.name,
        qualifiedName: fn.qualifiedName,
        range: fn.range,
        loopCount: fn.loopCount,
        maxLoopDepth: fn.maxLoopDepth,
        conditionalCount: fn.conditionalCount,
        callCount: fn.callCount,
        isRecursive: fn.isRecursive,
        estimatedTimeComplexity: fn.estimatedTimeComplexity,
        estimatedSpaceComplexity: fn.estimatedSpaceComplexity,
        cyclomaticComplexity: radonMatch?.complexity,
        cyclomaticRank: radonMatch?.rank,
        halstead: radonFile?.halstead ?? undefined,
        confidence: fn.confidence,
        confidenceReason: fn.confidenceReason,
      };
      functions.push(fnSummary);

      const bucket = classifyComplexityBucket(fn.estimatedTimeComplexity);
      complexityDistribution[bucket] = (complexityDistribution[bucket] ?? 0) + 1;

      if (radonMatch && radonMatch.complexity >= ccThreshold) {
        const severity: FindingSeverity = radonMatch.complexity >= 20 ? 'high' : 'medium';
        findings.push({
          id: nextId('py-cc'),
          language: 'python',
          filePath: resolvedFile,
          relativePath,
          functionName: fn.qualifiedName,
          range: fn.range,
          category: 'high-complexity',
          severity,
          sourceTool: 'radon',
          title: `High cyclomatic complexity (${radonMatch.complexity}, rank ${radonMatch.rank})`,
          explanation: `Function \`${fn.qualifiedName}\` has McCabe cyclomatic complexity ${radonMatch.complexity} (control-flow branching metric, NOT direct runtime cost).`,
          rationale:
            'High control-flow branching makes hot paths harder to reason about, test, and optimize; combine with runtime profiling before assuming high execution cost.',
          suggestedImprovement:
            'Split independent branches into focused helper functions or simplify nested conditionals.',
          staticMetrics: {
            isEstimate: true,
            timeComplexity: fn.estimatedTimeComplexity,
            spaceComplexity: fn.estimatedSpaceComplexity,
            loopNestingDepth: fn.maxLoopDepth,
            cyclomaticComplexity: radonMatch.complexity,
            halstead: radonFile?.halstead ?? undefined,
            confidence: 'high',
            confidenceReason: 'Exact McCabe branching count computed by Radon AST traversal.',
          },
          correlation: {
            status: 'not-profiled',
            explanation: 'Static control-flow metric only; runtime profiling has not been executed yet.',
          },
        });
      }
    }

    for (const rawFinding of fileRes.findings) {
      const cc = rawFinding.functionName ? fnCcByQName.get(rawFinding.functionName) : undefined;
      findings.push({
        id: nextId('py-ast'),
        language: 'python',
        filePath: resolvedFile,
        relativePath,
        functionName: rawFinding.functionName,
        range: rawFinding.range,
        category: rawFinding.category,
        severity: rawFinding.severity,
        sourceTool: rawFinding.sourceTool,
        title: rawFinding.title,
        explanation: rawFinding.explanation,
        rationale: rawFinding.rationale,
        suggestedImprovement: rawFinding.suggestedImprovement,
        staticMetrics: {
          ...rawFinding.staticMetrics,
          cyclomaticComplexity: cc,
        },
        correlation: {
          status: 'not-profiled',
          explanation: 'Static estimate only; execute Runtime Cost Profiler (Phase 3) to confirm.',
        },
      });
    }
  }

  findings.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    const fileDiff = a.relativePath.localeCompare(b.relativePath);
    if (fileDiff !== 0) {
      return fileDiff;
    }
    return a.range.start.line - b.range.start.line;
  });

  const summary: StaticAnalysisSummary = {
    analyzedAt: new Date().toISOString(),
    durationMs: options.durationMs,
    filesAnalyzed: options.raw.astResults.length - parseErrors.length,
    functionsAnalyzed: functions.length,
    classesFound,
    complexityDistribution,
    highPriorityCount: findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length,
    cpuConcernsCount: findings.filter((f) => CPU_CATEGORIES.has(f.category)).length,
    memoryConcernsCount: findings.filter((f) => MEMORY_CATEGORIES.has(f.category)).length,
    optimizationOpportunitiesCount: findings.filter((f) => Boolean(f.suggestedImprovement)).length,
    functions,
    parseErrors,
    limitations: [
      ...options.raw.limitations,
      'Static analysis estimates symbolic asymptotic patterns without executing code; runtime execution time and memory depend on actual input sizes, data distributions, and C-extension behavior.',
    ],
  };

  return { summary, findings };
}

export interface NormalizedJaxAnalysis {
  findings: CostFinding[];
  diagnostics: JaxSuitabilityDiagnostic[];
}

/**
 * Normalizes raw JAX suitability candidates/diagnostics into the CostLens Unified IR.
 * JAX is optional: these findings are additive Python numerical-acceleration candidates.
 */
export function normalizeJaxStaticAnalysis(options: {
  rootPath: string;
  raw: JaxStaticAnalysisRawResult;
}): NormalizedJaxAnalysis {
  const findings: CostFinding[] = [];
  const diagnostics: JaxSuitabilityDiagnostic[] = [];
  let findingCounter = 1;

  for (const fileRes of options.raw.results) {
    if (fileRes.error) {
      continue;
    }
    const resolvedFile = path.resolve(fileRes.filePath);
    const relativePath = makeRelative(options.rootPath, resolvedFile);

    for (const c of fileRes.candidates) {
      const jaxTransform: JaxTransformDetails = {
        transformationKind: c.transformationKind,
        helperName: c.helperName,
        requiredImport: c.requiredImport,
        targetRange: c.targetRange,
        originalSnippet: c.originalSnippet,
        suggestedSnippet: c.suggestedSnippet,
        inputDescription: c.inputDescription,
        expectedComplexityDelta: c.expectedComplexityDelta,
        title: c.title,
        explanation: c.explanation,
        rationale: c.rationale,
        suggestedImprovement: c.suggestedImprovement,
        assumptions: c.assumptions,
        behaviorPreservationNotes: c.behaviorPreservationNotes,
        edgeCaseWarnings: c.edgeCaseWarnings,
        confidence: c.confidence,
        confidenceReason: c.confidenceReason,
        timeComplexity: c.timeComplexity,
        spaceComplexity: c.spaceComplexity,
      };
      findings.push({
        id: `py-jax-${findingCounter++}`,
        language: 'python',
        filePath: resolvedFile,
        relativePath,
        functionName: c.functionName,
        range: c.range,
        category: 'numerical-compute',
        severity: 'medium',
        sourceTool: 'costlens-jax-analyzer',
        title: c.title,
        explanation: c.explanation,
        rationale: c.rationale,
        suggestedImprovement: c.suggestedImprovement,
        staticMetrics: {
          isEstimate: true,
          timeComplexity: c.timeComplexity,
          spaceComplexity: c.spaceComplexity,
          confidence: c.confidence,
          confidenceReason: c.confidenceReason,
        },
        correlation: {
          status: 'not-profiled',
          explanation:
            'Static JAX suitability candidate; run CostLens JAX verification & benchmark to confirm numerical equivalence and measure speedup.',
        },
        jaxTransform,
      });
    }

    for (const u of fileRes.unsuitable) {
      diagnostics.push({
        relativePath,
        functionName: u.functionName,
        line: u.line,
        reasons: [...u.reasons],
      });
    }
  }

  findings.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    const fileDiff = a.relativePath.localeCompare(b.relativePath);
    if (fileDiff !== 0) {
      return fileDiff;
    }
    return a.range.start.line - b.range.start.line;
  });

  return { findings, diagnostics };
}

/**
 * Normalizes raw C++ static analysis results into the CostLens Unified IR.
 */
export function normalizeCppStaticAnalysis(options: {
  rootPath: string;
  raw: CppStaticAnalysisRawResult;
  durationMs: number;
  cyclomaticThreshold?: number;
}): NormalizedPythonAnalysis {
  const ccThreshold = options.cyclomaticThreshold ?? 10;
  const functions: AnalyzedFunctionSummary[] = [];
  const findings: CostFinding[] = [];
  const complexityDistribution: Record<string, number> = {};
  const parseErrors: Array<{ relativePath: string; error: string }> = [];
  let classesFound = 0;
  let findingCounter = 1;

  const nextId = (prefix: string) => `${prefix}-${findingCounter++}`;

  for (const fileRes of options.raw.fileResults) {
    const resolvedFile = path.resolve(fileRes.filePath);
    const relativePath = makeRelative(options.rootPath, resolvedFile);

    if (fileRes.error) {
      parseErrors.push({ relativePath, error: fileRes.error });
      continue;
    }

    classesFound += fileRes.classesCount;

    for (const fn of fileRes.functions) {
      functions.push({
        language: 'cpp',
        filePath: resolvedFile,
        relativePath,
        name: fn.name,
        qualifiedName: fn.qualifiedName,
        range: fn.range,
        loopCount: fn.loopCount,
        maxLoopDepth: fn.maxLoopDepth,
        conditionalCount: fn.conditionalCount,
        callCount: fn.callCount,
        isRecursive: fn.isRecursive,
        estimatedTimeComplexity: fn.estimatedTimeComplexity,
        estimatedSpaceComplexity: fn.estimatedSpaceComplexity,
        cyclomaticComplexity: fn.cyclomaticComplexity,
        confidence: fn.confidence,
        confidenceReason: fn.confidenceReason,
      });

      const bucket = classifyComplexityBucket(fn.estimatedTimeComplexity);
      complexityDistribution[bucket] = (complexityDistribution[bucket] ?? 0) + 1;

      if (fn.cyclomaticComplexity >= ccThreshold) {
        const severity: FindingSeverity = fn.cyclomaticComplexity >= 20 ? 'high' : 'medium';
        findings.push({
          id: nextId('cpp-cc'),
          language: 'cpp',
          filePath: resolvedFile,
          relativePath,
          functionName: fn.qualifiedName,
          range: fn.range,
          category: 'high-complexity',
          severity,
          sourceTool: 'cpp-structural',
          title: `High cyclomatic complexity (${fn.cyclomaticComplexity})`,
          explanation: `C++ function \`${fn.qualifiedName}\` has estimated McCabe cyclomatic complexity ${fn.cyclomaticComplexity} (control-flow metric, NOT direct runtime cost).`,
          rationale:
            'High control-flow branching complicates compiler optimization, branch prediction, and hot-path maintenance.',
          suggestedImprovement:
            'Extract independent branches into focused inline/static helper functions or early returns.',
          staticMetrics: {
            isEstimate: true,
            timeComplexity: fn.estimatedTimeComplexity,
            spaceComplexity: fn.estimatedSpaceComplexity,
            loopNestingDepth: fn.maxLoopDepth,
            cyclomaticComplexity: fn.cyclomaticComplexity,
            confidence: fn.confidence,
            confidenceReason: fn.confidenceReason,
          },
          correlation: {
            status: 'not-profiled',
            explanation: 'Static control-flow metric only; run C++ profiling to confirm runtime impact.',
          },
        });
      }
    }

    for (const rawFinding of fileRes.findings) {
      findings.push({
        id: nextId('cpp-ast'),
        language: 'cpp',
        filePath: resolvedFile,
        relativePath,
        functionName: rawFinding.functionName,
        range: rawFinding.range,
        category: rawFinding.category,
        severity: rawFinding.severity,
        sourceTool: rawFinding.sourceTool,
        title: rawFinding.title,
        explanation: rawFinding.explanation,
        rationale: rawFinding.rationale,
        suggestedImprovement: rawFinding.suggestedImprovement,
        staticMetrics: rawFinding.staticMetrics,
        correlation: {
          status: 'not-profiled',
          explanation: 'Static estimate only; execute Runtime Cost Profiler to confirm.',
        },
      });
    }
  }

  findings.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    const fileDiff = a.relativePath.localeCompare(b.relativePath);
    if (fileDiff !== 0) {
      return fileDiff;
    }
    return a.range.start.line - b.range.start.line;
  });

  const summary: StaticAnalysisSummary = {
    analyzedAt: new Date().toISOString(),
    durationMs: options.durationMs,
    filesAnalyzed: options.raw.fileResults.length - parseErrors.length,
    functionsAnalyzed: functions.length,
    classesFound,
    complexityDistribution,
    highPriorityCount: findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length,
    cpuConcernsCount: findings.filter((f) => CPU_CATEGORIES.has(f.category)).length,
    memoryConcernsCount: findings.filter((f) => MEMORY_CATEGORIES.has(f.category)).length,
    optimizationOpportunitiesCount: findings.filter((f) => Boolean(f.suggestedImprovement)).length,
    functions,
    parseErrors,
    limitations: [
      ...options.raw.limitations,
      'C++ static analysis estimates symbolic complexity without executing code; actual runtime cost depends on compiler optimization level (-O2/-O3), inlining, and input sizes.',
    ],
  };

  return { summary, findings };
}

/**
 * Merges multiple language-specific NormalizedPythonAnalysis bundles (e.g. Python + C++)
 * into a single project-wide StaticAnalysisSummary and sorted CostFinding list.
 */
export function mergeStaticAnalyses(
  parts: readonly NormalizedPythonAnalysis[],
  totalDurationMs: number
): NormalizedPythonAnalysis {
  if (parts.length === 1) {
    return parts[0];
  }
  const complexityDistribution: Record<string, number> = {};
  const functions: AnalyzedFunctionSummary[] = [];
  const findings: CostFinding[] = [];
  const parseErrors: Array<{ relativePath: string; error: string }> = [];
  const limitations = new Set<string>();
  let filesAnalyzed = 0;
  let classesFound = 0;
  const jaxParts: JaxSuitabilityAnalysis[] = [];

  for (const part of parts) {
    filesAnalyzed += part.summary.filesAnalyzed;
    classesFound += part.summary.classesFound;
    functions.push(...part.summary.functions);
    findings.push(...part.findings);
    parseErrors.push(...part.summary.parseErrors);
    for (const [bucket, count] of Object.entries(part.summary.complexityDistribution)) {
      complexityDistribution[bucket] = (complexityDistribution[bucket] ?? 0) + count;
    }
    for (const lim of part.summary.limitations) {
      limitations.add(lim);
    }
    if (part.summary.jaxAnalysis) {
      jaxParts.push(part.summary.jaxAnalysis);
    }
  }

  let jaxAnalysis: JaxSuitabilityAnalysis | undefined;
  if (jaxParts.length > 0) {
    const jaxLimitations = new Set<string>();
    const jaxUnsuitable: JaxSuitabilityDiagnostic[] = [];
    let candidatesCount = 0;
    let jaxAvailable = false;
    let jaxVersion: string | undefined;
    for (const part of jaxParts) {
      candidatesCount += part.candidatesCount;
      jaxUnsuitable.push(...part.unsuitable);
      part.limitations.forEach((l) => jaxLimitations.add(l));
      jaxAvailable = jaxAvailable || part.jaxAvailable;
      jaxVersion = jaxVersion ?? part.jaxVersion;
    }
    jaxAnalysis = {
      candidatesCount,
      unsuitable: jaxUnsuitable,
      limitations: Array.from(jaxLimitations),
      jaxAvailable,
      jaxVersion,
    };
  }

  findings.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    const fileDiff = a.relativePath.localeCompare(b.relativePath);
    if (fileDiff !== 0) {
      return fileDiff;
    }
    return a.range.start.line - b.range.start.line;
  });

  return {
    findings,
    summary: {
      analyzedAt: new Date().toISOString(),
      durationMs: totalDurationMs,
      filesAnalyzed,
      functionsAnalyzed: functions.length,
      classesFound,
      complexityDistribution,
      highPriorityCount: findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length,
      cpuConcernsCount: findings.filter((f) => CPU_CATEGORIES.has(f.category)).length,
      memoryConcernsCount: findings.filter((f) => MEMORY_CATEGORIES.has(f.category)).length,
      optimizationOpportunitiesCount: findings.filter((f) => Boolean(f.suggestedImprovement)).length,
      functions,
      parseErrors,
      limitations: Array.from(limitations),
      ...(jaxAnalysis ? { jaxAnalysis } : {}),
    },
  };
}
