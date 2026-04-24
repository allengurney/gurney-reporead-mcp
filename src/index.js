/**
 * Gurney RepoRead MCP over Cloudflare Workers
 *
 * Read-only exact-file access layer for:
 *   allengurney/gurney-genealogy
 *
 * Design goals:
 * - Avoid hidden RAG/chunk behavior.
 * - Return exact repo files by path.
 * - Include commit/blob metadata with reads.
 * - Keep GitHub as the single authoritative source.
 * - Avoid writes.
 *
 * Endpoints:
 * - GET  /health
 * - GET  /.well-known/mcp.json
 * - POST /mcp
 * - POST /tools/<toolName>
 *
 * Supports JSON-RPC style MCP calls at /mcp:
 * - initialize
 * - tools/list
 * - tools/call
 *
 * Also supports simple direct calls:
 * - POST /tools/read_file_exact
 */

const TEXT_EXTENSIONS = new Set([
  ".md", ".txt", ".json", ".csv", ".tsv", ".yaml", ".yml",
  ".html", ".css", ".js", ".mjs", ".cjs", ".py", ".toml",
  ".xml", ".ged", ".log"
]);

const MAX_FULL_FILE_BYTES_DEFAULT = 900_000;
const MAX_SEARCH_RESULTS_DEFAULT = 25;
const MAX_BINARY_FILE_BYTES_DEFAULT = 12_000_000;

const BINARY_MIME_BY_EXTENSION = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".zip": "application/zip"
};

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);

      if (request.method === "OPTIONS") {
        return corsResponse(null, 204);
      }

      const auth = checkAuth(request, env);
      if (!auth.ok) {
        return jsonResponse({ error: auth.error }, 401);
      }

      if (url.pathname === "/health" && request.method === "GET") {
        return jsonResponse({
          ok: true,
          service: "gurney-reporead-mcp",
          repo: `${env.GITHUB_OWNER}/${env.GITHUB_REPO}`,
          default_ref: env.DEFAULT_REF || "main",
          auth: env.MCP_BEARER_TOKEN ? "bearer" : "none"
        });
      }

      if (url.pathname === "/.well-known/mcp.json" && request.method === "GET") {
        return jsonResponse(mcpManifest(request, env));
      }

      if (url.pathname === "/mcp" && request.method === "POST") {
        const body = await safeJson(request);
        return handleMcp(body, env, request);
      }

      if (url.pathname.startsWith("/tools/") && request.method === "POST") {
        const toolName = decodeURIComponent(url.pathname.slice("/tools/".length));
        const args = await safeJson(request);
        const result = await callTool(toolName, args || {}, env, request);
        return jsonResponse(result);
      }

      return jsonResponse({
        error: "not_found",
        message: "Use GET /health, GET /.well-known/mcp.json, POST /mcp, or POST /tools/<toolName>."
      }, 404);
    } catch (err) {
      return jsonResponse({
        error: "internal_error",
        message: String(err && err.message ? err.message : err)
      }, 500);
    }
  }
};

/* ----------------------------- MCP handling ----------------------------- */

async function handleMcp(body, env, request) {
  const id = body?.id ?? null;
  const method = body?.method;
  const params = body?.params || {};

  try {
    if (method === "initialize") {
      return jsonRpcResult(id, {
        protocolVersion: "2024-11-05",
        capabilities: {
          tools: {}
        },
        serverInfo: {
          name: "gurney-reporead-mcp",
          version: "0.1.0"
        }
      });
    }

    if (method === "tools/list") {
      return jsonRpcResult(id, {
        tools: toolDefinitions()
      });
    }

    if (method === "tools/call") {
      const name = params.name;
      const args = params.arguments || {};
      const result = await callTool(name, args, env, request);
      return jsonRpcResult(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2)
          }
        ],
        isError: false
      });
    }

    return jsonRpcError(id, -32601, `Unsupported method: ${method}`);
  } catch (err) {
    return jsonRpcError(id, -32000, String(err && err.message ? err.message : err));
  }
}

