import { createHash } from "node:crypto";
import { basename } from "node:path";
import { HarnessError, LocalOpenShell, resolveOpenShellRuntime, type OpenShellProvider } from "@openworkerai/harness-sdk";
import { UsageError } from "./config.js";
import type { SetupOptions } from "./openshell.js";
import { Prompter } from "./prompter.js";
import { parseModel } from "./providers.js";

const DEFAULT_IMAGE = "node:24-bookworm-slim";
const defaults = { anthropic: "claude-haiku-5-5", openai: "gpt-5-mini" } as const;
const keyEnv = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" } as const;
const labels = { anthropic: "Anthropic", openai: "OpenAI" } as const;
type Kind = OpenShellProvider["modelProvider"];

export function projectSandboxName(project: string): string {
  const label = basename(project).toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 9).replace(/-+$/, "") || "project";
  return "ow-" + label + "-" + createHash("sha256").update(project).digest("hex").slice(0, 6);
}

export async function guideOpenShell(gateway: LocalOpenShell, input: {
  name: string; model?: string; image?: string; linuxExecutable?: string; provider?: string; keyless: boolean;
  interactive: boolean; env: NodeJS.ProcessEnv;
}): Promise<{ model: string; setup: SetupOptions }> {
  const { name } = input;
  const terminal = input.interactive && process.stdin.isTTY === true && process.stderr.isTTY === true
    ? new Prompter({ input: process.stdin, output: process.stderr, isTTY: true, color: false }) : undefined;
  const say = (text: string) => process.stderr.write(text + "\n");
  const ask = async (text: string, secret = false) => {
    const response = await terminal?.ask(text, { secret });
    if (typeof response !== "string") throw new UsageError("OpenShell setup cancelled.");
    return response.trim();
  };
  try {
    const architecture = await LocalOpenShell.dockerArchitecture();
    const linuxExecutable = input.linuxExecutable ?? resolveOpenShellRuntime(architecture, import.meta.url);
    if (terminal) {
      say("OpenWorker Rust · OpenShell setup");
      say("  Docker gateway    " + gateway.gateway + " · local");
      say("  Linux runtime     " + architecture);
      say("  Project sandbox   " + name);
    }
    const image = input.image ?? DEFAULT_IMAGE;
    if (input.keyless) {
      if (!input.model) throw new UsageError("Set -m provider/model for a keyless OpenShell session.");
      return { model: input.model, setup: { image, linuxExecutable } };
    }

    const requestedKind = input.model ? parseModel(input.model).provider : undefined;
    let provider = input.provider;
    let model = input.model;
    let providerToCreate: Kind | undefined;
    if (provider) {
      if (!model) {
        const entry = (await gateway.providers()).find((item) => item.name === provider);
        if (!entry) throw new UsageError("Set -m provider/model for that OpenShell provider.");
        model = entry.modelProvider + "/" + defaults[entry.modelProvider];
      }
    } else {
      const existing = (await gateway.providers()).filter((entry) => !requestedKind || entry.modelProvider === requestedKind);
      const kinds = (["anthropic", "openai"] as const).filter((kind) => !requestedKind || requestedKind === kind);
      if (!kinds.length) throw new UsageError("Pass --openshell-provider NAME for a custom model provider.");
      const choices = [
        ...existing.map((entry) => ({ kind: entry.modelProvider, name: entry.name })),
        ...kinds.filter((kind) => !existing.some((entry) => entry.modelProvider === kind)).map((kind) => ({ kind, name: undefined })),
      ];
      if (!terminal && existing.length !== 1)
        throw new UsageError("OpenShell setup needs a model provider. Open an interactive terminal or pass --openshell-provider NAME and -m provider/model.");
      if (terminal) {
        say("\nChoose a model provider");
        choices.forEach((choice, index) => say(`  ${index + 1}. ${labels[choice.kind]} · ${choice.name ?? "set up an API key"}`));
      }
      let selected = terminal ? undefined : choices[0];
      while (!selected) {
        const answer = await ask("Provider [1]: ");
        selected = choices[Number(answer || "1") - 1];
        if (!selected) say("Choose a provider by number.");
      }
      const kind: Kind = selected.kind;
      model ??= kind + "/" + defaults[kind];
      provider = selected.name;
      if (!provider) providerToCreate = kind;
    }
    if (terminal && !/^(?:y|yes)?$/i.test(await ask(`Start ${name} with ${model}? [Y/n] `)))
      throw new UsageError("OpenShell setup cancelled.");
    if (!model) throw new UsageError("Choose a model with -m provider/model.");
    if (providerToCreate) {
      const kind = providerToCreate;
      const saved = input.env[keyEnv[kind]];
      const useSaved = saved && /^(?:y|yes)?$/i.test(await ask(`Use ${keyEnv[kind]} from this environment on the local OpenShell gateway? [Y/n] `));
      const key = useSaved ? saved : await ask(`${labels[kind]} API key (hidden): `, true);
      if (!key) throw new UsageError("A provider key is required to start the sandbox.");
      provider = (await gateway.createProvider(kind, key)).name;
    }
    return { model, setup: { image, linuxExecutable, provider } };
  } catch (error) {
    if (error instanceof HarnessError) throw new UsageError(error.message, { cause: error });
    throw error;
  } finally {
    terminal?.close();
  }
}
