export const NANO_TOOL_SNIPPETS: Record<string, string> = {
  read: "Read file contents or list a directory",
  bash: "Execute shell commands (rg, fd, git, tests, etc.)",
  shell: "Execute shell commands (rg, fd, git, tests, etc.)",
  edit: "Make surgical edits to a file via exact text replacement",
  write: "Create a new file or overwrite an existing file",
  grep: "Search file contents with regex",
  glob: "Find files matching a glob pattern",
  list: "List directory contents",
  patch: "Apply a multi-file patch",
  subagent: "Delegate a scoped task to a subagent",
  task: "Delegate a scoped task to a subagent",
  question: "Ask the user a structured clarifying question",
  webfetch: "Fetch content from a URL",
  websearch: "Search the web",
  todowrite: "Track multi-step task progress",
  skill: "Load a skill when the task matches its description",
  apply_patch: "Apply a multi-file patch that adds, updates, or deletes files",
  lsp: "Query the language server for definitions, hover, or references",
  batch: "Run several independent tool calls in one step",
  plan_enter: "Switch this session into plan mode",
  plan_exit: "Leave plan mode and return to the previous agent",
  execute: "Run JavaScript in Code Mode to script tool calls and HTTP requests",
}

export const NANO_TOOL_DESCRIPTIONS: Record<string, string> = {
  read:
    "Read the contents of a file (text, images, or PDFs) or list a directory. " +
    "Text output is truncated to 2000 lines or 50KB (whichever is hit first). " +
    "Use 1-indexed offset and limit for large files; continue with offset when you need more.",
  bash:
    "Execute a shell command in the current working directory. Returns stdout and stderr. " +
    "Output is truncated to 2000 lines or 50KB. Optionally provide a timeout. " +
    "Do not create git commits or push unless explicitly requested.",
  shell:
    "Execute a shell command in the current working directory. Returns stdout and stderr. " +
    "Output is truncated to 2000 lines or 50KB. Optionally provide a timeout. " +
    "Do not create git commits or push unless explicitly requested.",
  edit:
    "Edit a single file using exact text replacement. Always read the file first. " +
    "oldString must match a unique region of the file (include minimal surrounding lines if needed for uniqueness), " +
    "or set replaceAll to replace every occurrence.",
  write:
    "Write content to a file. Creates the file and parent directories if missing, overwrites if it exists. " +
    "Prefer edit for modifying existing files.",
  grep:
    "Search file contents using a regular expression (powered by ripgrep, respects .gitignore). " +
    "Scope searches with path or include globs when possible. Output is truncated for large result sets.",
  glob:
    "Find files by glob pattern sorted by modification time (respects .gitignore). " +
    "Optionally pass path to scope the search to a subdirectory.",
  list: "List files and directories at a given path, respecting ignore patterns.",
  subagent:
    "Launch a specialized subagent in an isolated session for focused research or parallelizable subtasks. " +
    "Provide a clear, self-contained prompt.",
  task:
    "Launch a specialized subagent in an isolated session for focused research or parallelizable subtasks. " +
    "Provide a clear, self-contained prompt.",
  question: "Ask the user a clarifying question when a decision or missing requirement genuinely blocks progress.",
  webfetch: "Fetch and return readable content from a specific URL.",
  websearch: "Search the web for up-to-date information.",
  todowrite:
    "Update the task list for multi-step work (3+ distinct steps). Mark items completed immediately as you finish them.",
  skill:
    "Load the instructions for one available skill when the task matches its description. " +
    "The skill id must be one the prompt lists, or one the user named. " +
    "Skip this when the conversation already contains that skill as a <skill_content> block.",
  apply_patch:
    "Apply one patch that can add, update, move, or delete several files. " +
    "Prefer edit for a single unique replacement in one file.",
  lsp:
    "Query the language server for a file. " +
    "Pass path, operation, and line and character when the operation needs a position. " +
    "Use it for definitions, hover, and references.",
  batch:
    "Run several independent tool calls in one step. " +
    "Use it only for calls that do not depend on each other's results.",
  plan_enter:
    "Switch the session into plan mode. " +
    "In plan mode, research and write the plan, and do not edit project files or run mutating commands.",
  plan_exit: "Leave plan mode and return to the previous agent so implementation can start.",
  execute:
    "Run JavaScript in a confined Code Mode runtime to script tool calls and HTTP requests and compose their results.",
}
