import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  PluginCodeEditor,
  PluginDataGrid,
  type PluginDataGridColumn,
  type PluginDataGridSort,
} from '@netcatty/plugin-sdk/host-react';
import type { SafeContainerAction, SafeServiceAction } from '../../domain/collectors';
import type { I18nKey } from '../../domain/i18n';
import type {
  ContainerRow,
  LogPriorityFilter,
  MonitorHostRef,
  MonitorOsFamily,
  SystemdServiceRow,
  SystemLogSource,
} from '../../domain/types';
import type { MonitorHostBridge } from '../../services/hostBridge';
import { WindowsAdminRequiredError, type MonitorEngine } from '../../services/monitorEngine';

export interface ServicesTabProps {
  host: MonitorHostRef;
  osFamily?: MonitorOsFamily;
  engine: MonitorEngine;
  bridge: MonitorHostBridge;
  t: (key: I18nKey) => string;
}

type PendingOp =
  | { kind: 'service'; unit: string; action: SafeServiceAction }
  | { kind: 'container'; runtime: 'docker' | 'podman'; id: string; name: string; action: SafeContainerAction };

type LogTarget =
  | { kind: 'service'; unit: string }
  | { kind: 'container'; runtime: 'docker' | 'podman'; id: string; name: string }
  | { kind: 'system'; source: SystemLogSource };

function formatInspectionError(err: unknown, t: ServicesTabProps['t']): string {
  if (err instanceof WindowsAdminRequiredError) return t('windowsAdminRequired');
  return err instanceof Error ? err.message : String(err);
}

