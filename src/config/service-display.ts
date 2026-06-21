import type { ConnectionParams } from '../core/types';

export interface ServiceCatalog {
  serviceNames(): string[];
  resolveConnection(flags: { service: string }): ConnectionParams;
}

export function renderServices(config: ServiceCatalog, alias?: string): string {
  const names = alias ? [alias] : config.serviceNames();
  if (names.length === 0) return '(no services configured)';

  const rows = names.map((name) => {
    const p = config.resolveConnection({ service: name });
    return [name, `${p.host}:${p.port}`, p.user, p.schema ?? ''];
  });
  const head = ['Service', 'Host', 'User', 'Schema'];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i])).join('  ');
  return [fmt(head), widths.map((n) => '-'.repeat(n)).join('  '), ...rows.map(fmt)].join('\n');
}
