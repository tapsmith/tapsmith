// Types for npm-trust-check.mjs, so the unit tests can import it.

type Env = Record<string, string | undefined>;

export declare function packagesToPublish(repoRoot: string): string[];
export declare function workflowFile(env: Env): string;
export declare function trustCommand(name: string, env: Env): string;
export declare function checkTrustedPublishing(options: {
  packages: string[];
  env: Env;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  registry?: string;
}): Promise<{ passed: string[]; failures: { name: string; reason: string; fix: string }[] }>;
