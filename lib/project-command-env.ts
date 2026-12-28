import {
  createBashToolDefinition,
  createLocalBashOperations,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  getAgentDir,
  type BashOperations,
  type InlineExtension,
  type LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";

const HOST_EXTENSION_NAME = "pi-web-project-command-environment";
const HOST_EXTENSION_PATH = `<inline:${HOST_EXTENSION_NAME}>`;
const POWERSHELL_HOST_EXTENSION_NAME = "pi-web-project-command-powershell";
const POWERSHELL_HOST_EXTENSION_PATH = `<inline:${POWERSHELL_HOST_EXTENSION_NAME}>`;
const POWERSHELL_UTF8_PREFIX = "try { $utf8NoBom = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = $utf8NoBom; [Console]::OutputEncoding = $utf8NoBom; $OutputEncoding = $utf8NoBom } catch {}\n";
// Pi's own abort path settles well within this once the process tree is gone.
const ABORT_SETTLE_GRACE_MS = 1000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

type ProjectShellSettings = {
  getShellCommandPrefix(): string | undefined;
  getShellPath(): string | undefined;
};

type ProjectCommandBashOperationsOptions = {
  abortSettleGraceMs?: number;
  agentBinDir?: string;
  baseEnvironment?: NodeJS.ProcessEnv;
  localOperations?: BashOperations;
  platform?: NodeJS.Platform;
  shellPath?: string;
};

type BashExecResult = Awaited<ReturnType<BashOperations["exec"]>>;

function isHostRuntimeVariable(name: string, platform: NodeJS.Platform): boolean {
  const comparableName = platform === "win32" ? name.toUpperCase() : name;
  return comparableName === "PORT"
    || comparableName === "NODE_ENV"
    || comparableName.startsWith("NEXT_")
    // Never leak the server login password or hydrated relay image API keys into
    // project shells, subagents, terminals, git hooks, or npx subprocesses.
    || comparableName === "PI_WEB_PASSWORD"
    || comparableName.startsWith("MAGENT_RELAY_IMAGE_KEY_");
}

export function sanitizeProjectCommandEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const environment = { ...baseEnvironment };
  for (const name of Object.keys(environment)) {
    if (isHostRuntimeVariable(name, platform)) delete environment[name];
  }
  return environment;
}

function withAgentBinDirectory(
  environment: NodeJS.ProcessEnv,
  agentBinDir: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const pathKey = platform === "win32"
    ? Object.keys(environment).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
    : "PATH";
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const currentPath = environment[pathKey] ?? "";
  const pathEntries = currentPath.split(pathDelimiter).filter(Boolean);
  if (!pathEntries.includes(agentBinDir)) {
    environment[pathKey] = [agentBinDir, currentPath].filter(Boolean).join(pathDelimiter);
  }
  return environment;
}

function hasEnvVarCaseInsensitive(environment: NodeJS.ProcessEnv, targetUpper: string): boolean {
  return Object.keys(environment).some((name) => name.toUpperCase() === targetUpper);
}

function withWindowsUtf8Environment(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return environment;
  if (!hasEnvVarCaseInsensitive(environment, "PYTHONUTF8")) {
    environment.PYTHONUTF8 = "1";
  }
  if (!hasEnvVarCaseInsensitive(environment, "PYTHONIOENCODING")) {
    environment.PYTHONIOENCODING = "utf-8";
  }
  return environment;
}

