/**
 * Start failures in words. A device target or worker that could
 * not start used to report the gRPC status the daemon call ended with —
 * `4 DEADLINE_EXCEEDED: Deadline exceeded after 76.213s,metadata filters: …`
 * — which says neither what was slow nor why.
 *
 * Only what is shown changes: the errors themselves keep gRPC's text, which
 * the retry and recovery checks (`RECOVERABLE_INFRASTRUCTURE_PATTERNS`)
 * match on.
 */
import { busyMachine, hostLoad, type HostLoad } from './host-load.js';

/** A gRPC status as `@grpc/grpc-js` words an error: "<code> <NAME>: <details>", to the end of its line. */
const GRPC_STATUS = /\b(4 DEADLINE_EXCEEDED|14 UNAVAILABLE): ?([^\n]*)/g;

function deadlineInWords(details: string, load: HostLoad): string {
  const seconds = /after (\d+(?:\.\d+)?)s/.exec(details)?.[1];
  const headline = `Tapsmith's daemon did not answer ${seconds ? `within ${Math.round(Number(seconds))} s` : 'in time'}.`;
  const busy = busyMachine(load);
  // An idle machine gives no cause to name: say where the daemon's side of it is.
  if (!busy) return `${headline} If it keeps happening, run with TAPSMITH_DAEMON_LOG=daemon.log to see what it was doing.`;
  return `${headline} ${busy[0].toUpperCase()}${busy.slice(1)}, which slows down the daemon, the device and the app alike: `
    + 'run fewer workers or close other heavy work, then try again.';
}

/** `message` with each gRPC status it carries said in words. */
export function describeGrpcStatus(message: string, load: () => HostLoad = hostLoad): string {
  let loadNow: HostLoad | undefined;
  return message.replace(GRPC_STATUS, (_match, status: string, details: string) => {
    if (status.startsWith('4 ')) return deadlineInWords(details, (loadNow ??= load()));
    const reason = details.trim().replace(/\.$/, '');
    return `Tapsmith's daemon could not be reached${reason ? ` (${reason})` : ''}.`;
  });
}

/** What a start failure says: its message, with any gRPC status in words. */
export function startFailureMessage(err: unknown, load: () => HostLoad = hostLoad): string {
  return describeGrpcStatus(err instanceof Error ? err.message : String(err), load);
}
