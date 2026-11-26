// The environment a spawned `folio` CLI gets in a test. The CLI lets FOLIO_SERVER and FOLIO_TOKEN
// override its config file, so a developer's own values (exported in a shell, or loaded from a .env
// that bun reads into the test process) must never reach it: the tests would publish to that server.
// Every FOLIO_* name is dropped from the parent's environment; the test then adds what it needs.
export function withoutFolioNames(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !name.startsWith("FOLIO_")) kept[name] = value;
  }
  return kept;
}

export function cliEnv(configDir: string, extra: Record<string, string> = {}): Record<string, string> {
  return { ...withoutFolioNames(), FOLIO_CONFIG: configDir, ...extra };
}
