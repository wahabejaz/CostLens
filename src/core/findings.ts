export type SupportedLanguage = 'python' | 'cpp';

export type ProjectLanguageMode = 'python' | 'cpp' | 'mixed' | 'none';

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low';

export type ConfidenceLevel = 'high' | 'medium' | 'low';

export type FindingCategory =
  | 'nested-loop'
  | 'high-complexity'
  | 'repeated-computation'
  | 'inefficient-lookup'
  | 'inefficient-algorithm'
  | 'memory-allocation'
  | 'recursion'
  | 'io-or-blocking'
  | 'numerical-compute'
  | 'other';

export interface SourcePosition {
  /** 1-based line number */
  line: number;
  /** 1-based column number */
  column: number;
}

export interface SourceRange {
  start: SourcePosition;
  end: SourcePosition;
}

export interface HalsteadMetrics {
  vocabulary: number;
  length: number;
  volume: number;
  difficulty: number;
  effort: number;
}

/**
 * Static estimates produced without executing user code.
 * Kept strictly separate from RuntimeMetrics.
 */
export interface StaticMetrics {
  isEstimate: true;
  timeComplexity?: string;
  spaceComplexity?: string;
  estimatedOperations?: string;
  loopNestingDepth?: number;
  cyclomaticComplexity?: number;
  halstead?: HalsteadMetrics;
  confidence: ConfidenceLevel;
  confidenceReason: string;
}

export interface RuntimeEnvironment {
  os: string;
  runtimeOrCompilerVersion: string;
  compilerFlags?: string[];
  inputDescription: string;
  profilerTool: string;
  toolVersion: string;
  limitations: string[];
}

export interface TimeitMeasurement {
  targetFunction: string;
  iterations: number;
  minPerIterMs: number;
  medianPerIterMs: number;
  samplesMs: number[];
  error?: string;
}

/**
 * Measured execution metrics collected by runtime profilers.
 */
export interface RuntimeMetrics {
  confirmedBottleneck: boolean;
  selfTimeMs?: number;
  totalTimeMs?: number;
  cpuPercent?: number;
  selfCpuPercent?: number;
  cumulativeCpuPercent?: number;
  peakMemoryBytes?: number;
  allocatedBytes?: number;
  callCount?: number;
  environment: RuntimeEnvironment;
}

export interface CorrelationInfo {
  status: 'confirmed' | 'unconfirmed-hotspot' | 'low-runtime-impact' | 'runtime-only' | 'not-profiled';
  explanation: string;
}

export type CorrectnessStatus = 'unverified' | 'passed' | 'failed' | 'inconclusive';

export type JaxTransformationTemplate = 'elementwise-vmap' | 'reduction-vmap';

export interface BenchmarkJaxDetails {
  transformationKind?: JaxTransformationTemplate;
  jitCompileTimeMs?: number;
  firstOptimizedCallMs?: number;
  syncStrategy?: string;
  verificationCases?: number;
  toleranceRtol?: number;
  toleranceAtol?: number;
  benchmarkSize?: number;
  jaxVersion?: string;
  jaxlibVersion?: string;
  x64Enabled?: boolean;
  devices?: string[];
}

export interface BenchmarkMetrics {
  runs: number;
  warmupRuns: number;
  originalMedianMs: number;
  optimizedMedianMs: number;
  originalStdDevMs?: number;
  optimizedStdDevMs?: number;
  originalPeakMemoryBytes?: number;
  optimizedPeakMemoryBytes?: number;
  speedupFactor?: number;
  memoryDeltaBytes?: number;
  originalSamplesMs?: number[];
  optimizedSamplesMs?: number[];
  jax?: BenchmarkJaxDetails;
  environment: RuntimeEnvironment;
}

export type OptimizationCategory =
  | 'algorithmic'
  | 'data-structure'
  | 'memory'
  | 'loop-hoisting'
  | 'structure'
  | 'numerical-acceleration';