function jsonRpcResult(id, result) {
  return jsonResponse({
    jsonrpc: "2.0",
    id,
    result
  });
}

function jsonRpcError(id, code, message) {
  return jsonResponse({
    jsonrpc: "2.0",
    id,
    error: { code, message }
  });
}

/* ------------------------------- Tool calls ------------------------------ */

async function callTool(name, args, env, request) {
  switch (name) {
    case "repo_status":
      return repoStatus(args, env);

    case "read_file_exact":
      return readFileExact(args, env);

    case "read_binary_file_base64":
      return readBinaryFileBase64(args, env);

    case "get_raw_download_url":
      return getRawDownloadUrl(args, env);

    case "read_file_range":
      return readFileRange(args, env);

    case "read_section":
      return readSection(args, env);

    case "list_directory":
      return listDirectory(args, env);

    case "search_paths":
      return searchPaths(args, env);

    case "search_text":
      return searchText(args, env);

    case "json_get":
      return jsonGet(args, env);

    case "resolve_guidance":
      return resolveGuidance(args, env);

    case "related_files_from_content":
      return relatedFilesFromContent(args, env);

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/* --------------------------------- Tools -------------------------------- */

async function repoStatus(args, env) {
  const ref = cleanRef(args.ref || env.DEFAULT_REF || "main");
  const repo = repoName(env);

  const branch = await githubJson(env, `/repos/${repo}/commits/${encodeURIComponent(ref)}`);
  return {
    repo,
    ref,
    commit_sha: branch.sha,
    commit_date: branch.commit?.committer?.date || branch.commit?.author?.date || null,
    message: branch.commit?.message || null,
    default_ref: env.DEFAULT_REF || "main",
    read_only: true
  };
}

async function readFileExact(args, env) {
  const path = requirePath(args.path);
  const ref = cleanRef(args.ref || env.DEFAULT_REF || "main");
  const maxBytes = Number(args.max_bytes || MAX_FULL_FILE_BYTES_DEFAULT);

  const file = await getRepoFile(env, path, ref);

  if (file.type !== "file") {
    throw new Error(`Path is not a file: ${path}`);
  }

  if (!isLikelyTextPath(path)) {
    return {
      ok: false,
      error: "not_text_file",
      message: "read_file_exact is for text files only. Use read_binary_file_base64 or get_raw_download_url for binary files.",
      repo: repoName(env),
      ref,
      path,
      blob_sha: file.sha,
      bytes: file.size || 0,
      suggested_tools: ["read_binary_file_base64", "get_raw_download_url"]
    };
  }

  const bytes = file.size || 0;
  if (bytes > maxBytes) {
    return {
      ok: false,
      error: "file_too_large",
      message: `File is ${bytes} bytes, exceeding max_bytes=${maxBytes}. Use read_file_range or read_section.`,
      repo: repoName(env),
      ref,
      path,
      blob_sha: file.sha,
      bytes
    };
  }

  const content = decodeGitHubContent(file);
  if (!content && bytes > 0) {
    return {
      ok: false,
      error: "empty_content_from_github",
      message: "GitHub returned metadata without payload, usually because this is a binary or larger file. Use read_binary_file_base64.",
      repo: repoName(env),
      ref,
      path,
      blob_sha: file.sha,
      bytes,
      suggested_tools: ["read_binary_file_base64", "get_raw_download_url"]
    };
  }

  const lines = splitLines(content);

  return {
    ok: true,
    mode: "exact_full_file",
    repo: repoName(env),
    ref,
    path,
    blob_sha: file.sha,
    bytes,
    line_count: lines.length,
    content_sha256: await sha256Hex(content),
    content
  };
}

async function readBinaryFileBase64(args, env) {
  const path = requirePath(args.path);
  const ref = cleanRef(args.ref || env.DEFAULT_REF || "main");
  const maxBytes = Number(args.max_bytes || MAX_BINARY_FILE_BYTES_DEFAULT);

  const meta = await getRepoFile(env, path, ref);

  if (meta.type !== "file") {
    throw new Error(`Path is not a file: ${path}`);
  }

  const bytes = meta.size || 0;
  if (bytes > maxBytes) {
    return {
      ok: false,
      error: "binary_file_too_large",
      message: `File is ${bytes} bytes, exceeding max_bytes=${maxBytes}. Use get_raw_download_url or a local/code-agent workflow.`,
      repo: repoName(env),
      ref,
      path,
      blob_sha: meta.sha,
      bytes,
      download_url: meta.download_url || null
    };
  }

  const raw = await getRepoFileRawArrayBuffer(env, path, ref);
  const contentBase64 = arrayBufferToBase64(raw.arrayBuffer);

  return {
    ok: true,
    mode: "binary_base64",
    repo: repoName(env),
    ref,
    path,
    blob_sha: meta.sha,
    bytes: raw.arrayBuffer.byteLength,
    mime_type: inferMimeType(path, raw.contentType),
    content_sha256: await sha256HexBytes(raw.arrayBuffer),
    content_base64: contentBase64
  };
}

async function getRawDownloadUrl(args, env) {
  const path = requirePath(args.path);
  const ref = cleanRef(args.ref || env.DEFAULT_REF || "main");

  const meta = await getRepoFile(env, path, ref);

  if (meta.type !== "file") {
    throw new Error(`Path is not a file: ${path}`);
  }

  return {
    ok: true,
    mode: "raw_download_url",
    repo: repoName(env),
    ref,
    path,
    blob_sha: meta.sha,
    bytes: meta.size || 0,
    mime_type: inferMimeType(path, null),
    download_url: meta.download_url || `https://raw.githubusercontent.com/${repoName(env)}/${encodeURIComponent(ref)}/${encodePathForGitHub(path)}`,
    note: "GitHub download_url values can expire; request a fresh URL when needed."
  };
}

async function readFileRange(args, env) {
  const path = requirePath(args.path);
  const ref = cleanRef(args.ref || env.DEFAULT_REF || "main");
  const startLine = Math.max(1, Number(args.start_line || 1));
  const endLine = Math.max(startLine, Number(args.end_line || startLine + 200));

  const exact = await readFileExact({
    path,
    ref,
    max_bytes: args.max_bytes || MAX_FULL_FILE_BYTES_DEFAULT
  }, env);

  if (!exact.ok) return exact;

  const lines = splitLines(exact.content);
  const selected = lines.slice(startLine - 1, endLine);

  return {
    ok: true,
    mode: "exact_line_range",
    repo: exact.repo,
    ref,
    path,
    blob_sha: exact.blob_sha,
    bytes: exact.bytes,
    total_line_count: lines.length,
    start_line: startLine,
    end_line: Math.min(endLine, lines.length),
    content_sha256: exact.content_sha256,
    content: selected.join("\n")
  };
}

async function readSection(args, env) {
  const path = requirePath(args.path);
  const heading = String(args.heading || "").trim();
  const ref = cleanRef(args.ref || env.DEFAULT_REF || "main");

  if (!heading) throw new Error("heading is required");

  const exact = await readFileExact({
    path,
    ref,
    max_bytes: args.max_bytes || MAX_FULL_FILE_BYTES_DEFAULT
  }, env);

  if (!exact.ok) return exact;

  const lines = splitLines(exact.content);
  const wanted = normalizeHeading(heading);

  let start = -1;
  let startLevel = null;

  for (let i = 0; i < lines.length; i++) {
    const h = parseMarkdownHeading(lines[i]);
    if (!h) continue;
    if (normalizeHeading(h.text) === wanted) {
      start = i;
      startLevel = h.level;
      break;
    }
  }

  if (start < 0) {
    return {
      ok: false,
      error: "heading_not_found",
      repo: exact.repo,
      ref,
      path,
      requested_heading: heading,
      available_headings: extractHeadings(lines)
    };
  }

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const h = parseMarkdownHeading(lines[i]);
    if (h && h.level <= startLevel) {
      end = i;
      break;
    }
  }

  return {
    ok: true,
    mode: "exact_markdown_section",
    repo: exact.repo,
    ref,
    path,
    blob_sha: exact.blob_sha,
    content_sha256: exact.content_sha256,
    heading,
    start_line: start + 1,
    end_line: end,
    content: lines.slice(start, end).join("\n")
  };
}

async function listDirectory(args, env) {
  const path = cleanPath(args.path || "");
  const ref = cleanRef(args.ref || env.DEFAULT_REF || "main");
  const repo = repoName(env);

  const encodedPath = path
    ? `/contents/${encodePathForGitHub(path)}?ref=${encodeURIComponent(ref)}`
    : `/contents?ref=${encodeURIComponent(ref)}`;

  const items = await githubJson(env, `/repos/${repo}${encodedPath}`);
  const arr = Array.isArray(items) ? items : [items];

  return {
    ok: true,
    repo,
    ref,
    path,
    entries: arr.map(item => ({
      name: item.name,
      path: item.path,
      type: item.type,
      size: item.size ?? null,
      sha: item.sha,
      url: item.html_url
    }))
  };
}

async function searchPaths(args, env) {
  const query = String(args.query || "").trim().toLowerCase();
  const ref = cleanRef(args.ref || env.DEFAULT_REF || "main");
  const maxResults = Number(args.max_results || MAX_SEARCH_RESULTS_DEFAULT);

  if (!query) throw new Error("query is required");

  const tree = await getTree(env, ref);
  const matches = tree.tree
    .filter(item => item.type === "blob")
    .filter(item => item.path.toLowerCase().includes(query))
    .slice(0, maxResults)
    .map(item => ({
      path: item.path,
      type: item.type,
      sha: item.sha,
      size: item.size ?? null
    }));

  return {
    ok: true,
    repo: repoName(env),
    ref,
    query,
    count: matches.length,
    results: matches
  };
}

async function searchText(args, env) {
  const query = String(args.query || "").trim();
  const ref = cleanRef(args.ref || env.DEFAULT_REF || "main");
  const maxResults = Math.min(Number(args.max_results || 20), 50);

  if (!query) throw new Error("query is required");

  // GitHub code search can be rate-limited for unauthenticated requests.
  // It is included as a convenience, not as the primary exact-file path.
  const repo = repoName(env);
  const q = `${query} repo:${repo}`;
  const result = await githubJson(env, `/search/code?q=${encodeURIComponent(q)}&per_page=${maxResults}`);

  return {
    ok: true,
    repo,
    ref,
    query,
    count: result.items?.length || 0,
    results: (result.items || []).map(item => ({
      name: item.name,
      path: item.path,
      sha: item.sha,
      url: item.html_url
    }))
  };
}

async function jsonGet(args, env) {
  const path = requirePath(args.path);
  const pointer = String(args.pointer ?? "").trim();
  const ref = cleanRef(args.ref || env.DEFAULT_REF || "main");

  const exact = await readFileExact({
    path,
    ref,
    max_bytes: args.max_bytes || MAX_FULL_FILE_BYTES_DEFAULT
  }, env);

  if (!exact.ok) return exact;

  let json;
  try {
    json = JSON.parse(exact.content);
  } catch (err) {
    throw new Error(`File is not valid JSON: ${path}`);
  }

  const value = pointer === "" || pointer === "/" ? json : getJsonPointer(json, pointer);

  return {
    ok: true,
    mode: "json_pointer",
    repo: exact.repo,
    ref,
    path,
    pointer,
    blob_sha: exact.blob_sha,
    content_sha256: exact.content_sha256,
    value
  };
}

async function resolveGuidance(args, env) {
  const includeContents = Boolean(args.include_contents);
  const ref = cleanRef(args.ref || env.DEFAULT_REF || "main");

  const guidancePaths = [
    "README.md",
    "AI-Rules.md",
    ".claude/CLAUDE.md",
    ".claude/rules/repo-file-resolution.md",
    ".claude/rules/research-writing-style.md",
    ".claude/rules/data-json.md",
    ".claude/rules/sources-intake.md"
  ];

  const results = [];
  for (const path of guidancePaths) {
    try {
      if (includeContents) {
        const file = await readFileExact({ path, ref, max_bytes: 250_000 }, env);
        results.push(file);
      } else {
        const meta = await getRepoFile(env, path, ref);
        results.push({
          ok: true,
          repo: repoName(env),
          ref,
          path,
          blob_sha: meta.sha,
          bytes: meta.size || 0
        });
      }
    } catch (err) {
      results.push({
        ok: false,
        path,
        error: String(err.message || err)
      });
    }
  }

  return {
    ok: true,
    repo: repoName(env),
    ref,
    guidance_files: results
  };
}

async function relatedFilesFromContent(args, env) {
  const path = requirePath(args.path);
  const ref = cleanRef(args.ref || env.DEFAULT_REF || "main");

  const exact = await readFileExact({
    path,
    ref,
    max_bytes: args.max_bytes || MAX_FULL_FILE_BYTES_DEFAULT
  }, env);

  if (!exact.ok) return exact;

  const tree = await getTree(env, ref);
  const repoPaths = new Set(tree.tree.filter(x => x.type === "blob").map(x => x.path));

  const candidates = new Set();

  // Markdown links: [text](path)
  const mdLinkRegex = /\[[^\]]*]\(([^)]+)\)/g;
  for (const match of exact.content.matchAll(mdLinkRegex)) {
    const href = match[1].split("#")[0].trim();
    if (!href || href.startsWith("http://") || href.startsWith("https://") || href.startsWith("mailto:")) continue;

    const resolved = resolveRelativePath(path, href);
    if (repoPaths.has(resolved)) candidates.add(resolved);
    if (repoPaths.has(href)) candidates.add(href);
  }

  // Inline repo-like paths
  const pathRegex = /(?:data|fact-sheets|research|sources|tools|\.claude)\/[A-Za-z0-9._\-\/]+/g;
  for (const match of exact.content.matchAll(pathRegex)) {
    const p = match[0].replace(/[),.;:'"]+$/g, "");
    if (repoPaths.has(p)) candidates.add(p);
  }

  return {
    ok: true,
    repo: exact.repo,
    ref,
    source_path: path,
    related_paths: Array.from(candidates).sort()
  };
}

