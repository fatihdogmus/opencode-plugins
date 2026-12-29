import { test } from "node:test"
import assert from "node:assert/strict"
import { commandOutput, displayCall, outputText } from "../src/tool-display.ts"

// Argument shapes as agy 1.5.29 sends them (rawInput of `tool_call`).

test("read_file becomes read: path, and StartLine/EndLine as offset/limit", () => {
    assert.deepEqual(displayCall("read_file", "File a", { Path: "/w/a.rs" }), { name: "read", input: { path: "/w/a.rs" }, native: true })
    assert.deepEqual(displayCall("read_file", "File a", { Path: "/w/a.rs", StartLine: "915", EndLine: "1030" }).input, {
        path: "/w/a.rs",
        offset: 915,
        limit: 116,
    })
    // A byte offset has no OpenCode counterpart: the card shows the path only.
    assert.deepEqual(displayCall("read_file", "File a", { Path: "/w/a.rs", ByteOffset: "46080" }).input, { path: "/w/a.rs" })
})

test("run_command becomes shell with agy's summary as the description", () => {
    assert.deepEqual(
        displayCall("run_command", "grep -n x f", { CommandLine: "grep -n x f", WaitMsBeforeAsync: 5000, toolSummary: "Find x" }),
        { name: "shell", input: { command: "grep -n x f", description: "Find x" }, native: true },
    )
    assert.deepEqual(displayCall("run_command", "t", { CommandLine: "make", Cwd: "/w" }).input, { command: "make", workdir: "/w" })
})

test("edit_file becomes edit, single or several replacements", () => {
    assert.deepEqual(displayCall("edit_file", "File n", { Path: "/w/n.txt", Target: "a", Replacement: "b" }).input, {
        path: "/w/n.txt",
        oldString: "a",
        newString: "b",
    })
    assert.deepEqual(
        displayCall("edit_file", "File n", { Path: "/w/n.txt", Edits: [{ Target: "one", Replacement: "uno" }, { Target: "two", Replacement: "dos" }] }).input,
        { path: "/w/n.txt", oldString: "one\n…\ntwo", newString: "uno\n…\ndos" },
    )
    // An empty replacement (a deletion) is still an edit.
    assert.equal(displayCall("edit_file", "File n", { Path: "/w/n.txt", Target: "a", Replacement: "" }).name, "edit")
})

test("a write_file that appends is not shown as a write, which would replace the file", () => {
    for (const Append of [true, "True"]) {
        assert.deepEqual(displayCall("write_file", "File b", { Path: "/w/b.rs", Content: "x", Append }), {
            name: "agy_write_file",
            input: { title: "File b", Path: "/w/b.rs", Content: "x", Append },
            native: false,
        })
    }
    assert.equal(displayCall("write_file", "File b", { Path: "/w/b.rs", Content: "x", Append: false }).name, "write")
})

test("write_file becomes write; search_web becomes websearch with its domain", () => {
    assert.deepEqual(displayCall("write_file", "File b", { Path: "/w/b.rs", Content: "x", Overwrite: "True" }), {
        name: "write",
        input: { path: "/w/b.rs", content: "x" },
        native: true,
    })
    assert.deepEqual(displayCall("search_web", "q", { query: "zip crate", domain: "docs.rs" }).input, { query: "zip crate site:docs.rs" })
    assert.deepEqual(displayCall("search_web", "q", { query: "zip crate" }).input, { query: "zip crate" })
})

test("unknown tools and arguments that do not map keep agy's name and arguments", () => {
    assert.deepEqual(displayCall("manage_task", "Run manage_task", { Action: "status", TaskId: "t-1" }), {
        name: "agy_manage_task",
        input: { title: "Run manage_task", Action: "status", TaskId: "t-1" },
        native: false,
    })
    // read_file without a path cannot become a read card.
    assert.equal(displayCall("read_file", "File ?", {}).name, "agy_read_file")
    // A malformed edit list falls back rather than showing half an edit.
    assert.equal(displayCall("edit_file", "File n", { Path: "/w/n", Edits: [{ Target: "a" }] }).name, "agy_edit_file")
    assert.equal(displayCall("weird tool!", undefined, undefined).name, "agy_weird_tool_")
    assert.equal(displayCall("constructor", undefined, {}).name, "agy_constructor")
})

test("outputText shows a file or an output that is JSON itself in full", () => {
    for (const json of ['{"content":"hello","version":1}', '{"message":"ok"}', '{"error":"none","id":2}', "{}"]) {
        assert.equal(outputText({ output: json }), json)
    }
    assert.equal(outputText('{"output":"a","exit_code":0}'), "a")
})

test("outputText unwraps agy's { output } and normalizes line endings", () => {
    assert.equal(outputText({ output: "a\r\nb" }), "a\nb")
    assert.equal(outputText('{"output":"a\\nb"}'), "a\nb")
    assert.equal(outputText({ error: "denied" }), "denied")
    assert.equal(outputText("plain {text}"), "plain {text}")
    assert.equal(outputText('{"other":1}'), '{"other":1}')
    assert.equal(outputText({ other: 1 }), '{\n  "other": 1\n}')
    assert.equal(outputText(undefined), "")
})

test("commandOutput removes agy's header from successful commands only", () => {
    assert.equal(commandOutput("Command exited with code 0.\n\nCommand output:\nsrc\n"), "src\n")
    assert.equal(commandOutput("Duration: 44s\nCommand exited with code 0.\n\nCommand output:\nsrc\n"), "src\n")
    assert.equal(commandOutput("Command exited with code 0.\n\nNo output from the command."), "No output from the command.")
    // Only the header at the start goes, not the same words in the output.
    const nested = "Command exited with code 0.\n\nCommand output:\n"
    assert.equal(commandOutput(nested + nested), nested)
    for (const text of ["Command exited with code 1.\n\nCommand output:\nx", "sent to the background", ""]) assert.equal(commandOutput(text), text)
})
