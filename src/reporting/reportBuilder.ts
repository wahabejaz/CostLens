import {
  AnalyzedFunctionSummary,
  CostFinding,
  ProfiledFunctionSummary,
  ProjectScanSummary,
  RuntimeEnvironment,
  RuntimeProfilingSummary,
  StaticAnalysisSummary,
} from '../core/findings';
import { PythonToolchainStatus } from '../integrations/toolManager';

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
    limitations: profilingSummary.limitations,
  };
}
