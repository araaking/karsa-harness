import { readFile, stat, writeFile } from "node:fs/promises";
import { Type } from "@sinclair/typebox";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { errnoCode, errorMessage, errorResult, looksBinary, resolvePath, textResult, validate } from "./util";

const schema = Type.Object({
  path: Type.String({ minLength: 1, description: "File to edit (absolute, or relative to the working directory)." }),
  oldText: Type.String({ description: "Exact text to replace. Must occur exactly once in the file." }),
  newText: Type.String({ description: "Replacement text." }),
});

/** Counts occurrences, overlapping ones included, so ambiguity is never hidden. */
function countMatches(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) return count;
    count++;
    from = i + 1;
  }
}

function lineCount(text: string): number {
  return text === "" ? 0 : text.split("\n").length;
}

export function createEditTool(options: { cwd: string }): Tool {
  return {
    name: "edit",
    description:
      "Replace text in a file. oldText must match exactly once (include enough context to make it unique); " +
      "zero or several matches are errors. The file's line-ending style is preserved.",
    parameters: schema,
    describe(params): ToolDescription {
      const v = validate("edit", schema, params);
      const raw = v.ok ? v.value.path : String((params as { path?: unknown } | null)?.path ?? "");
      const resource = v.ok ? resolvePath(options.cwd, raw) : raw;
      return { action: "edit", resource, summary: `Edit ${resource}` };
    },
    async execute(_id, params): Promise<ToolResult> {
      const v = validate("edit", schema, params);
      if (!v.ok) return errorResult(v.error);
      const { oldText, newText } = v.value;
      const abs = resolvePath(options.cwd, v.value.path);
      if (oldText === "") return errorResult("oldText must not be empty.");
      if (oldText === newText) return errorResult("oldText and newText are identical; nothing to change.");

      let raw: Buffer;
      try {
        if ((await stat(abs)).isDirectory()) return errorResult(`${abs} is a directory, not a file.`);
        raw = await readFile(abs);
      } catch (e) {
        if (errnoCode(e) === "ENOENT") return errorResult(`File not found: ${abs}`);
        return errorResult(`Cannot read ${abs}: ${errorMessage(e)}`);
      }
      if (looksBinary(raw)) return errorResult(`${abs} looks like a binary file; edit only handles text.`);

      let content = raw.toString("utf8");
      const bom = content.startsWith("\uFEFF");
      if (bom) content = content.slice(1);

      const crlfCount = (content.match(/\r\n/g) ?? []).length;
      const lfOnlyCount = (content.match(/(?<!\r)\n/g) ?? []).length;
      const crlf = crlfCount > lfOnlyCount;
      // The replacement follows the file's line-ending style, whatever the model typed.
      const adapt = (s: string) => {
        const lf = s.replace(/\r\n/g, "\n");
        return crlf ? lf.replace(/\n/g, "\r\n") : lf;
      };

      let updated: string;
      let startOffset: number;
      let matched = countMatches(content, oldText);
      if (matched === 1) {
        startOffset = content.indexOf(oldText);
        const replacement = adapt(newText);
        updated = content.slice(0, startOffset) + replacement + content.slice(startOffset + oldText.length);
      } else if (matched > 1) {
        return errorResult(
          `oldText matches ${matched} places in ${abs}; it must match exactly once. Add surrounding context to make it unique.`,
          { matches: matched },
        );
      } else {
        // Retry with line endings normalised, then write back in the file's style.
        const lfContent = content.replace(/\r\n/g, "\n");
        const lfOld = oldText.replace(/\r\n/g, "\n");
        matched = countMatches(lfContent, lfOld);
        if (matched === 0) {
          return errorResult(`oldText was not found in ${abs} (0 matches). Check whitespace and exact wording.`, {
            matches: 0,
          });
        }
        if (matched > 1) {
          return errorResult(
            `oldText matches ${matched} places in ${abs} (ignoring line-ending differences); it must match exactly once. Add surrounding context to make it unique.`,
            { matches: matched },
          );
        }
        startOffset = lfContent.indexOf(lfOld);
        const lfNew = newText.replace(/\r\n/g, "\n");
        const lfUpdated = lfContent.slice(0, startOffset) + lfNew + lfContent.slice(startOffset + lfOld.length);
        updated = crlf ? lfUpdated.replace(/\n/g, "\r\n") : lfUpdated;
        content = lfContent;
      }

      try {
        await writeFile(abs, (bom ? "\uFEFF" : "") + updated, "utf8");
      } catch (e) {
        return errorResult(`Cannot write ${abs}: ${errorMessage(e)}`);
      }

      const startLine = content.slice(0, startOffset).split("\n").length;
      const removedLines = lineCount(oldText.replace(/\r\n/g, "\n"));
      const addedLines = lineCount(newText.replace(/\r\n/g, "\n"));
      return textResult(
        `Edited ${abs}: replaced ${removedLines} line(s) with ${addedLines} line(s) at line ${startLine}.`,
        {
          path: abs,
          startLine,
          removedLines,
          addedLines,
          removedChars: oldText.length,
          addedChars: newText.length,
          lineEnding: crlf ? "crlf" : "lf",
        },
      );
    },
  };
}
