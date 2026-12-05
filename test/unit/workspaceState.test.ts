import * as assert from 'assert';
import { ProjectScanSummary, RuntimeProfilingSummary } from '../../src/core/findings';
import { WorkspaceStateStore } from '../../src/utils/workspaceState';

describe('WorkspaceStateStore', () => {
  it('transitions scan states and emits change events', () => {
    const store = new WorkspaceStateStore();
    let events = 0;
    store.on('change', () => {
      events++;
    });

    assert.strictEqual(store.getSnapshot().scanStatus, 'idle');

    store.setScanning();
    assert.strictEqual(store.getSnapshot().scanStatus, 'scanning');

    const mockSummary: ProjectScanSummary = {
      projectName: 'demo',
      rootPath: '/demo',
      languageMode: 'python',
      scannedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 12,
      totalFilesScanned: 2,
      totalLinesOfCode: 40,
      pythonFileCount: 2,
      cppFileCount: 0,
      files: [],
      detectedConfigs: [],
      dependencies: [],
      skippedFiles: [],
      excludedCount: 1,
      cancelled: false,
    };

    store.setScanResult(mockSummary);
    assert.strictEqual(store.getSnapshot().scanStatus, 'ready');
    assert.strictEqual(store.getSnapshot().scanSummary?.projectName, 'demo');

    store.clear();
    assert.strictEqual(store.getSnapshot().scanStatus, 'idle');
    assert.strictEqual(store.getSnapshot().scanSummary, undefined);
    assert.strictEqual(events, 3);
  });

  it('transitions profiling states and clears profilingSummary', () => {
    const store = new WorkspaceStateStore();
    store.setProfiling();
    assert.strictEqual(store.getSnapshot().profilingStatus, 'running');

    const mockProfile: RuntimeProfilingSummary = {
      profiledAt: '2026-12-05T00:00:00.000Z',
      durationMs: 120,
      entryFile: '/demo/app.py',
      entryRelativePath: 'app.py',
      profilerMode: 'auto',
      totalRunTimeMs: 42.5,
      peakMemoryBytes: 1024 * 1024,
      confirmedBottlenecksCount: 1,
      runtimeOnlyCount: 0,
      functions: [],
      environment: {
        os: 'Windows',
        runtimeOrCompilerVersion: 'Python 3.12.0',
        inputDescription: 'app.py',
        profilerTool: 'cProfile+tracemalloc',
        toolVersion: 'Python 3.12.0 stdlib',
        limitations: [],
      },
      limitations: [],
    };

    store.setProfilingResult(mockProfile, []);
    assert.strictEqual(store.getSnapshot().profilingStatus, 'completed');
    assert.strictEqual(store.getSnapshot().profilingSummary?.totalRunTimeMs, 42.5);

    store.clear();
    assert.strictEqual(store.getSnapshot().profilingStatus, 'not_run');
    assert.strictEqual(store.getSnapshot().profilingSummary, undefined);
  });
});
