import * as path from 'path';
import {
  AnalyzedFunctionSummary,
  CorrelationInfo,
  CostFinding,
  FindingSeverity,
  ProfiledFunctionSummary,
  RuntimeMetrics,
  RuntimeProfilingSummary,
} from './findings';

export interface CorrelationOptions {
  bottleneckCpuThresholdPercent?: number;
  memoryBottleneckThresholdBytes?: number;
}

export interface CorrelationResult {
  findings: CostFinding[];
  profilingSummary: RuntimeProfilingSummary;
  counts: {
    confirmed: number;
    lowRuntimeImpact: number;
    unconfirmedHotspot: number;
    runtimeOnly: number;
    notProfiled: number;
  };
}

const DEFAULT_CPU_THRESHOLD_PERCENT = 15;
const DEFAULT_MEMORY_THRESHOLD_BYTES = 10 * 1024 * 1024; // 10 MiB

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function normalizePathKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isModuleFrame(fn: ProfiledFunctionSummary): boolean {
  return fn.name === '<module>' || fn.qualifiedName === '<module>';
}

function isFunctionBottleneck(
  fn: ProfiledFunctionSummary,
  totalRunTimeMs: number,
  cpuThresholdPercent: number,
  memoryThresholdBytes: number
): boolean {
  if (isModuleFrame(fn)) {
    // Only flag top-level <module> code if its own self time (not child calls) dominates runtime
    const selfPct = totalRunTimeMs > 0 ? (fn.selfTimeMs / totalRunTimeMs) * 100 : 0;
    return selfPct >= cpuThresholdPercent;
  }
  if (fn.confirmedBottleneck || fn.cpuPercent >= cpuThresholdPercent) {
    return true;
  }
  if (fn.allocatedBytes !== undefined && fn.allocatedBytes >= memoryThresholdBytes) {
    return true;
  }
  return false;
}

function formatMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(2)} ms`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

function toRuntimeMetrics(
  fn: ProfiledFunctionSummary,
  confirmed: boolean,
  environment: RuntimeProfilingSummary['environment']
): RuntimeMetrics {
  return {
    confirmedBottleneck: confirmed,
    selfTimeMs: fn.selfTimeMs,
    totalTimeMs: fn.totalTimeMs,
    cpuPercent: fn.cpuPercent,
    selfCpuPercent: fn.selfCpuPercent,
    cumulativeCpuPercent: fn.cumulativeCpuPercent,
    peakMemoryBytes: fn.peakMemoryBytes,
    allocatedBytes: fn.allocatedBytes,
    callCount: fn.callCount,
    environment,
  };
}

function findMatchingProfiledFunction(
  finding: CostFinding,
  byQualifiedKey: Map<string, ProfiledFunctionSummary>,
  byShortKey: Map<string, ProfiledFunctionSummary>,
  byFile: Map<string, ProfiledFunctionSummary[]>
): ProfiledFunctionSummary | undefined {
  const fileKey = normalizePathKey(finding.filePath);

  if (finding.functionName) {
    const exact = byQualifiedKey.get(`${fileKey}:${finding.functionName}`);
    if (exact) {
      return exact;
    }
    const shortName = finding.functionName.split('.').pop() ?? finding.functionName;
    const shortMatch = byShortKey.get(`${fileKey}:${shortName}`);
    if (shortMatch) {
      return shortMatch;
    }
  }

  const fileFns = byFile.get(fileKey) ?? [];
  const line = finding.range.start.line;
  for (const fn of fileFns) {
    if (isModuleFrame(fn)) {
      continue;
    }
    if (line >= fn.range.start.line && line <= fn.range.end.line) {
      return fn;
    }
  }

  return undefined;
}

/**
 * Correlates static CostFindings with measured runtime profiling metrics while
 * strictly preserving `staticMetrics` (`isEstimate: true`) separately from
 * `runtimeMetrics`.
 */
export function correlateFindings(
  staticFindings: readonly CostFinding[],
  profilingSummary: RuntimeProfilingSummary,
  options?: CorrelationOptions & { staticFunctions?: readonly AnalyzedFunctionSummary[] }
): CorrelationResult {
  const cpuThreshold = options?.bottleneckCpuThresholdPercent ?? DEFAULT_CPU_THRESHOLD_PERCENT;
  const memThreshold = options?.memoryBottleneckThresholdBytes ?? DEFAULT_MEMORY_THRESHOLD_BYTES;

  const byQualifiedKey = new Map<string, ProfiledFunctionSummary>();
  const byShortKey = new Map<string, ProfiledFunctionSummary>();
  const ambiguousShortKeys = new Set<string>();
  const byFile = new Map<string, ProfiledFunctionSummary[]>();
  const profiledFiles = new Set<string>([normalizePathKey(profilingSummary.entryFile)]);

  const updatedFunctions: ProfiledFunctionSummary[] = profilingSummary.functions.map((fn) => {
    const confirmed = isFunctionBottleneck(
      fn,
      profilingSummary.totalRunTimeMs,
      cpuThreshold,
      memThreshold
    );
    const updated: ProfiledFunctionSummary = {
      ...fn,
      confirmedBottleneck: confirmed,
    };
    const fileKey = normalizePathKey(updated.filePath);
    profiledFiles.add(fileKey);

    if (!isModuleFrame(updated)) {
      byQualifiedKey.set(`${fileKey}:${updated.qualifiedName}`, updated);
      const shortKey = `${fileKey}:${updated.name}`;
      if (!ambiguousShortKeys.has(shortKey)) {
        if (byShortKey.has(shortKey)) {
          byShortKey.delete(shortKey);
          ambiguousShortKeys.add(shortKey);
        } else {
          byShortKey.set(shortKey, updated);
        }
      }
    }

    const list = byFile.get(fileKey) ?? [];
    list.push(updated);
    byFile.set(fileKey, list);
    return updated;
  });

  const matchedProfileKeys = new Set<string>();
  const correlatedFindings: CostFinding[] = [];
  const counts = {
    confirmed: 0,
    lowRuntimeImpact: 0,
    unconfirmedHotspot: 0,
    runtimeOnly: 0,
    notProfiled: 0,
  };

  for (const finding of staticFindings) {
    // Preserve staticMetrics untouched (never mutate or overwrite with runtime values)
    const clonedFinding: CostFinding = {
      ...finding,
      staticMetrics: finding.staticMetrics ? { ...finding.staticMetrics } : undefined,
    };

    const matchedFn = findMatchingProfiledFunction(
      clonedFinding,
      byQualifiedKey,
      byShortKey,
      byFile
    );

    if (matchedFn) {
      const fnIdentity = `${normalizePathKey(matchedFn.filePath)}:${matchedFn.qualifiedName}:${matchedFn.range.start.line}`;
      matchedProfileKeys.add(fnIdentity);

      const confirmed = matchedFn.confirmedBottleneck;
      const runtimeMetrics = toRuntimeMetrics(matchedFn, confirmed, profilingSummary.environment);
      const callsText =
        matchedFn.callCount !== undefined ? `, ${matchedFn.callCount} call(s)` : '';
      const memText =
        matchedFn.allocatedBytes !== undefined && matchedFn.allocatedBytes > 0
          ? `, ${formatBytes(matchedFn.allocatedBytes)} allocated`
          : '';

      const correlation: CorrelationInfo = confirmed
        ? {
            status: 'confirmed',
            explanation: `Confirmed bottleneck at runtime: ${formatMs(matchedFn.totalTimeMs)} total (${matchedFn.cpuPercent}% CPU${callsText}${memText}) via ${matchedFn.sourceProfiler}.`,
          }
        : {
            status: 'low-runtime-impact',
            explanation: `Function executed during profiling (${formatMs(matchedFn.totalTimeMs)} total, ${matchedFn.cpuPercent}% CPU${callsText}${memText}), below the ${cpuThreshold}% bottleneck threshold for this input.`,
          };

      if (confirmed) {
        counts.confirmed++;
      } else {
        counts.lowRuntimeImpact++;
      }

      correlatedFindings.push({
        ...clonedFinding,
        runtimeMetrics,
        correlation,
      });
    } else {
      const fileKey = normalizePathKey(clonedFinding.filePath);
      if (profiledFiles.has(fileKey)) {
        counts.unconfirmedHotspot++;
        correlatedFindings.push({
          ...clonedFinding,
          runtimeMetrics: undefined,
          correlation: {
            status: 'unconfirmed-hotspot',
            explanation:
              'Module participated in the profiled run, but this function was not executed for the given input.',
          },
        });
      } else {
        counts.notProfiled++;
        correlatedFindings.push({
          ...clonedFinding,
          runtimeMetrics: undefined,
          correlation: {
            status: 'not-profiled',
            explanation:
              'File was not executed during this profiling run; static estimate remains unprofiled.',
          },
        });
      }
    }
  }

  // Emit runtime-only findings for profiler-confirmed hotspots with no static finding
  let rtCounter = 1;
  for (const fn of updatedFunctions) {
    if (!fn.confirmedBottleneck) {
      continue;
    }
    const fnIdentity = `${normalizePathKey(fn.filePath)}:${fn.qualifiedName}:${fn.range.start.line}`;
    if (matchedProfileKeys.has(fnIdentity)) {
      continue;
    }

    counts.runtimeOnly++;
    const isMemoryDominated =
      fn.allocatedBytes !== undefined &&
      fn.allocatedBytes >= memThreshold &&
      fn.cpuPercent < cpuThreshold;

    const callsText = fn.callCount !== undefined ? `, ${fn.callCount} call(s)` : '';
    const memText =
      fn.allocatedBytes !== undefined && fn.allocatedBytes > 0
        ? `, ${formatBytes(fn.allocatedBytes)} allocated`
        : '';

    const langPrefix = fn.language === 'cpp' ? 'cpp' : 'py';
    correlatedFindings.push({
      id: `${langPrefix}-rt-${rtCounter++}`,
      language: fn.language,
      filePath: fn.filePath,
      relativePath: fn.relativePath,
      functionName: fn.qualifiedName,
      range: fn.range,
      category: isMemoryDominated ? 'memory-allocation' : 'other',
      severity: fn.cpuPercent >= 50 ? 'critical' : 'high',
      sourceTool: fn.sourceProfiler,
      title: `Runtime-only hotspot in ${fn.qualifiedName} (${fn.cpuPercent}% CPU, ${formatMs(fn.totalTimeMs)})`,
      explanation: `Measured runtime execution spent ${formatMs(fn.totalTimeMs)} total / ${formatMs(fn.selfTimeMs)} self (${fn.cpuPercent}% CPU${callsText}${memText}) in \`${fn.qualifiedName}\`, without a triggering static complexity warning.`,
      rationale:
        'Runtime hotspots without static complexity warnings commonly arise from high call frequency, external/C-extension operations, I/O blocking, or inter-procedural call chains.',
      suggestedImprovement:
        'Inspect callers and hot lines inside this function; reduce invocation frequency, batch work, or cache repeated calls.',
      runtimeMetrics: toRuntimeMetrics(fn, true, profilingSummary.environment),
      correlation: {
        status: 'runtime-only',
        explanation:
          'Profiler-confirmed runtime bottleneck with no matching static finding.',
      },
    });
  }

  correlatedFindings.sort((a, b) => {
    const aConfirmed = a.runtimeMetrics?.confirmedBottleneck ? 0 : 1;
    const bConfirmed = b.runtimeMetrics?.confirmedBottleneck ? 0 : 1;
    if (aConfirmed !== bConfirmed) {
      return aConfirmed - bConfirmed;
    }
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
    findings: correlatedFindings,
    profilingSummary: {
      ...profilingSummary,
      functions: updatedFunctions,
      confirmedBottlenecksCount: updatedFunctions.filter((f) => f.confirmedBottleneck).length,
      runtimeOnlyCount: counts.runtimeOnly,
    },
    counts,
  };
}
