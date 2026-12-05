import {
  AnalyzedFunctionSummary,
  CostFinding,
  EvidenceSource,
  FindingSeverity,
  OptimizationCategory,
  ProfiledFunctionSummary,
  ProjectScanSummary,
  RuntimeEnvironment,
  RuntimeProfilingSummary,
  StaticAnalysisSummary,
} from '../core/findings';
import {
  generateOptimizationSuggestions,
  rankOptimizationFindings,
} from '../core/optimizationEngine';
import { PythonToolchainStatus } from '../integrations/toolManager';

export interface OptimizationRecommendationEntry {
  findingId: string;
  relativePath: string;
  line: number;
  functionName?: string;
  severity: FindingSeverity;
  evidenceSource: EvidenceSource;
  evidenceLabel: 'Profiler-Confirmed' | 'Static Estimate';
  priorityScore: number;
  ruleId: string;
  title: string;
  category: OptimizationCategory;
  rationale: string;
  expectedComplexityDelta?: string;
  behaviorPreservationNotes: string[];
  edgeCaseWarnings: string[];
  originalSnippet?: string;
  suggestedSnippet?: string;
  staticComplexity?: string;
  measuredSummary?: string;
}

function formatMeasuredSummary(finding: CostFinding): string | undefined {
  const rm = finding.runtimeMetrics;
  if (!rm) {
    return undefined;
  }
  const parts: string[] = [];
  if (rm.totalTimeMs !== undefined) {
    parts.push(`${rm.totalTimeMs.toFixed(2)} ms`);
  }
  if (rm.cpuPercent !== undefined) {
    parts.push(`${rm.cpuPercent}% CPU`);
  }
  if (rm.allocatedBytes !== undefined && rm.allocatedBytes > 0) {
    parts.push(`${(rm.allocatedBytes / (1024 * 1024)).toFixed(2)} MiB`);
  }
  if (rm.callCount !== undefined) {
    parts.push(`${rm.callCount} calls`);
  }
  return parts.length > 0 ? parts.join(' | ') : undefined;
}

function buildOptimizationRecommendations(
  findings: readonly CostFinding[],
  rootPath?: string
): OptimizationRecommendationEntry[] {
  const enriched = findings.map((f) =>
    f.optimization ? f : generateOptimizationSuggestions([f], { rootPath })[0]
  );
  const ranked = rankOptimizationFindings(enriched);

  return ranked.map((f) => {
    const opt = f.optimization!;
    return {
      findingId: f.id,
      relativePath: f.relativePath,
      line: f.range.start.line,
      functionName: f.functionName,
      severity: f.severity,
      evidenceSource: opt.evidenceSource,
      evidenceLabel:
        opt.evidenceSource === 'profiler-confirmed'
          ? 'Profiler-Confirmed'
          : 'Static Estimate',
      priorityScore: opt.priorityScore,
      ruleId: opt.ruleId,
      title: opt.title,
      category: opt.category,
      rationale: opt.rationale,
      expectedComplexityDelta: opt.expectedComplexityDelta,
      behaviorPreservationNotes: opt.behaviorPreservationNotes,
      edgeCaseWarnings: opt.edgeCaseWarnings,
      originalSnippet: opt.editPreview?.originalSnippet,
      suggestedSnippet: opt.editPreview?.suggestedSnippet,
      staticComplexity: f.staticMetrics?.timeComplexity,
      measuredSummary: formatMeasuredSummary(f),
    };
  });
}

export interface PreExecutionReport {
  reportType: 'pre-execution';
  label: string;
  generatedAt: string;
  project: {
    name: string;
    rootPath: string;
    languageMode: string;
    filesScanned: number;
    pythonFiles: number;
    cppFiles: number;
    totalLinesOfCode: number;
  };
  analysis: {
    filesAnalyzed: number;
    functionsAnalyzed: number;
    classesFound: number;
    durationMs: number;
    complexityDistribution: Record<string, number>;
  };
  toolStatus: {
    pythonVersion?: string;
    radonVersion?: string;
    radonInstallHint?: string;
  };
  potentiallyExpensiveFunctions: AnalyzedFunctionSummary[];
  cpuConcerns: CostFinding[];
  memoryConcerns: CostFinding[];
  highPriorityFindings: CostFinding[];
  optimizationOpportunities: CostFinding[];
  optimizationRecommendations: OptimizationRecommendationEntry[];
  parseErrors: Array<{ relativePath: string; error: string }>;
  limitations: string[];
}

const EXPENSIVE_RANK_REGEX = /(2\^n|n\^\d+|n log n)/i;

