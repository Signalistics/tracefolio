// folio-admin: run on the machine that holds the data, opens the database directly (no HTTP, no gateway).
// Exit codes: 0 ok, 2 usage error, 1 failure.
import type { Database } from "bun:sqlite";
import { SettingError, loadConfig, type Config } from "./config";
import { invite, issueLink, listAccounts, personExists, updateAccount, welcomeLink, type Account, type Role } from "./domain/accounts";
import { transferArtifacts } from "./domain/access";
import { saveThenDiscover } from "./domain/models/ask";
import { API_STYLES, type ApiStyle } from "./domain/models/catalog";
import { addInstanceProvider, instanceProviderByName, instanceProviders, removeProvider, type Provider } from "./domain/models/providers";
import { choiceFromText, defaultsView, formatChoice, setDefaultChoice, type RoleName } from "./domain/models/roles";
import { purgeTrash } from "./domain/artifacts";
import { createAgentToken, listAgentTokens, revokeAgentToken } from "./domain/tokens";
import { applyUpdate } from "./domain/selfupdate";
import { checkNow, installDir, setChecksEnabled, updateStatus, type UpdateStatus } from "./domain/updates";
import { openDb } from "./store/db";

const USAGE = `usage:
  folio-admin token create <name> --for <user>
  folio-admin token list
  folio-admin token revoke <name>
  folio-admin user add <name> [--admin] [--adopt]
  folio-admin user reset <name>
  folio-admin user list
  folio-admin user disable <name>
  folio-admin user enable <name>
  folio-admin user role <name> admin|member
  folio-admin artifacts transfer <from> <to>
  folio-admin purge
  folio-admin update status
  folio-admin update check
  folio-admin update apply <version>
  folio-admin update checks on|off
  folio-admin models list
  folio-admin models add-provider <name> <base-url> <api> [--key-file <path>|-] [--model <id>]...
  folio-admin models remove-provider <name>
  folio-admin models default-role <role> <provider/model[:level]>
  folio-admin models default-role <role> --clear
models: <api> is one of ${API_STYLES.join(", ")}; a provider's key is read from the file named by --key-file, or from stdin
  with "--key-file -", never from the command line
settings: the same FOLIO_* environment as the server (FOLIO_DATA, by default ~/.local/share/folio)`;

class UsageError extends Error {}

type Io = { out: (line: string) => void; err: (line: string) => void };

function parseCreate(args: string[]): { name: string; actsFor: string } {
  let actsFor: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--for") {
      const value = args[++i];
      if (value === undefined) throw new UsageError("--for needs a user name");
      actsFor = value;
    } else if (args[i]!.startsWith("--")) {
      throw new UsageError(`unknown option ${args[i]}`);
    } else {
      positional.push(args[i]!);
    }
  }
  if (positional.length !== 1) throw new UsageError("token create takes exactly one <name>");
  if (actsFor === undefined) throw new UsageError("token create needs --for <user>");
  return { name: positional[0]!, actsFor };
}

type UserCommand =
  | { action: "add"; name: string; role: Role; adopt: boolean }
  | { action: "reset" | "disable" | "enable"; name: string }
  | { action: "role"; name: string; role: Role }
  | { action: "list" };

const USER_ACTIONS = ["add", "reset", "list", "disable", "enable", "role"];

function parseUser(action: string | undefined, args: string[]): UserCommand {
  if (action === undefined || !USER_ACTIONS.includes(action)) throw new UsageError(`unknown user command: ${action ?? ""}`);
  const flags = args.filter((a) => a.startsWith("--"));
  const positional = args.filter((a) => !a.startsWith("--"));
  const allowed = action === "add" ? ["--admin", "--adopt"] : [];
  const unknown = flags.find((f) => !allowed.includes(f));
  if (unknown !== undefined) throw new UsageError(`unknown option ${unknown}`);
  if (action === "list") {
    if (positional.length !== 0) throw new UsageError("user list takes no arguments");
    return { action };
  }
  if (action === "role") {
    const [name, role, ...extra] = positional;
    if (name === undefined || (role !== "admin" && role !== "member") || extra.length !== 0) {
      throw new UsageError("user role takes <name> and admin or member");
    }
    return { action, name, role };
  }
  if (positional.length !== 1) throw new UsageError(`user ${action} takes exactly one <name>`);
  const name = positional[0]!;
  if (action === "add") return { action, name, role: flags.includes("--admin") ? "admin" : "member", adopt: flags.includes("--adopt") };
  return { action: action as "reset" | "disable" | "enable", name };
}

