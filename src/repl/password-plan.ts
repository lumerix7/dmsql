import type { ConnectionParams } from '../core/types';

export function shouldReusePassword(current: ConnectionParams, next: ConnectionParams): boolean {
  return (
    next.password === undefined &&
    current.password !== undefined &&
    next.user === current.user &&
    next.host === current.host &&
    next.port === current.port
  );
}
