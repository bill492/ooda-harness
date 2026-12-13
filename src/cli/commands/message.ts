import { loadCliConfig as loadConfig } from "../authored.ts";
import { parseArgs, printJson, requireDaemon, str, usage, type CommandContext } from "../context.ts";
import { CliError } from "../errors.ts";
import { socketPath } from "../host.ts";

const send = "ooda message send --medium <id> --target <channelId> [--thread <threadId>] [--account <accountId>]"
  + " [--operation-id <id>] [--message <text> | <text>]";

type Delivered = { ok: true; operationId: string; medium: string; target: { channelId: string; threadId?: string | null };
  receipt?: { messageId?: string } | null };

export async function message([sub, ...args]: string[], { configPath, json }: CommandContext): Promise<void> {
  if (sub !== "send") throw usage(`Usage: ${send}`);
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    medium: { type: "string" }, target: { type: "string" }, thread: { type: "string" }, account: { type: "string" },
    "operation-id": { type: "string" }, message: { type: "string" },
  } });
  const inline = positionals.join(" ");
  const text = str(values.message) ?? inline;
  if (!values.medium?.trim() || !values.target?.trim() || !text.trim() || (values.message !== undefined && inline)) {
    throw usage(`Usage: ${send}`);
  }
  // An explicitly given flag must carry a value: a blank one is a mistake, never silently dropped.
  for (const flag of ["thread", "account", "operation-id"] as const) {
    if (values[flag] !== undefined && !values[flag].trim()) throw usage(`--${flag} must not be blank`);
  }
  const { config } = loadConfig(configPath);
  const body = {
    medium: values.medium.trim(), channelId: values.target.trim(), text,
    ...(values.thread !== undefined && { threadId: values.thread.trim() }), ...(values.account !== undefined && { accountId: values.account.trim() }),
    ...(values["operation-id"] !== undefined && { operationId: values["operation-id"].trim() }),
  };
  let result: Delivered;
  try { result = await requireDaemon<Delivered>(socketPath(config), "/v1/deliver", body, "Message send"); }
  catch (err) {
    // Distinct from a draining daemon (also HTTP 409): this operation ID was already used, so nothing was sent.
    const details = err instanceof CliError ? err.details as { code?: string } | undefined : undefined;
    if (err instanceof CliError && details?.code === "DUPLICATE_OPERATION_ID") {
      throw new CliError(details.code, err.message, err.exitCode, details);
    }
    throw err;
  }
  if (json) return printJson(result);
  const { operationId, medium, target, receipt } = result;
  console.log(`Delivered ${operationId} via ${medium} to ${target.channelId}${target.threadId ? `/${target.threadId}` : ""}`
    + (receipt?.messageId ? ` (message ${receipt.messageId})` : ""));
}