export function buildPreExecutionReport(options: {
  scanSummary: ProjectScanSummary;
  analysisSummary: StaticAnalysisSummary;
  findings: CostFinding[];
  toolchain?: PythonToolchainStatus;
}): PreExecutionReport {
  const { scanSummary, analysisSummary, findings, toolchain } = options;

  const potentiallyExpensiveFunctions = analysisSummary.functions
    .filter(
      (fn) =>
        EXPENSIVE_RANK_REGEX.test(fn.estimatedTimeComplexity) ||
        fn.maxLoopDepth >= 2 ||
        (fn.cyclomaticComplexity !== undefined && fn.cyclomaticComplexity >= 10)
    )
    .sort((a, b) => b.maxLoopDepth - a.maxLoopDepth || (b.cyclomaticComplexity ?? 0) - (a.cyclomaticComplexity ?? 0));

  return {
    reportType: 'pre-execution',
    label: 'Static Estimate (Pre-Execution — No Code Executed)',
    generatedAt: new Date().toISOString(),
    project: {
      name: scanSummary.projectName,
      rootPath: scanSummary.rootPath,
      languageMode: scanSummary.languageMode,
      filesScanned: scanSummary.totalFilesScanned,
      pythonFiles: scanSummary.pythonFileCount,
      cppFiles: scanSummary.cppFileCount,
      totalLinesOfCode: scanSummary.totalLinesOfCode,
    },
    analysis: {
      filesAnalyzed: analysisSummary.filesAnalyzed,
      functionsAnalyzed: analysisSummary.functionsAnalyzed,
      classesFound: analysisSummary.classesFound,
      durationMs: analysisSummary.durationMs,
      complexityDistribution: analysisSummary.complexityDistribution,
    },
    toolStatus: {
      pythonVersion: toolchain?.python?.version,
      radonVersion: toolchain?.radon.available ? toolchain.radon.version : undefined,
      radonInstallHint: toolchain?.radon.available ? undefined : toolchain?.radon.installHint,
    },
    potentiallyExpensiveFunctions,
    cpuConcerns: findings.filter((f) =>
      ['nested-loop', 'repeated-computation', 'inefficient-lookup', 'inefficient-algorithm', 'recursion'].includes(
        f.category
      )
    ),
    memoryConcerns: findings.filter((f) => f.category === 'memory-allocation'),
    highPriorityFindings: findings.filter((f) => f.severity === 'critical' || f.severity === 'high'),
    optimizationOpportunities: findings.filter((f) => Boolean(f.suggestedImprovement)),
    optimizationRecommendations: buildOptimizationRecommendations(findings, scanSummary.rootPath),
    parseErrors: analysisSummary.parseErrors,
    limitations: analysisSummary.limitations,
  };
}

export interface PostExecutionReport {
  reportType: 'post-execution';
  label: string;
  generatedAt: string;
  project: {
    name: string;
    rootPath: string;
    languageMode: string;
    entryRelativePath: string;
  };
  environment: RuntimeEnvironment;
  profiling: {
    profiledAt: string;
    durationMs: number;
    totalRunTimeMs: number;
    peakMemoryBytes?: number;
    profilerMode: 'auto' | 'scalene' | 'builtin';
    functionsProfiled: number;
    confirmedBottlenecksCount: number;
    runtimeOnlyCount: number;
  };
  topMeasuredFunctions: ProfiledFunctionSummary[];
  correlationSummary: {
    confirmedCount: number;
    lowImpactCount: number;
    unconfirmedCount: number;
    runtimeOnlyCount: number;
    notProfiledCount: number;
  };
  confirmedBottlenecks: CostFinding[];
  runtimeOnlyBottlenecks: CostFinding[];
  lowRuntimeImpactFindings: CostFinding[];
  unconfirmedStaticHotspots: CostFinding[];
  notProfiledFindings: CostFinding[];
  optimizationRecommendations: OptimizationRecommendationEntry[];
  limitations: string[];
}

export function buildPostExecutionReport(options: {
  scanSummary: ProjectScanSummary;
  profilingSummary: RuntimeProfilingSummary;
  findings: CostFinding[];
}): PostExecutionReport {
  const { scanSummary, profilingSummary, findings } = options;

  const confirmedBottlenecks = findings.filter(
    (f) => f.correlation?.status === 'confirmed'
  );
  const runtimeOnlyBottlenecks = findings.filter(
    (f) => f.correlation?.status === 'runtime-only'
  );
  const lowRuntimeImpactFindings = findings.filter(
    (f) => f.correlation?.status === 'low-runtime-impact'
  );
  const unconfirmedStaticHotspots = findings.filter(
    (f) => f.correlation?.status === 'unconfirmed-hotspot'
  );
  const notProfiledFindings = findings.filter(
    (f) => !f.correlation || f.correlation.status === 'not-profiled'
  );

  const topMeasuredFunctions = [...profilingSummary.functions].sort(
    (a, b) => b.totalTimeMs - a.totalTimeMs || b.cpuPercent - a.cpuPercent
  );

  return {
    reportType: 'post-execution',
    label: 'Measured Runtime Profile (Post-Execution)',
    generatedAt: new Date().toISOString(),
    project: {
      name: scanSummary.projectName,
      rootPath: scanSummary.rootPath,
      languageMode: scanSummary.languageMode,
      entryRelativePath: profilingSummary.entryRelativePath,
    },
    environment: profilingSummary.environment,
    profiling: {
      profiledAt: profilingSummary.profiledAt,
      durationMs: profilingSummary.durationMs,
      totalRunTimeMs: profilingSummary.totalRunTimeMs,
      peakMemoryBytes: profilingSummary.peakMemoryBytes,
      profilerMode: profilingSummary.profilerMode,
      functionsProfiled: profilingSummary.functions.length,
      confirmedBottlenecksCount: profilingSummary.confirmedBottlenecksCount,
      runtimeOnlyCount: profilingSummary.runtimeOnlyCount,
    },
    topMeasuredFunctions,
    correlationSummary: {
      confirmedCount: confirmedBottlenecks.length,
      lowImpactCount: lowRuntimeImpactFindings.length,
      unconfirmedCount: unconfirmedStaticHotspots.length,
      runtimeOnlyCount: runtimeOnlyBottlenecks.length,
      notProfiledCount: notProfiledFindings.length,
    },
    confirmedBottlenecks,
    runtimeOnlyBottlenecks,
    lowRuntimeImpactFindings,
    unconfirmedStaticHotspots,
    notProfiledFindings,
    optimizationRecommendations: buildOptimizationRecommendations(findings, scanSummary.rootPath),
    limitations: profilingSummary.limitations,
  };
}
