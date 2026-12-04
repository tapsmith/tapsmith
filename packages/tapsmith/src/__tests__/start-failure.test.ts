import { describe, it, expect } from 'vitest';
import { describeGrpcStatus, startFailureMessage } from '../start-failure.js';

// PILOT-1591: under heavy load a device target's start failed with the raw
// gRPC status text, and the cause (a busy machine) was never named.

const DEADLINE = '4 DEADLINE_EXCEEDED: Deadline exceeded after 76.213s,metadata filters: 0.001s,LB pick: 0.001s,remote_addr=127.0.0.1:50052';
const busy = () => ({ load: 612.7, cpus: 10 });
const idle = () => ({ load: 1.2, cpus: 10 });
const NEXT_STEP = 'If it keeps happening, run with TAPSMITH_DAEMON_LOG=daemon.log to see what it was doing.';
const IDLE_76 = `Tapsmith's daemon did not answer within 76 s. ${NEXT_STEP}`;

describe('describeGrpcStatus', () => {
  it('says a deadline in words, with the busy machine leading the advice', () => {
    const text = describeGrpcStatus(DEADLINE, busy);
    expect(text).toBe(
      "Tapsmith's daemon did not answer within 76 s. The machine is busy (load average 612.7 on 10 CPUs), "
      + 'which slows down the daemon, the device and the app alike: run fewer workers or close other heavy work, then try again.',
    );
    expect(text).not.toMatch(/DEADLINE_EXCEEDED|remote_addr|LB pick/);
  });

  it('names no load on a machine that is not short of CPU', () => {
    expect(describeGrpcStatus(DEADLINE, idle)).toBe(`${IDLE_76}`);
  });

  it('says "in time" when the deadline text carries no duration', () => {
    expect(describeGrpcStatus('4 DEADLINE_EXCEEDED: Deadline exceeded', idle)).toBe(`Tapsmith's daemon did not answer in time. ${NEXT_STEP}`);
  });

  it('keeps the label in front of a status inside a labelled line, and the later lines', () => {
    expect(describeGrpcStatus(`Worker 1 (SIM-1): ${DEADLINE}\n  Log: /tmp/x.log`, idle))
      .toBe(`Worker 1 (SIM-1): ${IDLE_76}\n  Log: /tmp/x.log`);
  });

  it('says an unreachable daemon in words and keeps what gRPC said about the connection', () => {
    expect(describeGrpcStatus('14 UNAVAILABLE: No connection established. Last error: connect ECONNREFUSED 127.0.0.1:50052', idle))
      .toBe("Tapsmith's daemon could not be reached (No connection established. Last error: connect ECONNREFUSED 127.0.0.1:50052).");
  });

  it('leaves other messages alone', () => {
    const message = 'No online devices found.\n  Connect a device';
    expect(describeGrpcStatus(message, busy)).toBe(message);
  });
});

describe('startFailureMessage', () => {
  it('reads the message of an Error and of anything else', () => {
    expect(startFailureMessage(Object.assign(new Error(DEADLINE), { code: 4 }), idle))
      .toBe(IDLE_76);
    expect(startFailureMessage('boom', idle)).toBe('boom');
  });
});
