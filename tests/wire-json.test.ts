import test from 'node:test';
import assert from 'node:assert/strict';
import { assertJsonValue } from '@netcatty/plugin-contract';
import type { JsonValue, PluginContext, VaultHostMetadata } from '@netcatty/plugin-sdk';
import type { MonitorPoint } from '../src/domain/types.js';
import { createMonitorHostBridge, toWireJson } from '../src/services/hostBridge.js';

function hasUndefinedAnywhere(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value) || hasUndefinedAnywhere(value[i])) return true;
    }
    return false;
  }
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !('value' in desc) || hasUndefinedAnywhere(desc.value)) return true;
  }
  return false;
}

test('toWireJson omits undefined keys, drops non-JSON values, and round-trips through JSON', () => {
  const sharedTagList = ['prod', 'ssh'];
  const sparse: unknown[] = ['ok'];
  sparse[2] = 42;

  const raw = {
    str: 'value',
    num: 0,
    negZero: -0,
    bool: false,
    nil: null,
    undef: undefined,
    nan: Number.NaN,
    inf: Number.POSITIVE_INFINITY,
    negInf: Number.NEGATIVE_INFINITY,
    fn: () => 'nope',
    nested: {
      keep: true,
      dropUndef: undefined,
      dropMap: new Map([['a', 1]]),
    },
    arr: [1, undefined, Number.NaN, () => {}, 'two', { a: 'x', b: undefined }],
    sparse,
    tagsA: sharedTagList,
    tagsB: sharedTagList,
  };

  const wire = toWireJson(raw);
  assert.equal(hasUndefinedAnywhere(wire), false);
  assert.doesNotThrow(() => assertJsonValue(wire));

  const json = JSON.stringify(wire);
  assert.equal(typeof json, 'string');
  const parsed = JSON.parse(json);
  assert.deepEqual(wire, parsed);
  assert.deepEqual(parsed, {
    str: 'value',
    num: 0,
    negZero: 0,
    bool: false,
    nil: null,
    nested: { keep: true },
    arr: [1, 'two', { a: 'x' }],
    sparse: ['ok', 42],
    tagsA: ['prod', 'ssh'],
    tagsB: ['prod', 'ssh'],
  });
});

test('catalog-like array of host objects with missing optional metadata survives toWireJson without undefined', () => {
  const catalogHosts = [
    {
      hostId: 'hb_min_1',
      hostBindingToken: 'hb_min_1',
      label: 'minimal-1',
      protocol: 'ssh',
      tags: [],
    },
    {
      hostId: 'hb_min_2',
      hostBindingToken: 'hb_min_2',
      label: 'minimal-2',
      hostname: undefined,
      port: undefined,
      username: undefined,
      protocol: 'ssh',
      group: undefined,
      tags: ['edge'],
      notes: undefined,
      os: undefined,
    },
  ];

  const wire = toWireJson(catalogHosts);
  assert.equal(hasUndefinedAnywhere(wire), false);
  assert.doesNotThrow(() => assertJsonValue(wire));
  assert.ok(Array.isArray(wire));
  assert.equal(wire.length, 2);

  for (const entry of wire) {
    assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry));
    for (const optionalKey of ['hostname', 'port', 'username', 'group', 'notes', 'os']) {
      assert.equal(optionalKey in entry, false, `expected ${optionalKey} to be omitted`);
    }
  }

  assert.deepEqual(JSON.parse(JSON.stringify(wire)), wire);
});

test('GPU history preserves metric gaps in JSON snapshots', () => {
  const point: MonitorPoint = {
    at: 1000, cpu: 30, memory: 50, disk: null, rx: null, tx: null, diskRead: null, diskWrite: null, latencyMs: 20,
  };
  const points: MonitorPoint[] = [
    point,
    { ...point, at: 2000, gpus: null },
    { ...point, at: 3000, gpus: [
      { index: 0, name: 'NVIDIA GeForce RTX 4080', util: 55, vram: 25 },
      { index: 1, name: 'Intel(R) UHD Graphics 770', util: 0, vram: null },
    ] },
  ];
  const wire = toWireJson({ runtime: { points } });
  assert.doesNotThrow(() => assertJsonValue(wire));
  assert.deepEqual(JSON.parse(JSON.stringify(wire)), { runtime: { points } });
});

test('selectHosts omits missing optional metadata and saveStorage sanitizes wire payload', async () => {
  const stored = new Map<string, JsonValue>();
  const warnings: string[] = [];

  const context = {
    vault: {
      async selectHosts() {
        return {
          cancelled: false as const,
          groups: [],
          hosts: [
            {
              target: { handle: 'vh_1' },
              hostBindingToken: 'hb_1',
              metadata: {
                label: 'db-01',
                hostname: '10.0.0.15',
                username: 'postgres',
                group: 'db',
                tags: ['primary'],
                protocol: 'ssh',
              } satisfies VaultHostMetadata,
            },
            {
              target: { handle: 'vh_2' },
              hostBindingToken: 'hb_2',
              metadata: undefined as unknown as VaultHostMetadata,
            },
          ],
        };
      },
    },
    storage: {
      async get() {
        return undefined;
      },
      async set(key: string, value: JsonValue) {
        assertJsonValue(value);
        stored.set(key, value);
      },
    },
    logger: {
      debug() {},
      info() {},
      warn(msg: string) {
        warnings.push(msg);
      },
      error() {},
    },
  } as unknown as PluginContext;

  const bridge = createMonitorHostBridge(context);
  const selected = await bridge.selectHosts('Select hosts');
  assert.equal(selected.length, 2);

  assert.equal('port' in selected[0], false);
  assert.equal('notes' in selected[0], false);
  assert.equal('os' in selected[0], false);
  assert.deepEqual(selected[0], {
    hostId: 'hb_1',
    hostBindingToken: 'hb_1',
    label: 'db-01',
    hostname: '10.0.0.15',
    username: 'postgres',
    protocol: 'ssh',
    group: 'db',
    tags: ['primary'],
  });

  assert.deepEqual(selected[1], {
    hostId: 'hb_2',
    hostBindingToken: 'hb_2',
    label: 'hb_2',
    protocol: 'ssh',
    tags: [],
  });

  const catalogWithHydratedUndefined = {
    [selected[0].hostId]: selected[0],
    [selected[1].hostId]: { ...selected[1], hostname: undefined, port: undefined },
  };
  await bridge.saveStorage('nc_monitor_hosts_v1', catalogWithHydratedUndefined as unknown as JsonValue);

  assert.equal(warnings.length, 0);
  const persisted = stored.get('nc_monitor_hosts_v1');
  assert.ok(persisted !== undefined);
  assert.equal(hasUndefinedAnywhere(persisted), false);
});