/* ---------------------------- GitHub utilities --------------------------- */

function repoName(env) {
  return `${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;
}

async function getRepoFile(env, path, ref) {
  const repo = repoName(env);
  const encoded = encodePathForGitHub(path);
  return githubJson(env, `/repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`);
}

async function getTree(env, ref) {
  const repo = repoName(env);
  const commit = await githubJson(env, `/repos/${repo}/commits/${encodeURIComponent(ref)}`);
  const treeSha = commit.commit?.tree?.sha;
  if (!treeSha) throw new Error(`Could not resolve tree for ref ${ref}`);

  return githubJson(env, `/repos/${repo}/git/trees/${treeSha}?recursive=1`);
}

async function githubJson(env, path) {
  const url = `https://api.github.com${path}`;
  const headers = {
    "Accept": "application/vnd.github+json",
    "User-Agent": "gurney-reporead-mcp"
  };

  // Optional: set GITHUB_TOKEN as a Worker secret to improve rate limits.
  // wrangler secret put GITHUB_TOKEN
  if (env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  }

  const res = await fetch(url, { headers });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub API error ${res.status} for ${path}: ${text.slice(0, 500)}`);
  }

  return res.json();
}

async function getRepoFileRawArrayBuffer(env, path, ref) {
  const repo = repoName(env);
  const encoded = encodePathForGitHub(path);
  const apiPath = `/repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`;
  const url = `https://api.github.com${apiPath}`;

  const headers = {
    "Accept": "application/vnd.github.raw+json",
    "User-Agent": "gurney-reporead-mcp"
  };

  if (env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  }

  const res = await fetch(url, { headers });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub raw API error ${res.status} for ${apiPath}: ${text.slice(0, 500)}`);
  }

  return {
    arrayBuffer: await res.arrayBuffer(),
    contentType: res.headers.get("content-type")
  };
}

function decodeGitHubContent(file) {
  if (!file.content) return "";
  if (file.encoding !== "base64") {
    throw new Error(`Unsupported GitHub file encoding: ${file.encoding}`);
  }

  const compact = file.content.replace(/\s/g, "");
  return utf8FromBase64(compact);
}

function utf8FromBase64(base64) {
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

/* ------------------------------- Schemas -------------------------------- */

function toolDefinitions() {
  return [
    {
      name: "repo_status",
      description: "Return current repository/ref metadata and commit SHA.",
      inputSchema: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Git ref/branch/SHA. Defaults to main." }
        }
      }
    },
    {
      name: "read_file_exact",
      description: "Read one complete repository file by exact repo-relative path. Use this instead of search when path is known.",
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string", description: "Repo-relative path." },
          ref: { type: "string", description: "Git ref/branch/SHA. Defaults to main." },
          max_bytes: { type: "number", description: "Safety limit for returned bytes." }
        }
      }
    },
    {
      name: "read_binary_file_base64",
      description: "Read a binary repository file by exact repo-relative path and return a base64 payload. Use for PDFs, images, scans, Office files, and other non-text assets.",
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string", description: "Repo-relative path." },
          ref: { type: "string", description: "Git ref/branch/SHA. Defaults to main." },
          max_bytes: { type: "number", description: "Safety limit for returned binary bytes. Defaults to 12 MB." }
        }
      }
    },
    {
      name: "get_raw_download_url",
      description: "Return a fresh GitHub raw download URL and file metadata for a repository file. Use when the client or code agent can download the file itself.",
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string", description: "Repo-relative path." },
          ref: { type: "string", description: "Git ref/branch/SHA. Defaults to main." }
        }
      }
    },
    {
      name: "read_file_range",
      description: "Read a precise line range from a repository file.",
      inputSchema: {
        type: "object",
        required: ["path", "start_line", "end_line"],
        properties: {
          path: { type: "string" },
          ref: { type: "string" },
          start_line: { type: "number" },
          end_line: { type: "number" },
          max_bytes: { type: "number" }
        }
      }
    },
    {
      name: "read_section",
      description: "Read a Markdown section by exact heading text.",
      inputSchema: {
        type: "object",
        required: ["path", "heading"],
        properties: {
          path: { type: "string" },
          ref: { type: "string" },
          heading: { type: "string" },
          max_bytes: { type: "number" }
        }
      }
    },
    {
      name: "list_directory",
      description: "List a repository directory.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path. Empty means repo root." },
          ref: { type: "string" }
        }
      }
    },
    {
      name: "search_paths",
      description: "Search repository file paths by substring using the Git tree, not text chunks.",
      inputSchema: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string" },
          ref: { type: "string" },
          max_results: { type: "number" }
        }
      }
    },
    {
      name: "search_text",
      description: "Search repository text using GitHub code search. Use for discovery only; follow with read_file_exact.",
      inputSchema: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string" },
          ref: { type: "string" },
          max_results: { type: "number" }
        }
      }
    },
    {
      name: "json_get",
      description: "Read a sub-object from a JSON file by JSON Pointer. Use this instead of loading large JSON spines when possible.",
      inputSchema: {
        type: "object",
        required: ["path", "pointer"],
        properties: {
          path: { type: "string" },
          pointer: { type: "string", description: "JSON Pointer, e.g. /sources/0 or /ancestors/g23. Empty string returns full JSON." },
          ref: { type: "string" },
          max_bytes: { type: "number" }
        }
      }
    },
    {
      name: "resolve_guidance",
      description: "Return standard repository guidance file paths, optionally with exact contents.",
      inputSchema: {
        type: "object",
        properties: {
          include_contents: { type: "boolean" },
          ref: { type: "string" }
        }
      }
    },
    {
      name: "related_files_from_content",
      description: "Extract repo-relative links and path references from an exact file.",
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string" },
          ref: { type: "string" },
          max_bytes: { type: "number" }
        }
      }
    }
  ];
}

function mcpManifest(request, env) {
  const base = new URL(request.url).origin;
  return {
    name: "Gurney RepoRead MCP",
    description: "Read-only exact-file MCP access to allengurney/gurney-genealogy.",
    version: "0.1.0",
    transport: {
      type: "http",
      url: `${base}/mcp`
    },
    auth: env.MCP_BEARER_TOKEN
      ? { type: "bearer" }
      : { type: "none" },
    tools: toolDefinitions()
  };
}

/* ------------------------------- Helpers -------------------------------- */

function checkAuth(request, env) {
  if (!env.MCP_BEARER_TOKEN) return { ok: true };

  const auth = request.headers.get("Authorization") || "";
  const expected = `Bearer ${env.MCP_BEARER_TOKEN}`;

  if (auth === expected) return { ok: true };

  return {
    ok: false,
    error: "missing_or_invalid_bearer_token"
  };
}

async function safeJson(request) {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Request body must be valid JSON.");
  }
}

function jsonResponse(data, status = 200) {
  return corsResponse(JSON.stringify(data, null, 2), status, {
    "Content-Type": "application/json; charset=utf-8"
  });
}

function corsResponse(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      ...headers,
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    }
  });
}

function cleanPath(path) {
  const p = String(path || "").trim().replace(/^\/+/, "");
  if (p.includes("..")) throw new Error("Path must not contain '..'.");
  return p;
}

function extensionOf(path) {
  const clean = String(path || "").toLowerCase().split("?")[0].split("#")[0];
  const idx = clean.lastIndexOf(".");
  return idx >= 0 ? clean.slice(idx) : "";
}

function isLikelyTextPath(path) {
  return TEXT_EXTENSIONS.has(extensionOf(path));
}

function inferMimeType(path, fallback) {
  const ext = extensionOf(path);
  return BINARY_MIME_BY_EXTENSION[ext] || fallback || "application/octet-stream";
}

function requirePath(path) {
  const p = cleanPath(path);
  if (!p) throw new Error("path is required");
  return p;
}

function cleanRef(ref) {
  const r = String(ref || "main").trim();
  if (!r) return "main";
  if (r.includes("..") || r.includes(" ")) throw new Error("Invalid ref.");
  return r;
}

function encodePathForGitHub(path) {
  return cleanPath(path).split("/").map(encodeURIComponent).join("/");
}

function splitLines(text) {
  return String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

function parseMarkdownHeading(line) {
  const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
  if (!m) return null;
  return {
    level: m[1].length,
    text: m[2].replace(/\s+#+\s*$/, "").trim()
  };
}

function normalizeHeading(s) {
  return String(s || "")
    .replace(/^#{1,6}\s+/, "")
    .replace(/\s+#+\s*$/, "")
    .trim()
    .toLowerCase();
}

function extractHeadings(lines) {
  return lines
    .map((line, index) => {
      const h = parseMarkdownHeading(line);
      return h ? { line: index + 1, level: h.level, heading: h.text } : null;
    })
    .filter(Boolean);
}

function getJsonPointer(obj, pointer) {
  if (!pointer.startsWith("/")) {
    throw new Error("JSON Pointer must be empty or start with '/'.");
  }

  const parts = pointer.slice(1).split("/").map(part =>
    part.replace(/~1/g, "/").replace(/~0/g, "~")
  );

  let cur = obj;
  for (const part of parts) {
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
        throw new Error(`JSON Pointer array index not found: ${part}`);
      }
      cur = cur[idx];
    } else if (cur && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = cur[part];
    } else {
      throw new Error(`JSON Pointer key not found: ${part}`);
    }
  }

  return cur;
}

function resolveRelativePath(fromFile, href) {
  const baseParts = cleanPath(fromFile).split("/");
  baseParts.pop();

  const hrefParts = href.split("/");

  for (const part of hrefParts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      baseParts.pop();
    } else {
      baseParts.push(part);
    }
  }

  return baseParts.join("/");
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function arrayBufferToBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const chunkSize = 0x8000;
  let binary = "";

  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }

  return btoa(binary);
}

async function sha256HexBytes(arrayBuffer) {
  const digest = await crypto.subtle.digest("SHA-256", arrayBuffer);
  return [...new Uint8Array(digest)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}