type UpdateCommand = { action: "status" | "check" } | { action: "checks"; on: boolean } | { action: "apply"; version: string };

function parseUpdate(action: string | undefined, args: string[]): UpdateCommand {
  if (action === "status" || action === "check") {
    if (args.length !== 0) throw new UsageError(`update ${action} takes no arguments`);
    return { action };
  }
  if (action === "apply") {
    if (args.length !== 1 || args[0]!.startsWith("--")) throw new UsageError("update apply takes exactly one <version>");
    return { action, version: args[0]! };
  }
  if (action === "checks") {
    if (args.length !== 1 || (args[0] !== "on" && args[0] !== "off")) throw new UsageError("update checks takes on or off");
    return { action, on: args[0] === "on" };
  }
  throw new UsageError(`unknown update command: ${action ?? ""}`);
}

// The state updates.ts decided, in words; the raw name first, for scripts.
function describeState(s: UpdateStatus): string {
  const words: Record<UpdateStatus["state"], string> = {
    restart_needed: `${s.installedVersion} is installed; restart TraceFolio to finish`,
    install_failed: `the update to ${s.failure?.to} failed`,
    available: `${s.latest?.version} is available`,
    up_to_date: "up to date",
    no_releases: "no releases yet",
    not_checked: "not checked yet",
  };
  return `state: ${s.state} (${words[s.state]})`;
}

function describeLatest(s: UpdateStatus): string {
  return s.latest === null ? "latest: none" : `latest: ${s.latest.version} (${s.available ? "offered" : "not offered"}: ${s.latest.url})`;
}

function describeLastUpdate(s: UpdateStatus): string {
  const u = s.lastUpdate;
  if (u === null) return "last update: none";
  return `last update: ${u.from} to ${u.to} at ${u.at}${u.error === null ? "" : `, failed: ${u.error}`}`;
}

function printUpdateStatus(s: UpdateStatus, io: Io): void {
  io.out(`current: ${s.current}`);
  io.out(describeState(s));
  io.out(describeLatest(s));
  io.out(`last check: ${s.lastCheckedAt ?? "never"}`);
  io.out(`checks: ${s.checksEnabled ? "on" : "off"}`);
  io.out(describeLastUpdate(s));
  if (s.lastError !== null) io.out(`last error: ${s.lastError}`);
}

// A failed check exits 1, after printing why; a refused or failed install throws (exit 1 with the reason).
async function runUpdate(db: Database, cfg: Config, cmd: UpdateCommand, io: Io): Promise<number> {
  if (cmd.action === "apply") {
    // This is not the server, so it cannot restart it.
    const done = await applyUpdate(db, cfg, { dir: installDir(), version: cmd.version, bun: process.execPath, restart: () => false });
    io.out(`Updated from ${done.from} to ${done.to}.`);
    io.out(`Database copy: ${done.backup}`);
    io.out("restart TraceFolio soon to finish: until then its pages mix the old version with the new one");
    return 0;
  }
  if (cmd.action === "checks") {
    setChecksEnabled(db, cmd.on);
    io.out(`Weekly update checks are ${cmd.on ? "on" : "off"}.`);
    return 0;
  }
  const status = cmd.action === "check" ? await checkNow(db, cfg) : updateStatus(db, null);
  printUpdateStatus(status, io);
  return cmd.action === "check" && status.lastError !== null ? 1 : 0;
}

type ModelsCommand =
  | { action: "list" }
  | { action: "add-provider"; name: string; baseUrl: string; api: string; keyFile?: string; models: string[] }
  | { action: "remove-provider"; name: string }
  | { action: "default-role"; role: string; choice: string | null };