export type EvidenceSource = 'profiler-confirmed' | 'static-estimate';

export type OptimizationTransformationKind = 'code-transformation' | 'guidance-only';

export interface OptimizationEditPreview {
  filePath: string;
  targetRange: SourceRange;
  originalSnippet: string;
  suggestedSnippet: string;
  isSafeAutoApply: boolean;
  /** Optional module-level import line required by suggestedSnippet (e.g. 'import functools'). */
  requiredImport?: string;
}

export interface JaxOptimizationMetadata {
  transformationKind: JaxTransformationTemplate;
  requiresDependency: 'jax';
  inputDescription: string;
}

export interface JaxTransformDetails {
  transformationKind: JaxTransformationTemplate;
  helperName: string;
  requiredImport: string;
  targetRange: SourceRange;
  originalSnippet: string;
  suggestedSnippet: string;
  inputDescription: string;
  expectedComplexityDelta: string;
  title: string;
  explanation: string;
  rationale: string;
  suggestedImprovement: string;
  assumptions: string[];
  behaviorPreservationNotes: string[];
  edgeCaseWarnings: string[];
  confidence: ConfidenceLevel;
  confidenceReason: string;
  timeComplexity?: string;
  spaceComplexity?: string;
}

export interface OptimizationSuggestion {
  ruleId: string;
  title: string;
  strategyTitle: string;
  category: OptimizationCategory;
  transformationKind?: OptimizationTransformationKind;
  rationale: string;
  explanation: string;
  expectedComplexityDelta?: string;
  priorityScore: number;
  confidence: ConfidenceLevel;
  evidenceSource: EvidenceSource;
  assumptions: string[];
  behaviorPreservationNotes: string[];
  edgeCaseWarnings: string[];
  editPreview?: OptimizationEditPreview;
  jax?: JaxOptimizationMetadata;
  candidateFilePath?: string;
  candidateCode?: string;
  correctnessStatus: CorrectnessStatus;
  correctnessDetails?: string;
  benchmark?: BenchmarkMetrics;
}

export type OptimizationInfo = OptimizationSuggestion;

/**
 * Unified Internal Representation (IR) for both Python and C++ findings.
 */
export interface CostFinding {
  id: string;
  language: SupportedLanguage;
  filePath: string;
  relativePath: string;
  functionName?: string;
  range: SourceRange;
  category: FindingCategory;
  severity: FindingSeverity;
  sourceTool: string;
  title: string;
  explanation: string;
  rationale: string;
  suggestedImprovement: string;
  staticMetrics?: StaticMetrics;
  runtimeMetrics?: RuntimeMetrics;
  correlation?: CorrelationInfo;
  optimization?: OptimizationSuggestion;
  jaxTransform?: JaxTransformDetails;
}

export interface ScannedFileInfo {
  filePath: string;
  relativePath: string;
  language: SupportedLanguage;
  sizeBytes: number;
  lineCount: number;
}

export interface DetectedConfigFile {
  relativePath: string;
  kind:
    | 'python-pyproject'
    | 'python-requirements'
    | 'python-setup'
    | 'python-pipfile'
    | 'cpp-cmake'
    | 'cpp-compile-commands'
    | 'cpp-makefile'
    | 'cpp-meson'
    | 'cpp-clang-tidy'
    | 'cpp-vcpkg'
    | 'cpp-conan';
}

export interface DetectedDependency {
  name: string;
  sourceFile: string;
  ecosystem: SupportedLanguage;
}

export interface SkippedFileNotice {
  relativePath: string;
  reason: 'size-limit' | 'read-error';
  detail?: string;
}

export interface ProjectScanSummary {
  projectName: string;
  rootPath: string;
  languageMode: ProjectLanguageMode;
  scannedAt: string;
  durationMs: number;
  totalFilesScanned: number;
  totalLinesOfCode: number;
  pythonFileCount: number;
  cppFileCount: number;
  files: ScannedFileInfo[];
  detectedConfigs: DetectedConfigFile[];
  dependencies: DetectedDependency[];
  skippedFiles: SkippedFileNotice[];
  excludedCount: number;
  cancelled: boolean;
}

