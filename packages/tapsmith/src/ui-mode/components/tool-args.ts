/**
 * tool-args — the one-line summary the Device Activity feed shows under an
 * in-progress MCP tool call.
 *
 * Plain TS rather than part of DeviceActivityPanel.tsx so it can be unit-tested
 * against the argument names the MCP tools actually advertise (the same reason
 * mirror-coords.ts and selector-pick.ts live outside their components): the
 * argument key is a literal duplicated between the tool's zod schema and this
 * reader, and a rename on one side alone renders a blank row silently.
 */

export function formatToolArgs(tool: string, args: Record<string, unknown>): string {
  if (tool === 'tapsmith_run_tests') {
    // No files (omitted or empty) runs every test, or every file of `project`.
    const files = Array.isArray(args.files) ? args.files as string[] : [];
    if (files.length === 0) {
      const of = typeof args.project === 'string' && args.project ? ` of ${args.project}` : '';
      return typeof args.test === 'string' && args.test ? `Running tests matching "${args.test}"${of}` : `Running every test${of}`;
    }
    const names = files.map(f => {
      const parts = String(f).split('/');
      return parts[parts.length - 1];
    });
    return `Running ${names.join(', ')}`;
  }
  if (tool === 'tapsmith_tap' || tool === 'tapsmith_type') {
    // `selector` is the pre-rename argument name. Events reach this panel over
    // HTTP from a separately installed `tapsmith mcp-server` (ui-server.ts's
    // /mcp-events ingest), which can be an older build than the UI server, so
    // the older key stays readable rather than rendering a blank row.
    return String(args.locator ?? args.selector ?? '');
  }
  if (tool === 'tapsmith_run_code' && typeof args.code === 'string') {
    // The first statement; the feed row is one line.
    const lines = args.code.split('\n').map((l) => l.trim()).filter(Boolean);
    return lines.length > 1 ? `${lines[0]} (+${lines.length - 1} more lines)` : lines[0] ?? '';
  }
  return '';
}