// Options may come anywhere among the arguments; --key-file and --model take the next argument as their value.
function parseModels(action: string | undefined, args: string[]): ModelsCommand {
  const positional: string[] = [];
  const models: string[] = [];
  let keyFile: string | undefined;
  let clear = false;
  const takes = (flag: string, i: number): string => {
    const value = args[i + 1];
    if (value === undefined) throw new UsageError(`${flag} needs a value`);
    return value;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--key-file" && action === "add-provider") keyFile = takes(arg, i++);
    else if (arg === "--model" && action === "add-provider") models.push(takes(arg, i++));
    else if (arg === "--clear" && action === "default-role") clear = true;
    else if (arg.startsWith("--") && arg.length > 2) throw new UsageError(`unknown option ${arg}`);
    else positional.push(arg);
  }
  const takesOnly = (what: string, n: number) => {
    if (positional.length !== n) throw new UsageError(`models ${action} takes ${what}`);
  };
  if (action === "list") {
    takesOnly("no arguments", 0);
    return { action };
  }
  if (action === "add-provider") {
    takesOnly("<name> <base-url> <api>", 3);
    return { action, name: positional[0]!, baseUrl: positional[1]!, api: positional[2]!, keyFile, models };
  }
  if (action === "remove-provider") {
    takesOnly("exactly one <name>", 1);
    return { action, name: positional[0]! };
  }
  if (action === "default-role") {
    takesOnly(clear ? "<role> and --clear" : "<role> and <provider/model[:level]>, or --clear", clear ? 1 : 2);
    return { action, role: positional[0]!, choice: clear ? null : positional[1]! };
  }
  throw new UsageError(`unknown models command: ${action ?? ""}`);
}

// The key from the file named, or from stdin for "-": never from an argument, which every process on the machine can read.
async function readKey(path: string): Promise<string> {
  return (await (path === "-" ? Bun.stdin.text() : Bun.file(path).text())).trim();
}

const describeProvider = (p: Provider): string =>
  [p.name, p.api, p.baseUrl, `remote: ${p.remote ? "yes" : "no"}`, `key: ${!p.hasKey ? "none" : p.keyLast4 === null ? "set" : `ending ${p.keyLast4}`}`,
    `models: ${p.models.length} found, ${p.manualModels.length} typed`].join("\t");

async function runModels(db: Database, cfg: Config, cmd: ModelsCommand, key: string | undefined, io: Io): Promise<void> {
  if (cmd.action === "list") {
    for (const p of instanceProviders(db)) io.out(describeProvider(p));
    for (const d of defaultsView(db)) {
      io.out(`default ${d.role}\t${d.choice === null ? "none" : formatChoice({ providerName: d.provider!.name, model: d.choice.model, level: d.choice.level })}`);
    }
  } else if (cmd.action === "add-provider") {
    const input = { name: cmd.name, baseUrl: cmd.baseUrl, api: cmd.api as ApiStyle, key, manualModels: cmd.models.length === 0 ? undefined : cmd.models };
    const { provider, discoveryError } = await saveThenDiscover(db, cfg, () => addInstanceProvider(db, cfg, input));
    io.out(describeProvider(provider));
    if (discoveryError !== undefined) io.err(`Saved, but its models could not be listed: ${discoveryError}`);
  } else if (cmd.action === "remove-provider") {
    removeProvider(db, instanceProviderByName(db, cmd.name).id);
    io.out(`Removed provider ${cmd.name}.`);
  } else {
    setDefaultChoice(db, cmd.role as RoleName, cmd.choice === null ? null : choiceFromText(db, cmd.choice));
    io.out(cmd.choice === null ? `Cleared the default for ${cmd.role}.` : `The default for ${cmd.role} is ${cmd.choice}.`);
  }
}

const describeAccount = (a: Account): string =>
  `${a.name}\t${a.role}\t${a.disabled ? "disabled" : "enabled"}\t${a.hasPassword ? "password set" : "no password yet"}`;

function runUser(db: Database, origin: string, cmd: UserCommand, io: Io): void {
  if (cmd.action === "list") {
    for (const a of listAccounts(db)) io.out(describeAccount(a));
  } else if (cmd.action === "add") {
    const { account, link } = invite(db, { name: cmd.name, role: cmd.role, adopt: cmd.adopt }, origin, new Date());
    io.out(link);
    io.err(`Account "${account.name}" created. Give them the link: it sets their password, works once and expires in 7 days.`);
  } else if (cmd.action === "reset") {
    io.out(welcomeLink(origin, issueLink(db, "reset", cmd.name, new Date())));
    io.err("Give them the link: it sets a new password, works once and expires in 7 days. Older invite and reset links no longer work.");
  } else if (cmd.action === "role") {
    io.out(describeAccount(updateAccount(db, cmd.name, { role: cmd.role })));
  } else {
    io.out(describeAccount(updateAccount(db, cmd.name, { disabled: cmd.action === "disable" })));
  }
}