export function createProjectCommandBashOperations(
  options: ProjectCommandBashOperationsOptions = {},
): BashOperations {
  const {
    abortSettleGraceMs = ABORT_SETTLE_GRACE_MS,
    agentBinDir = join(getAgentDir(), "bin"),
    baseEnvironment = process.env,
    localOperations = createLocalBashOperations({ shellPath: options.shellPath }),
    platform = process.platform,
  } = options;

  return {
    exec(command, cwd, executionOptions) {
      const environment = withWindowsUtf8Environment(
        withAgentBinDirectory(
          sanitizeProjectCommandEnvironment(executionOptions.env ?? baseEnvironment, platform),
          agentBinDir,
          platform,
        ),
        platform,
      );
      const { onData, signal, timeout } = executionOptions;
      let released = false;
      const execution = localOperations.exec(command, cwd, {
        ...executionOptions,
        env: environment,
        onData: (data) => {
          if (!released) onData(data);
        },
      });
      const timeoutMs = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
        ? timeout * 1000
        : undefined;
      if (!signal && timeoutMs === undefined) return execution;

      // Release if an orphan descendant keeps stdout/stderr open after Stop or timeout.
      return new Promise<BashExecResult>((resolve, reject) => {
        const timers: ReturnType<typeof setTimeout>[] = [];
        const release = () => {
          released = true;
          for (const timer of timers) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const releaseAfter = (delayMs: number, error: Error) => {
          timers.push(setTimeout(() => {
            release();
            reject(error);
          }, Math.min(delayMs, MAX_TIMER_DELAY_MS)));
        };
        const onAbort = () => releaseAfter(abortSettleGraceMs, new Error("aborted"));
        if (timeoutMs !== undefined) {
          releaseAfter(timeoutMs + abortSettleGraceMs, new Error(`timeout:${timeout}`));
        }
        execution.then((result) => {
          release();
          resolve(result);
        }, (error: unknown) => {
          release();
          reject(error);
        });
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

export function createProjectCommandBashExtension(options: {
  cwd: string;
  settings: ProjectShellSettings;
}): InlineExtension {
  return {
    name: HOST_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      const displayDefinition = createBashToolDefinition(options.cwd);
      // Kept across commands so pi 1.11's Windows shell cache stays effective.
      let shell: { path: string | undefined; operations: BashOperations } | undefined;
      pi.registerTool({
        ...displayDefinition,
        description: displayDefinition.description
          + " Stream stdout and stderr for long downloads, installs, and builds. Use tail only after the command exits."
          + " Set a suitable explicit timeout for network-dependent commands, preserve the command's exit status, and verify what completed before retrying.",
        defaultActive: false,
        execute(toolCallId, params, signal, onUpdate, context) {
          const path = options.settings.getShellPath();
          if (!shell || shell.path !== path) {
            shell = { path, operations: createProjectCommandBashOperations({ shellPath: path }) };
          }
          const executionDefinition = createBashToolDefinition(options.cwd, {
            commandPrefix: options.settings.getShellCommandPrefix(),
            operations: shell.operations,
          });
          return executionDefinition.execute(toolCallId, params, signal, onUpdate, context);
        },
      });
    },
  };
}

export function createProjectCommandPowerShellOperations(
  options: ProjectCommandBashOperationsOptions = {},
): BashOperations {
  const baseOperations = createProjectCommandBashOperations({
    ...options,
    localOperations: options.localOperations ?? createLocalPowerShellOperations(),
  });
  return {
    exec(command, cwd, executionOptions) {
      return baseOperations.exec(`${POWERSHELL_UTF8_PREFIX}${command}`, cwd, executionOptions);
    },
  };
}

/** Sanitized replacement for pi's built-in `powershell` tool across all sessions and subagents. */
export function createProjectCommandPowerShellExtension(options: { cwd: string }): InlineExtension {
  return {
    name: POWERSHELL_HOST_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      const operations = createProjectCommandPowerShellOperations();
      pi.registerTool({
        ...createPowerShellToolDefinition(options.cwd),
        defaultActive: false,
        execute(toolCallId, params, signal, onUpdate, context) {
          const executionDefinition = createPowerShellToolDefinition(options.cwd, { operations });
          return executionDefinition.execute(toolCallId, params, signal, onUpdate, context);
        },
      });
    },
  };
}

function preferUserToolExtension(base: LoadExtensionsResult, hostPath: string, toolName: string): LoadExtensionsResult {
  const hostExtensionIndex = base.extensions.findIndex((extension) => extension.path === hostPath);
  if (hostExtensionIndex < 0) return base;

  const userToolOwner = base.extensions
    .slice(0, hostExtensionIndex)
    .find((extension) => extension.tools.has(toolName));
  if (!userToolOwner) return base;

  return {
    ...base,
    extensions: base.extensions.filter((_, index) => index !== hostExtensionIndex),
    errors: base.errors.filter((error) => !(
      error.path === hostPath
      && error.error === `Tool "${toolName}" conflicts with ${userToolOwner.path}`
    )),
  };
}

export function isProjectCommandExtensionPath(path: string): boolean {
  return path === HOST_EXTENSION_PATH || path === POWERSHELL_HOST_EXTENSION_PATH;
}

export function createProjectCommandShellExtensions(options: {
  cwd: string;
  settings: ProjectShellSettings;
  tools: readonly string[];
}): InlineExtension[] {
  return [
    ...(options.tools.includes("bash")
      ? [createProjectCommandBashExtension({ cwd: options.cwd, settings: options.settings })]
      : []),
    ...(options.tools.includes("powershell")
      ? [createProjectCommandPowerShellExtension({ cwd: options.cwd })]
      : []),
  ];
}

export function preferUserBashExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  return preferUserToolExtension(base, HOST_EXTENSION_PATH, "bash");
}

export function preferUserPowerShellExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  return preferUserToolExtension(base, POWERSHELL_HOST_EXTENSION_PATH, "powershell");
}

export function preferUserProjectCommandExtensions(base: LoadExtensionsResult): LoadExtensionsResult {
  return preferUserPowerShellExtension(preferUserBashExtension(base));
}
