/// <reference types="node" />
/**
 * The pi harness: what pi does with a tool's return value (`docs/SPEC.md` §14, #33).
 *
 * A unit test proves a function returns the right string. Only this layer proves pi *delivered* it —
 * the session file is what a resumed session replays, so the assertion is made on the session, not on
 * a mock. `test/pi/README.md` records the spike that made this possible (#42), and each flag below is
 * one of its findings rather than a guess:
 *
 * - **a stub provider, not a fixture server.** It answers `streamSimple` itself, so there is no port
 *   to collide with, no API key, and no model to schedule: the scripted turn is a `toolCall`, the
 *   turn after it is text.
 * - **throwaway `--agent-dir` and `--session-dir`**, so nothing touches `~/.pi/agent`.
 * - **`-ne -ns -np -nc -na --no-builtin-tools`**, so the only extension in the run is the one passed
 *   with `-e` and the only tool is the one it registers.
 * - **assert, never read the exit code.** `pi -p` exits 0 when the tool returned `isError: true`.
 *
 * Two things are real and not stubbed: the **built extension** (`dist/extension.js`, the file
 * `pi.extensions` points at) and the **indexer**, which fills a real store through a real embeddings
 * client pointed at a stub HTTP endpoint in this script. That makes the second case a full pass —
 * settings file, manifest, store, query embed, scoped retrieval, formatting — with no GPU and no
 * network beyond localhost.
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { Server } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PI = join(ROOT, "node_modules", ".bin", "pi");
const EXTENSION = join(ROOT, "dist", "extension.js");
const DIMENSION = 4;

type Json = Record<string, unknown>;

/** `JSON.parse` returns `any`; every read of it goes through this instead of an assertion. */
function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ToolResult = Json;

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

let assertions = 0;

function check(condition: boolean, message: string): void {
  assertions += 1;
  if (!condition) throw new Error(message);
}

/** The result's text, or a failure that shows what the result actually was. */
function textOf(result: ToolResult): string {
  const content = result["content"];
  const first: unknown = Array.isArray(content) ? content[0] : undefined;
  const text = isRecord(first) ? first["text"] : undefined;
  if (typeof text !== "string")
    throw new Error(
      `the tool result carries no text: ${JSON.stringify(result)}`,
    );
  return text;
}

/** `details` as an object, or a failure: a result with no details is itself the bug. */
function detailsOf(result: ToolResult): Json {
  const details = result["details"];
  if (!isRecord(details))
    throw new Error(
      `the tool result carries no details: ${JSON.stringify(result)}`,
    );
  return details;
}

// ---------------------------------------------------------------------------
// The stub embeddings endpoint
// ---------------------------------------------------------------------------

/**
 * Every text gets the same vector, so every chunk is equally near the query and the order is a tie.
 * That is deliberate: this layer asserts the **plumbing** — that the store is read, the scope is
 * applied, and file:lines and a score come back through pi — while whether the ranking is good is the
 * retrieval bench's question. A stub with a cleverer vector would make this a test of the stub.
 */
