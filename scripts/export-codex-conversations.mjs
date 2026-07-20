import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const repositoryPath = path.resolve(process.argv[2] ?? process.cwd());
const sessionsPath = path.join(os.homedir(), ".codex", "sessions");
const outputPath = path.join(repositoryPath, ".agent", "context", "codex");

const files = await collectJsonlFiles(sessionsPath);
const exports = [];

for (const file of files.sort()) {
  const records = (await readFile(file, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const metadata = records.find((record) => record.type === "session_meta")?.payload;
  if (!metadata || path.resolve(metadata.cwd ?? "") !== repositoryPath) continue;
  if (metadata.parent_thread_id || metadata.thread_source !== "user") continue;

  const messages = records.flatMap((record) => {
    if (record.type !== "response_item" || record.payload?.type !== "message") return [];
    const role = record.payload.role;
    if (role !== "user" && role !== "assistant") return [];
    if (role === "assistant" && record.payload.phase !== "final_answer") return [];
    const text = (record.payload.content ?? []).map((item) => item.text ?? "").join("\n").trim();
    if (!text || isEnvironmentRecord(text)) return [];
    return [{ timestamp: record.timestamp, role, text }];
  });

  if (!messages.length) continue;
  const startedAt = metadata.timestamp ?? messages[0].timestamp;
  const date = String(startedAt).slice(0, 10);
  const id = metadata.id ?? metadata.session_id;
  const filename = `${date}-${id}.md`;
  const title = firstUserTitle(messages);
  const markdown = [
    "---",
    `codex_session_id: ${id}`,
    "repository: .",
    `started_at: ${startedAt}`,
    `exported_at: ${new Date().toISOString()}`,
    `message_count: ${messages.length}`,
    "source: codex-vscode",
    "---",
    "",
    `# ${title}`,
    "",
    ...messages.flatMap((message, index) => [
      `## ${index + 1}. ${message.role === "user" ? "User" : "Assistant"}`,
      "",
      `_${message.timestamp}_`,
      "",
      message.text,
      "",
    ]),
  ].join("\n");

  exports.push({ id, filename, startedAt, title, messageCount: messages.length, userMessageCount: messages.filter((message) => message.role === "user").length });
  await mkdir(outputPath, { recursive: true });
  await writeFile(path.join(outputPath, filename), markdown, "utf8");
}

await mkdir(outputPath, { recursive: true });
await writeFile(path.join(outputPath, "manifest.json"), `${JSON.stringify({ repository: ".", exportedAt: new Date().toISOString(), conversations: exports }, null, 2)}\n`, "utf8");
await writeFile(path.join(outputPath, "README.md"), `# Codex conversation sources

Normalized user-owned Codex conversations associated with this repository. The export excludes developer/system instructions, environment records, tool calls, tool output, commentary progress updates, approval-review threads, and conversations belonging to other repositories.

These files are intended as provenance sources for product, strategy, decision, requirement, and behavioral-flow extraction. Re-run with:

\`node scripts/export-codex-conversations.mjs\`
`, "utf8");

console.log(JSON.stringify({ outputPath, conversations: exports.length, messages: exports.reduce((sum, item) => sum + item.messageCount, 0) }));

async function collectJsonlFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => entry.isDirectory()
    ? collectJsonlFiles(path.join(directory, entry.name))
    : entry.name.endsWith(".jsonl") ? [path.join(directory, entry.name)] : []));
  return nested.flat();
}

function isEnvironmentRecord(text) {
  const trimmed = text.trim();
  return trimmed.startsWith("<environment_context>") && trimmed.endsWith("</environment_context>");
}

function firstUserTitle(messages) {
  const text = messages.find((message) => message.role === "user")?.text ?? "Codex conversation";
  const compact = text.replace(/^# Context from my IDE setup:\s*/i, "").replace(/\s+/g, " ").trim();
  return compact.length > 88 ? `${compact.slice(0, 87)}…` : compact;
}
