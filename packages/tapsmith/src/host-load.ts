import * as os from 'node:os';

/** The host's one-minute load average and its CPU count. */
export interface HostLoad {
  load: number
  cpus: number
}

export function hostLoad(): HostLoad {
  return { load: os.loadavg()[0], cpus: os.cpus().length };
}

/**
 * "the machine is busy (load average 612.7 on 10 CPUs)" when more work is
 * runnable than there are CPUs, so every step of a device or agent start
 * slows down together; `undefined` otherwise, where blaming the CPU would
 * point the user the wrong way.
 */
export function busyMachine({ load, cpus }: HostLoad): string | undefined {
  if (!(cpus > 0 && load / cpus >= 1)) return undefined;
  return `the machine is busy (load average ${load.toFixed(1)} on ${cpus} CPUs)`;
}