async function startEmbeddingStub(): Promise<{ url: string; server: Server }> {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on("end", () => {
      const parsed: unknown = JSON.parse(body === "" ? "{}" : body);
      const inputs =
        isRecord(parsed) && Array.isArray(parsed["input"])
          ? parsed["input"]
          : [];
      const payload = {
        object: "list",
        model: "stub-embed",
        data: inputs.map((_text: unknown, index: number) => ({
          object: "embedding",
          index,
          embedding: [1, 0, 0, 0],
        })),
      };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((listening) =>
    server.listen(0, "127.0.0.1", listening),
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the embedding stub did not bind a port");
  return { url: `http://127.0.0.1:${String(address.port)}/v1`, server };
}

// ---------------------------------------------------------------------------
// The stub provider
// ---------------------------------------------------------------------------

/**
 * `streamSimple` and the message/event shapes are pi-ai's, and `createAssistantMessageEventStream` is
 * one of the imports pi maps for an extension. The second turn is text, which is what lets a scripted
 * conversation contain exactly one tool call. Generated per case, because the tool's arguments are
 * part of what the case is about (one of them is out of the schema on purpose).
 */
function writeStubProvider(path: string, tool: string, arguments_: Json): void {
  writeFileSync(
    path,
    `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const TOOL = ${JSON.stringify(tool)};
const ARGUMENTS = ${JSON.stringify(arguments_)};

const USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: unknown[], stopReason: string) {
  return {
    role: "assistant",
    content,
    api: "stub-api",
    provider: "stub",
    model: "stub-1",
    usage: USAGE,
    stopReason,
    timestamp: Date.now(),
  };
}

export default function (pi: ExtensionAPI) {
  pi.registerProvider("stub", {
    name: "Stub",
    baseUrl: "http://stub.invalid/v1",
    apiKey: "stub",
    api: "stub-api",
    models: [
      {
        id: "stub-1",
        name: "Stub 1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100000,
        maxTokens: 8192,
      },
    ],
    streamSimple: (_model: unknown, context: { messages: { role: string }[] }) => {
      const stream = createAssistantMessageEventStream();
      // A tool result in the transcript means the call already happened: answer in text, so the run
      // ends instead of asking again.
      const answered = context.messages.some((message) => message.role === "toolResult");
      const message = answered
        ? assistant([{ type: "text", text: "STUB_DONE" }], "stop")
        : assistant(
            [{ type: "toolCall", id: "call_stub_1", name: TOOL, arguments: ARGUMENTS }],
            "toolUse",
          );
      stream.push({ type: "start", partial: message } as never);
      for (const [index, block] of message.content.entries()) {
        if (block.type === "text") {
          stream.push({ type: "text_start", contentIndex: index, partial: message } as never);
          stream.push({
            type: "text_end",
            contentIndex: index,
            content: block.text,
            partial: message,
          } as never);
        } else {
          stream.push({ type: "toolcall_start", contentIndex: index, partial: message } as never);
          stream.push({
            type: "toolcall_end",
            contentIndex: index,
            toolCall: block,
            partial: message,
          } as never);
        }
      }
      stream.push({ type: "done", reason: message.stopReason, message } as never);
      return stream;
    },
  } as never);
}
`,
  );
}

// ---------------------------------------------------------------------------
// Running one case
// ---------------------------------------------------------------------------

function withoutRagEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PI_OFFLINE: "1" };
  for (const [name, value] of Object.entries(process.env))
    if (!name.startsWith("PI_RAG_")) env[name] = value;
  return env;
}

/** The tool results in the session the run wrote. The session is what a resumed run replays. */
function sessionResults(sessionDir: string): ToolResult[] {
  const files = readdirSync(sessionDir).filter((name) =>
    name.endsWith(".jsonl"),
  );
  if (files.length !== 1)
    throw new Error(
      `expected one session file in ${sessionDir}, found ${files.length}`,
    );
  const path = join(sessionDir, files[0] ?? "");
  const results: ToolResult[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    const entry: unknown = JSON.parse(line);
    if (!isRecord(entry) || entry["type"] !== "message") continue;
    const message = entry["message"];
    if (isRecord(message) && message["role"] === "toolResult")
      results.push(message);
  }
  return results;
}

interface Case {
  readonly name: string;
  /** The tool the scripted turn calls. Defaults to `search_semantic`. */
  readonly tool?: string;
  /** Files written into a fresh workspace, relative to its root. */
  readonly files?: Record<string, string>;
  /** `.pi/pi-rag.json`, when the case is about settings; `url` is the stub endpoint. */
  readonly config?: (url: string) => Json;
  /** Index the workspace through the real indexer before the run. */
  readonly index?: boolean;
  readonly call: Json;
  readonly assert: (result: ToolResult) => void;
}

async function runCase(testCase: Case, embeddingsUrl: string): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), "pi-rag-test-pi-"));
  try {
    const workspace = join(base, "workspace");
    const agentDir = join(base, "agent");
    const sessionDir = join(base, "sessions");
    for (const directory of [workspace, agentDir, sessionDir])
      mkdirSync(directory, { recursive: true });

    for (const [path, content] of Object.entries(testCase.files ?? {})) {
      mkdirSync(dirname(join(workspace, path)), { recursive: true });
      writeFileSync(join(workspace, path), content);
    }
    if (testCase.config !== undefined) {
      const path = join(workspace, ".pi", "pi-rag.json");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        JSON.stringify(testCase.config(embeddingsUrl), null, 2),
      );
    }

    const stub = join(base, "stub-provider.ts");
    const tool = testCase.tool ?? "search_semantic";
    writeStubProvider(stub, tool, testCase.call);

    if (testCase.index === true) {
      // The real indexer and the real store, through the built library, so this is the artefact a
      // user installs rather than a second implementation of indexing. It runs before pi starts and
      // its only dependency is the stub endpoint.
      gitInit(workspace);
      await indexApi.indexWorkspace({
        root: workspace,
        client: indexApi.createEmbeddingsClient({
          baseUrl: embeddingsUrl,
          model: "stub-embed",
          dimension: DIMENSION,
          maxTextsPerRequest: 32,
          maxTokensPerRequest: 4096,
          timeoutMs: 5000,
        }),
        chunking: { maxChars: 2000, overlapChars: 200 },
        corpus: { scope: "text", includeTests: true },
      });
    }

    // `spawn`, not `spawnSync`: the stub endpoint lives in this process, and a synchronous spawn
    // blocks the event loop that has to answer the tool's embed request. The first version of this
    // harness timed out at 30 s with a perfectly healthy endpoint for exactly that reason.
    await runPi(
      [
        "--agent-dir",
        agentDir,
        "--session-dir",
        sessionDir,
        "-ne",
        "-ns",
        "-np",
        "-nc",
        "-na",
        "--no-builtin-tools",
        "--no-mcp",
        "-e",
        stub,
        "-e",
        EXTENSION,
        "--provider",
        "stub",
        "--model",
        "stub-1",
        "--mode",
        "json",
        "-p",
        `call ${tool} once`,
      ],
      workspace,
    );

    const results = sessionResults(sessionDir);
    check(
      results.length === 1,
      `expected one tool result in the session, found ${results.length}`,
    );
    const result = results[0];
    if (result === undefined) throw new Error("no tool result to assert on");
    check(
      result.toolName === tool,
      `the result names ${String(result.toolName)}, not ${tool}`,
    );
    try {
      testCase.assert(result);
    } catch (error) {
      // A failing case has to show what the tool actually said, or the next reader debugs the harness
      // instead of the tool.
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n    tool said: ${textOf(result)}\n    details: ${JSON.stringify(detailsOf(result))}`,
        { cause: error },
      );
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

/** Run pi and resolve with its exit code, keeping this process's event loop free. */
function runPi(args: readonly string[], cwd: string): Promise<number> {
  return new Promise((settle, fail) => {
    const child = spawn(PI, [...args], {
      cwd,
      env: withoutRagEnv(),
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      // A harness assertion must not hang on a chatty child.
      if (stderr.length > 100_000) stderr = stderr.slice(-50_000);
    });
    child.on("error", fail);
    child.on("close", (code) => {
      if (code === 0) settle(0);
      else
        fail(
          new Error(
            `pi exited ${String(code)}\nstderr: ${stderr.slice(-2000)}`,
          ),
        );
    });
  });
}

function gitInit(directory: string): void {
  const run = spawnSync("git", ["init", "-q", "-b", "main", directory], {
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`git init failed: ${run.stderr ?? ""}`);
}

// ---------------------------------------------------------------------------
// The built library, and the cases
// ---------------------------------------------------------------------------

interface BuiltLibrary {
  readonly indexWorkspace: (options: Json) => Promise<unknown>;
  readonly createEmbeddingsClient: (options: Json) => never;
}

const indexApi: BuiltLibrary = await import(
  new URL("../dist/index.js", import.meta.url).href
);

const cases: readonly Case[] = [
  {
    name: "no endpoint: advice, not a failure",
    call: { query: "the freshness check" },
    assert: (result) => {
      // §2's fail-open rule, and the one path this tool takes in a workspace that has not been set up
      // yet: it says what is missing and what to do instead, and the agent keeps working.
      check(
        result.isError === false,
        "an unavailable endpoint must not be an error",
      );
      check(
        detailsOf(result)["kind"] === "no-endpoint",
        `kind was ${String(detailsOf(result)["kind"])}`,
      );
      const text = textOf(result);
      check(text.includes("embed.baseUrl is empty"), text);
      check(text.includes("grep"), text);
    },
  },
  {
    name: "a real result: file, line range and score",
    files: {
      "src/a.ts":
        "export const alpha = 1;\nexport const parser = (x: number) => x;\n",
      "src/b.ts": "export const beta = 2;\n",
      "docs/c.md": "# notes\n\nThe parser reads tokens.\n",
    },
    config: (url) => ({ embed: { baseUrl: url, model: "stub-embed" } }),
    index: true,
    call: { query: "the parser", k: 2, pathHints: ["src"] },
    assert: (result) => {
      const details = detailsOf(result);
      check(
        result.isError === false,
        "a search with an index must not be an error",
      );
      check(
        details["kind"] === "results",
        `kind was ${String(details["kind"])}`,
      );
      const lines = textOf(result).split("\n");
      check(
        lines.length === 2,
        `expected 2 result lines, got ${String(lines.length)}`,
      );
      for (const line of lines)
        // One line, one result: `file:line` for a single-line chunk, `file:start-end` for a range,
        // the fused score, then the legs that found it and their ranks (`docs/SPEC.md` §5). A miss has
        // to be as visible as a hit, so the format is part of the contract.
        check(
          /^src\/[^\s:]+:\d+(?:-\d+)?  -?\d\.\d{3}  (?:vector|keyword)#\d+(?:\+(?:vector|keyword)#\d+)?$/u.test(
            line,
          ),
          `not a file:lines score legs line: ${line}`,
        );
      // The scope reached the store: `docs/c.md` is in the index and must not appear.
      check(
        lines.every((line) => line.startsWith("src/")),
        `a pathHints result came from outside the hint: ${lines.join(", ")}`,
      );
      const hits = details["hits"];
      check(
        Array.isArray(hits) && hits.length === 2,
        "details.hits is not 2 results",
      );
      check(
        details["freshnessSetting"] === "check",
        "the freshness setting was not reported",
      );
    },
  },
  {
    name: "a skeleton: declarations and their lines, from a grammar",
    // No settings and no index: the skeleton is one of the tools §13 requires to work with nothing
    // configured. It also proves the grammar directory resolves inside pi's own process, from a
    // workspace that is neither the package's directory nor its parent.
    files: {
      "src/a.ts":
        "export interface Options {\n  maxChars: number;\n}\n\nexport function chunk(path: string): string[] {\n  return [];\n}\n",
    },
    tool: "get_file_skeleton",
    call: { path: "src/a.ts" },
    assert: (result) => {
      check(
        result.isError === false,
        "a skeleton of an existing file is not an error",
      );
      const details = detailsOf(result);
      check(
        details["kind"] === "outline",
        `kind was ${String(details["kind"])}`,
      );
      // Named, not inferred: a regex fallback here would mean the packaged grammars do not resolve,
      // which is the failure #28 exists to make visible.
      check(
        details["parser"] === "tree-sitter",
        `parser was ${String(details["parser"])}`,
      );
      check(
        details["grammar"] === "typescript",
        `grammar was ${String(details["grammar"])}`,
      );
      const lines = textOf(result).split("\n");
      for (const expected of [
        "1-3        interface Options",
        "5-7        function chunk",
      ])
        check(
          lines.includes(expected),
          `no "${expected}" in:\n${lines.join("\n")}`,
        );
      check(
        lines.some((line) => line.includes("property maxChars")),
        `the interface's member is missing:\n${lines.join("\n")}`,
      );
    },
  },
  {
    name: "an out-of-schema k is rejected before the tool runs",
    files: { "src/a.ts": "export const alpha = 1;\n" },
    config: (url) => ({ embed: { baseUrl: url, model: "stub-embed" } }),
    call: { query: "the parser", k: 0 },
    assert: (result) => {
      // pi validates against the TypeBox schema, so the model sees which bound it broke. The tool
      // never runs, which is why details is empty rather than a `kind`.
      check(
        result.isError === true,
        "an out-of-schema argument must be an error",
      );
      check(textOf(result).includes("expected >= 1"), textOf(result));
    },
  },
];

const embeddings = await startEmbeddingStub();
const failures: string[] = [];
try {
  for (const [index, testCase] of cases.entries()) {
    try {
      // Sequential on purpose: each case writes its own workspace but they share one stub endpoint
      // and one process, and pi runs are the slow part — parallel runs would make a failure's output
      // interleave with the next case's.
      // eslint-disable-next-line no-await-in-loop -- see above
      await runCase(testCase, embeddings.url);
      process.stdout.write(`  ok   ${String(index + 1)}. ${testCase.name}\n`);
    } catch (error) {
      failures.push(
        `  FAIL ${String(index + 1)}. ${testCase.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
} finally {
  embeddings.server.close();
}

for (const failure of failures) process.stdout.write(`${failure}\n`);
if (failures.length > 0) {
  process.stdout.write(
    `test:pi: ${String(failures.length)} of ${String(cases.length)} cases failed\n`,
  );
  process.exit(1);
}
process.stdout.write(
  `test:pi: ${String(cases.length)} cases, ${String(assertions)} assertions, against pi at ${PI}\n`,
);
