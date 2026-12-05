import {
  AnalyzedFunctionSummary,
  CostFinding,
  ProjectScanSummary,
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