export interface AnalyzedFunctionSummary {
  language: SupportedLanguage;
  filePath: string;
  relativePath: string;
  name: string;
  qualifiedName: string;
  range: SourceRange;
  loopCount: number;
  maxLoopDepth: number;
  conditionalCount: number;
  callCount: number;
  isRecursive: boolean;
  estimatedTimeComplexity: string;
  estimatedSpaceComplexity: string;
  cyclomaticComplexity?: number;
  cyclomaticRank?: string;
  halstead?: HalsteadMetrics;
  confidence: ConfidenceLevel;
  confidenceReason: string;
}

export interface JaxSuitabilityDiagnostic {
  relativePath: string;
  functionName: string;
  line: number;
  reasons: string[];
}

export interface JaxSuitabilityAnalysis {
  candidatesCount: number;
  unsuitable: JaxSuitabilityDiagnostic[];
  limitations: string[];
  jaxAvailable: boolean;
  jaxVersion?: string;
}

export interface StaticAnalysisSummary {
  analyzedAt: string;
  durationMs: number;
  filesAnalyzed: number;
  functionsAnalyzed: number;
  classesFound: number;
  complexityDistribution: Record<string, number>;
  highPriorityCount: number;
  cpuConcernsCount: number;
  memoryConcernsCount: number;
  optimizationOpportunitiesCount: number;
  functions: AnalyzedFunctionSummary[];
  parseErrors: Array<{ relativePath: string; error: string }>;
  limitations: string[];
  jaxAnalysis?: JaxSuitabilityAnalysis;
}

export interface ProfiledFunctionSummary {
  language: SupportedLanguage;
  filePath: string;
  relativePath: string;
  name: string;
  qualifiedName: string;
  range: SourceRange;
  selfTimeMs: number;
  totalTimeMs: number;
  cpuPercent: number;
  selfCpuPercent?: number;
  cumulativeCpuPercent?: number;
  pythonCpuPercent?: number;
  cCpuPercent?: number;
  peakMemoryBytes?: number;
  allocatedBytes?: number;
  callCount?: number;
  confirmedBottleneck: boolean;
  sourceProfiler: string;
  timeit?: TimeitMeasurement;
}

export interface RuntimeProfilingSummary {
  profiledAt: string;
  durationMs: number;
  entryFile: string;
  entryRelativePath: string;
  profilerMode: 'auto' | 'scalene' | 'builtin';
  totalRunTimeMs: number;
  peakMemoryBytes?: number;
  confirmedBottlenecksCount: number;
  runtimeOnlyCount: number;
  functions: ProfiledFunctionSummary[];
  timeit?: TimeitMeasurement;
  environment: RuntimeEnvironment;
  limitations: string[];
}

export interface BenchmarkComparisonEntry {
  findingId: string;
  filePath: string;
  relativePath: string;
  functionName?: string;
  ruleId: string;
  optimizationTitle: string;
  category: OptimizationCategory;
  evidenceSource: EvidenceSource;
  correctnessStatus: CorrectnessStatus;
  correctnessDetails?: string;
  benchmark?: BenchmarkMetrics;
  jax?: JaxOptimizationMetadata;
  accepted?: boolean;
  notes?: string;
}

export interface BenchmarkRunSummary {
  benchmarkedAt: string;
  durationMs: number;
  entryRelativePath?: string;
  runs: number;
  warmupRuns: number;
  totalEvaluated: number;
  passedCount: number;
  failedCount: number;
  inconclusiveCount: number;
  improvedCount: number;
  regressedCount: number;
  entries: BenchmarkComparisonEntry[];
  environment: RuntimeEnvironment;
  limitations: string[];
}