export async function run(argv: string[], env: Record<string, string | undefined>, io: Io): Promise<number> {
  try {
    const [group, action, ...rest] = argv;
    const isToken = group === "token";
    const isUser = group === "user";
    const isTransfer = group === "artifacts" && action === "transfer";
    const isUpdate = group === "update";
    const isModels = group === "models";
    if (!isUser && !isTransfer && !isUpdate && !isModels && !(isToken && (action === "create" || action === "list" || action === "revoke")) && !(group === "purge" && action === undefined)) {
      throw new UsageError(argv.length === 0 ? "missing command" : `unknown command: ${argv.join(" ")}`);
    }
    // Parse arguments before opening the database so a usage error touches nothing.
    const create = isToken && action === "create" ? parseCreate(rest) : null;
    const user = isUser ? parseUser(action, rest) : null;
    const update = isUpdate ? parseUpdate(action, rest) : null;
    const models = isModels ? parseModels(action, rest) : null;
    const key = models?.action === "add-provider" && models.keyFile !== undefined ? await readKey(models.keyFile) : undefined;
    if (isToken && action === "revoke" && rest.length !== 1) throw new UsageError("token revoke takes exactly one <name>");
    if (isToken && action === "list" && rest.length !== 0) throw new UsageError("token list takes no arguments");
    if (isTransfer && (rest.length !== 2 || rest.some((a) => a.startsWith("--")))) throw new UsageError("artifacts transfer takes <from> and <to>");

    // loadConfig is the one home for FOLIO_DATA's default. The real config: the instance's secret files live in its data folder, so admin may be the first to make them.
    const cfg = loadConfig(env);
    // Before acting, so an operator who ran it without the server's settings sees the wrong folder or
    // mode at once, rather than a "success" on a fresh empty instance. On stderr: stdout is for scripts.
    io.err(`data: ${cfg.dataDir}  auth: ${cfg.auth}`);
    const db = openDb(cfg.dataDir);
    try {
      if (update) {
        return await runUpdate(db, cfg, update, io);
      } else if (models) {
        await runModels(db, cfg, models, key, io);
      } else if (user) {
        runUser(db, cfg.publicAppOrigin, user, io);
      } else if (isTransfer) {
        const [from, to] = rest as [string, string];
        const n = transferArtifacts(db, from, to, personExists(db, cfg.auth));
        io.out(`Moved ${n} artifact${n === 1 ? "" : "s"} from ${from} to ${to}.`);
      } else if (create) {
        const token = createAgentToken(db, create.name, create.actsFor);
        io.out(token);
        // Only the token goes to stdout, so a script can capture it; the notice is for the person.
        io.err(`Token "${create.name}" acts for ${create.actsFor}. This is the only time it will be shown; it will not be shown again.`);
      } else if (action === "list") {
        for (const t of listAgentTokens(db)) io.out(`${t.name}\tacts for ${t.actsFor}\tcreated ${t.createdAt}\tlast used ${t.lastUsedAt ?? "never"}`);
      } else if (action === "revoke") {
        if (!revokeAgentToken(db, rest[0]!)) {
          io.err(`no token named "${rest[0]}"`);
          return 1;
        }
        io.out(`Revoked "${rest[0]}".`);
      } else {
        const { artifacts, blobs } = purgeTrash(db, cfg, new Date());
        io.out(`Purged ${artifacts} artifacts and ${blobs} blobs.`);
      }
    } finally {
      db.close();
    }
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`${err.message}\n${USAGE}`);
      return 2;
    }
    if (err instanceof SettingError) {
      io.err(`folio: ${err.message}`); // the same words the server stops with
      return 1;
    }
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await run(process.argv.slice(2), process.env, { out: (l) => console.log(l), err: (l) => console.error(l) }));
}
