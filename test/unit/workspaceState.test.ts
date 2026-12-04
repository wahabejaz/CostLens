import * as assert from 'assert';
import { ProjectScanSummary } from '../../src/core/findings';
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
});