export default function ServicesTab({ host, osFamily, engine, bridge, t }: ServicesTabProps) {
  const [services, setServices] = useState<SystemdServiceRow[]>([]);
  const [containers, setContainers] = useState<ContainerRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [subMode, setSubMode] = useState<'services' | 'containers'>('services');
  const [stateFilter, setStateFilter] = useState<'all' | 'active' | 'failed'>('all');
  const [query, setQuery] = useState('');
  const [serviceSort, setServiceSort] = useState<PluginDataGridSort | null>({ column: 'unit', direction: 'asc' });
  const [containerSort, setContainerSort] = useState<PluginDataGridSort | null>({ column: 'name', direction: 'asc' });
  const [selectedUnit, setSelectedUnit] = useState<string | null>(null);
  const [selectedContainerKey, setSelectedContainerKey] = useState<string | null>(null);

  const [logTarget, setLogTarget] = useState<LogTarget | null>(null);
  const [logLines, setLogLines] = useState<50 | 120 | 500>(120);
  const [logPriority, setLogPriority] = useState<LogPriorityFilter>('warn');
  const [logKeyword, setLogKeyword] = useState('');
  const [logOutput, setLogOutput] = useState({ text: '', isError: false });
  const [logLoading, setLogLoading] = useState(false);

  const [pendingOp, setPendingOp] = useState<PendingOp | null>(null);
  const [opBusy, setOpBusy] = useState(false);

  const flashNotice = useCallback((msg: string) => {
    setNotice(msg);
    setTimeout(() => {
      setNotice((curr) => (curr === msg ? null : curr));
    }, 2_600);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await engine.fetchServicesAndContainers(host);
      setServices(data.services);
      setContainers(data.containers);
    } catch (err) {
      setError(formatInspectionError(err, t));
    } finally {
      setLoading(false);
    }
  }, [engine, host, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredServices = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = services.filter((s) => {
      if (stateFilter === 'active' && s.activeState !== 'active') return false;
      if (stateFilter === 'failed' && s.activeState !== 'failed') return false;
      if (!q) return true;
      return s.unit.toLowerCase().includes(q) || s.description.toLowerCase().includes(q);
    });
    if (serviceSort) {
      const dir = serviceSort.direction === 'asc' ? 1 : -1;
      list.sort((a, b) => {
        switch (serviceSort.column) {
          case 'active': return a.activeState.localeCompare(b.activeState) * dir;
          case 'sub': return a.subState.localeCompare(b.subState) * dir;
          case 'load': return a.loadState.localeCompare(b.loadState) * dir;
          case 'manager': return (a.manager ?? 'systemd').localeCompare(b.manager ?? 'systemd') * dir;
          case 'description': return a.description.localeCompare(b.description) * dir;
          default: return a.unit.localeCompare(b.unit) * dir;
        }
      });
    }
    return list;
  }, [services, stateFilter, query, serviceSort]);

  const filteredContainers = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = containers.filter((c) => {
      if (stateFilter === 'active' && c.state !== 'running') return false;
      if (stateFilter === 'failed' && c.state === 'running') return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.image.toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q)
      );
    });
    if (containerSort) {
      const dir = containerSort.direction === 'asc' ? 1 : -1;
      list.sort((a, b) => {
        switch (containerSort.column) {
          case 'runtime': return a.runtime.localeCompare(b.runtime) * dir;
          case 'state': return a.state.localeCompare(b.state) * dir;
          case 'cpu': {
            const av = Number.parseFloat(a.cpuPercent ?? '-1');
            const bv = Number.parseFloat(b.cpuPercent ?? '-1');
            return ((Number.isFinite(av) ? av : -1) - (Number.isFinite(bv) ? bv : -1)) * dir;
          }
          case 'mem': {
            const av = Number.parseFloat(a.memPercent ?? '-1');
            const bv = Number.parseFloat(b.memPercent ?? '-1');
            return ((Number.isFinite(av) ? av : -1) - (Number.isFinite(bv) ? bv : -1)) * dir;
          }
          case 'status': return a.status.localeCompare(b.status) * dir;
          case 'image': return a.image.localeCompare(b.image) * dir;
          default: return a.name.localeCompare(b.name) * dir;
        }
      });
    }
    return list;
  }, [containers, stateFilter, query, containerSort]);

  const serviceColumns = useMemo<PluginDataGridColumn[]>(
    () => [
      { name: 'unit', type: 'text', width: 220, sortable: true },
      { name: 'manager', type: 'text', width: 84, sortable: true },
      { name: 'active', type: 'text', width: 92, sortable: true },
      { name: 'sub', type: 'text', width: 92, sortable: true },
      { name: 'load', type: 'text', width: 84, sortable: true },
      { name: 'description', type: 'text', width: 320, sortable: true },
    ],
    [],
  );

  const containerColumns = useMemo<PluginDataGridColumn[]>(
    () => [
      { name: 'runtime', type: 'text', width: 76, sortable: true },
      { name: 'name', type: 'text', width: 160, sortable: true },
      { name: 'state', type: 'text', width: 88, sortable: true },
      { name: 'cpu', type: 'text', width: 76, sortable: true },
      { name: 'mem', type: 'text', width: 145, sortable: true },
      { name: 'netIo', type: 'text', width: 135 },
      { name: 'blockIo', type: 'text', width: 125 },
      { name: 'status', type: 'text', width: 140, sortable: true },
      { name: 'image', type: 'text', width: 185, sortable: true },
      { name: 'ports', type: 'text', width: 160 },
    ],
    [],
  );

  const defaultSystemLogSource: SystemLogSource =
    osFamily === 'macos' ? 'macos' : osFamily === 'windows' ? 'windows' : 'journald';

  const fetchLogsForTarget = useCallback(
    async (target: LogTarget, lines: 50 | 120 | 500, priority: LogPriorityFilter) => {
      setLogTarget(target);
      setLogPriority(priority);
      setLogLoading(true);
      setLogOutput({ text: t('logsLoading'), isError: false });
      try {
        const out =
          target.kind === 'service'
            ? await engine.fetchServiceLogs(host, target.unit, lines, priority)
            : target.kind === 'container'
              ? await engine.fetchContainerLogs(host, target.runtime, target.id, lines)
              : await engine.fetchSystemLogs(host, target.source, lines, priority);
        setLogOutput({ text: out, isError: false });
      } catch (err) {
        setLogOutput({ text: formatInspectionError(err, t), isError: true });
      } finally {
        setLogLoading(false);
      }
    },
    [engine, host, t],
  );

  const executeOp = async (op: PendingOp) => {
    setOpBusy(true);
    setError(null);
    setNotice(null);
    try {
      const msg =
        op.kind === 'service'
          ? await engine.runServiceAction(host, op.unit, op.action)
          : await engine.runContainerAction(host, op.runtime, op.id, op.action);
      flashNotice(msg);
      setPendingOp(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPendingOp(null);
    } finally {
      setOpBusy(false);
    }
  };

  const requestOp = async (op: PendingOp) => {
    const targetLabel = op.kind === 'service' ? op.unit : `${op.runtime}:${op.name}`;
    const hostConfirmed = await bridge.confirmAction({
      title: t('confirmOpTitle'),
      message: `${op.action.toUpperCase()} ${targetLabel} on ${host.label}?`,
      confirmLabel: op.action.toUpperCase(),
      destructive: op.action === 'stop',
    });
    if (hostConfirmed === true) {
      await executeOp(op);
    } else if (hostConfirmed === null) {
      setPendingOp(op);
    }
  };

  const selectedService = useMemo(
    () => (subMode === 'services' && selectedUnit ? filteredServices.find((s) => s.unit === selectedUnit) ?? null : null),
    [subMode, selectedUnit, filteredServices],
  );
  const selectedContainer = useMemo(
    () =>
      subMode === 'containers' && selectedContainerKey
        ? filteredContainers.find((c) => `${c.runtime}:${c.id}` === selectedContainerKey) ?? null
        : null,
    [subMode, selectedContainerKey, filteredContainers],
  );

  const selectedServiceIndices = useMemo(() => {
    if (!selectedUnit) return [];
    const idx = filteredServices.findIndex((s) => s.unit === selectedUnit);
    return idx >= 0 ? [idx] : [];
  }, [filteredServices, selectedUnit]);

  const selectedContainerIndices = useMemo(() => {
    if (!selectedContainerKey) return [];
    const idx = filteredContainers.findIndex((c) => `${c.runtime}:${c.id}` === selectedContainerKey);
    return idx >= 0 ? [idx] : [];
  }, [filteredContainers, selectedContainerKey]);

  const displayedLogText = useMemo(() => {
    const { text, isError } = logOutput;
    const kw = logKeyword.trim().toLowerCase();
    if (!kw || logLoading || isError) return text;
    const matched = text
      .split(/\r?\n/)
      .filter((line) => line.toLowerCase().includes(kw));
    return matched.length > 0 ? matched.join('\n') : `(no lines matching "${logKeyword.trim()}")`;
  }, [logOutput, logKeyword, logLoading]);

  const logTitle = useMemo(() => {
    if (!logTarget) return null;
    if (logTarget.kind === 'service') return logTarget.unit;
    if (logTarget.kind === 'container') return `${logTarget.runtime}:${logTarget.name}`;
    return `${t('systemLogsTitle')} (${logTarget.source})`;
  }, [logTarget, t]);

  const handleCopyLogs = async () => {
    if (!logTitle) return;
    const ok = await bridge.copyText(displayedLogText, `Copy Logs (${logTitle})`);
    flashNotice(ok ? t('copied') : t('copyFailed'));
  };

  const isSystemdService = !selectedService?.manager || selectedService.manager === 'systemd';

  return (
    <div className="nm-content-flush">
      <div className="nm-toolbar" style={{ padding: '0 0 8px', borderBottom: 'none' }}>
        <div className="nm-toolbar-group">
          <div className="nm-segmented">
            <button
              type="button"
              className={`nm-seg-btn ${subMode === 'services' ? 'nm-seg-btn-active' : ''}`}
              onClick={() => setSubMode('services')}
            >
              {t('servicesTitle')} ({services.length})
            </button>
            <button
              type="button"
              className={`nm-seg-btn ${subMode === 'containers' ? 'nm-seg-btn-active' : ''}`}
              onClick={() => setSubMode('containers')}
            >
              {t('containersTitle')} ({containers.length})
            </button>
          </div>
          <input
            type="search"
            className="nm-input nm-search"
            placeholder={t('searchServices')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select
            className="nm-select"
            value={stateFilter}
            onChange={(e) => setStateFilter(e.target.value as 'all' | 'active' | 'failed')}
          >
            <option value="all">{t('allStates')}</option>
            <option value="active">{t('activeOnly')}</option>
            <option value="failed">{t('failedOnly')}</option>
          </select>
        </div>
        <div className="nm-toolbar-group">
          <button
            type="button"
            className="nm-btn"
            onClick={() => void fetchLogsForTarget({ kind: 'system', source: defaultSystemLogSource }, logLines, 'warn')}
          >
            {t('systemLogsTitle')}
          </button>
          <button type="button" className="nm-btn" onClick={() => void load()} disabled={loading}>
            {t('refreshNow')}
          </button>
        </div>
      </div>

      {error && (
        <div className="nm-inline-banner" style={{ borderColor: 'var(--plugin-crit)' }}>
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="nm-inline-banner" style={{ borderColor: 'var(--plugin-ok)' }}>
          <span className="nm-mono">{notice}</span>
        </div>
      )}

      {selectedService && (
        <div className="nm-action-bar">
          <span className="nm-mono">
            <strong>{selectedService.unit}</strong> · {selectedService.activeState}/{selectedService.subState}
            {selectedService.manager ? ` (${selectedService.manager})` : ''}
          </span>
          <div className="nm-toolbar-group">
            {isSystemdService && (
              <>
                <button
                  type="button"
                  className="nm-btn nm-btn-sm"
                  disabled={opBusy}
                  onClick={() => void requestOp({ kind: 'service', unit: selectedService.unit, action: 'start' })}
                >
                  {t('actionStart')}
                </button>
                <button
                  type="button"
                  className="nm-btn nm-btn-sm"
                  disabled={opBusy}
                  onClick={() => void requestOp({ kind: 'service', unit: selectedService.unit, action: 'restart' })}
                >
                  {t('actionRestart')}
                </button>
                <button
                  type="button"
                  className="nm-btn nm-btn-sm"
                  disabled={opBusy}
                  onClick={() => void requestOp({ kind: 'service', unit: selectedService.unit, action: 'reload' })}
                >
                  {t('actionReload')}
                </button>
                <button
                  type="button"
                  className="nm-btn nm-btn-sm nm-btn-danger"
                  disabled={opBusy}
                  onClick={() => void requestOp({ kind: 'service', unit: selectedService.unit, action: 'stop' })}
                >
                  {t('actionStop')}
                </button>
                <button
                  type="button"
                  className="nm-btn nm-btn-sm nm-btn-primary"
                  onClick={() => void fetchLogsForTarget({ kind: 'service', unit: selectedService.unit }, logLines, 'all')}
                >
                  {t('viewLogs')} (journalctl)
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {selectedContainer && (
        <div className="nm-action-bar">
          <span className="nm-mono">
            <strong>{selectedContainer.name}</strong> ({selectedContainer.id}) · {selectedContainer.state}
            {selectedContainer.cpuPercent ? ` · CPU ${selectedContainer.cpuPercent}` : ''}
            {selectedContainer.memUsage ? ` · MEM ${selectedContainer.memUsage}` : ''}
          </span>
          <div className="nm-toolbar-group">
            <button
              type="button"
              className="nm-btn nm-btn-sm"
              disabled={opBusy}
              onClick={() =>
                void requestOp({
                  kind: 'container',
                  runtime: selectedContainer.runtime,
                  id: selectedContainer.id,
                  name: selectedContainer.name,
                  action: 'start',
                })
              }
            >
              {t('actionStart')}
            </button>
            <button
              type="button"
              className="nm-btn nm-btn-sm"
              disabled={opBusy}
              onClick={() =>
                void requestOp({
                  kind: 'container',
                  runtime: selectedContainer.runtime,
                  id: selectedContainer.id,
                  name: selectedContainer.name,
                  action: 'restart',
                })
              }
            >
              {t('actionRestart')}
            </button>
            <button
              type="button"
              className="nm-btn nm-btn-sm nm-btn-danger"
              disabled={opBusy}
              onClick={() =>
                void requestOp({
                  kind: 'container',
                  runtime: selectedContainer.runtime,
                  id: selectedContainer.id,
                  name: selectedContainer.name,
                  action: 'stop',
                })
              }
            >
              {t('actionStop')}
            </button>
            <button
              type="button"
              className="nm-btn nm-btn-sm nm-btn-primary"
              onClick={() =>
                void fetchLogsForTarget(
                  {
                    kind: 'container',
                    runtime: selectedContainer.runtime,
                    id: selectedContainer.id,
                    name: selectedContainer.name,
                  },
                  logLines,
                  logPriority,
                )
              }
            >
              {t('viewLogs')} ({selectedContainer.runtime} logs)
            </button>
          </div>
        </div>
      )}

      <div className="nm-grid-wrap">
        {subMode === 'services' ? (
          <PluginDataGrid
            columns={serviceColumns}
            rows={filteredServices.map((s) => ({
              unit: s.unit,
              manager: s.manager ?? 'systemd',
              active: s.activeState,
              sub: s.subState,
              load: s.loadState,
              description: s.description,
            }))}
            rowKeyField="unit"
            selectedRowIndices={selectedServiceIndices}
            sort={serviceSort}
            onSortChange={setServiceSort}
            loading={loading && services.length === 0}
            onCellSelect={({ rowIndex }) => {
              const svc = filteredServices[rowIndex];
              setSelectedUnit(svc ? svc.unit : null);
            }}
            onCellDoubleClick={({ rowIndex }) => {
              const svc = filteredServices[rowIndex];
              if (svc && (!svc.manager || svc.manager === 'systemd')) {
                void fetchLogsForTarget({ kind: 'service', unit: svc.unit }, logLines, 'all');
              }
            }}
            emptyMessage={error ? error : t('noServices')}
          />
        ) : (
          <PluginDataGrid
            columns={containerColumns}
            rows={filteredContainers.map((c) => ({
              runtime: c.runtime,
              name: c.name,
              state: c.state,
              cpu: c.cpuPercent || '--',
              mem: c.memUsage ? `${c.memUsage}${c.memPercent ? ` (${c.memPercent})` : ''}` : '--',
              netIo: c.netIo || '--',
              blockIo: c.blockIo || '--',
              status: c.status,
              image: c.image,
              ports: c.ports || '--',
            }))}
            selectedRowIndices={selectedContainerIndices}
            sort={containerSort}
            onSortChange={setContainerSort}
            loading={loading && containers.length === 0}
            onCellSelect={({ rowIndex }) => {
              const ctr = filteredContainers[rowIndex];
              setSelectedContainerKey(ctr ? `${ctr.runtime}:${ctr.id}` : null);
            }}
            onCellDoubleClick={({ rowIndex }) => {
              const ctr = filteredContainers[rowIndex];
              if (ctr) {
                void fetchLogsForTarget(
                  { kind: 'container', runtime: ctr.runtime, id: ctr.id, name: ctr.name },
                  logLines,
                  logPriority,
                );
              }
            }}
            emptyMessage={error ? error : t('noContainers')}
          />
        )}
      </div>

      {logTarget && logTitle && (
        <div className="nm-log-panel nm-log-panel-editor">
          <div className="nm-log-head">
            <div className="nm-toolbar-group">
              <span className="nm-mono">{logTitle}</span>
              {logTarget.kind === 'system' && (
                <div className="nm-segmented">
                  {(['journald', 'dmesg', 'syslog', 'macos'] as const).map((src) => (
                    <button
                      key={src}
                      type="button"
                      className={`nm-seg-btn ${logTarget.source === src ? 'nm-seg-btn-active' : ''}`}
                      onClick={() => void fetchLogsForTarget({ kind: 'system', source: src }, logLines, logPriority)}
                    >
                      {t(
                        src === 'journald'
                          ? 'logSourceJournald'
                          : src === 'dmesg'
                            ? 'logSourceDmesg'
                            : src === 'syslog'
                              ? 'logSourceSyslog'
                              : 'logSourceMacos',
                      )}
                    </button>
                  ))}
                </div>
              )}
              {(logTarget.kind === 'service' || (logTarget.kind === 'system' && (logTarget.source === 'journald' || logTarget.source === 'macos'))) && (
                <select
                  className="nm-select"
                  value={logPriority}
                  onChange={(e) => {
                    const nextPrio = e.target.value as LogPriorityFilter;
                    setLogPriority(nextPrio);
                    void fetchLogsForTarget(logTarget, logLines, nextPrio);
                  }}
                >
                  <option value="all">{t('logPriorityAll')}</option>
                  <option value="warn">{t('logPriorityWarn')}</option>
                  <option value="err">{t('logPriorityErr')}</option>
                </select>
              )}
              <select
                className="nm-select"
                value={String(logLines)}
                onChange={(e) => {
                  const nextLines = Number(e.target.value) as 50 | 120 | 500;
                  setLogLines(nextLines);
                  void fetchLogsForTarget(logTarget, nextLines, logPriority);
                }}
              >
                <option value="50">50 lines</option>
                <option value="120">120 lines</option>
                <option value="500">500 lines</option>
              </select>
              <input
                type="search"
                className="nm-input"
                style={{ width: 170 }}
                placeholder={t('logFilterPlaceholder')}
                value={logKeyword}
                onChange={(e) => setLogKeyword(e.target.value)}
              />
            </div>
            <div className="nm-toolbar-group">
              <button
                type="button"
                className="nm-btn nm-btn-sm"
                disabled={logLoading}
                onClick={() => void fetchLogsForTarget(logTarget, logLines, logPriority)}
              >
                {t('refreshNow')}
              </button>
              <button
                type="button"
                className="nm-btn nm-btn-sm"
                disabled={logLoading}
                onClick={() => void handleCopyLogs()}
              >
                {t('copyLogs')}
              </button>
              <button type="button" className="nm-btn nm-btn-sm" onClick={() => setLogTarget(null)}>
                {t('closeLogs')}
              </button>
            </div>
          </div>
          <div className="nm-log-editor-wrap">
            <PluginCodeEditor
              value={displayedLogText}
              language="plaintext"
              readOnly
              lineNumbers="on"
              wordWrap="on"
              minimap={false}
              height={220}
            />
          </div>
        </div>
      )}

      {pendingOp && (
        <div className="nm-modal-backdrop">
          <div className="nm-modal-card">
            <h3 className="nm-panel-card-title">{t('confirmOpTitle')}</h3>
            <p className="nm-panel-card-sub">
              <strong className="nm-mono">{pendingOp.action.toUpperCase()}</strong>{' '}
              <span className="nm-mono">
                {pendingOp.kind === 'service' ? pendingOp.unit : `${pendingOp.runtime}:${pendingOp.name}`}
              </span>{' '}
              ({host.label})?
            </p>
            <div className="nm-modal-actions">
              <button type="button" className="nm-btn" onClick={() => setPendingOp(null)} disabled={opBusy}>
                {t('cancel')}
              </button>
              <button
                type="button"
                className={`nm-btn ${pendingOp.action === 'stop' ? 'nm-btn-danger' : 'nm-btn-primary'}`}
                onClick={() => void executeOp(pendingOp)}
                disabled={opBusy}
              >
                {pendingOp.action.toUpperCase()}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
