from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import atexit
import ast
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import time
from datetime import datetime
from urllib import error as urllib_error
from urllib import request as urllib_request
from urllib.parse import unquote
from uuid import uuid4


HOST = "127.0.0.1"
PORT = 8000
ALLOWED_ORIGINS = {"http://127.0.0.1:5173", "http://localhost:5173"}
BACKEND_DIR = Path(__file__).resolve().parent
CONFIG_PATH = BACKEND_DIR / "config.json"


def server_log(component, event, **fields):
    timestamp = datetime.now().astimezone().isoformat(timespec="seconds")
    details = " ".join(f"{key}={json.dumps(value, ensure_ascii=False)}" for key, value in fields.items() if value is not None)
    print(f"[{timestamp}] [{component}] {event}{' ' + details if details else ''}", flush=True)


def load_config():
    if not CONFIG_PATH.exists():
        CONFIG_PATH.write_text(
            json.dumps({"workspacePath": "workspace"}, indent=2) + "\n",
            encoding="utf-8",
        )

    with CONFIG_PATH.open(encoding="utf-8") as config_file:
        config = json.load(config_file)

    workspace_path = Path(config.get("workspacePath", "workspace"))
    if not workspace_path.is_absolute():
        workspace_path = BACKEND_DIR.parent / workspace_path

    workspace_path.mkdir(parents=True, exist_ok=True)
    repository_path = Path(config.get("defaultRepositoryPath", ".")).expanduser()
    if not repository_path.is_absolute():
        repository_path = BACKEND_DIR.parent / repository_path
    return {
        "workspacePath": str(workspace_path),
        "llm": config.get("llm", {}),
        "subagent": config.get("subagent", {}),
        "profilesPath": config.get("profilesPath", "profiles"),
        "selectedProfile": config.get("selectedProfile", "default"),
        "defaultRepositoryPath": str(repository_path.resolve()),
    }


CONFIG = load_config()
WORKSPACE_PATH = Path(CONFIG["workspacePath"])
CONVERSATIONS_PATH = WORKSPACE_PATH / "conversations"
CONVERSATIONS_PATH.mkdir(parents=True, exist_ok=True)
PROFILES_PATH = Path(CONFIG["profilesPath"])
if not PROFILES_PATH.is_absolute():
    PROFILES_PATH = BACKEND_DIR.parent / PROFILES_PATH


class LocalSubagentRuntime:
    def __init__(self, config):
        self.config = config
        self.status = "starting" if config.get("enabled", True) else "disabled"
        self.error = None
        self.process = None
        self.lock = threading.Lock()

    def start(self):
        if self.status == "disabled":
            return
        threading.Thread(target=self._start_and_warm, daemon=True).start()

    def _start_and_warm(self):
        try:
            server_log("local-llm", "startup.begin", model=self.config.get("model"), apiBaseUrl=self.config.get("apiBaseUrl"))
            if not self._service_available():
                server_log("local-llm", "runtime.start", command=self.config.get("serveCommand", ["ollama", "serve"]))
                self.process = subprocess.Popen(
                    self.config.get("serveCommand", ["ollama", "serve"]),
                )
            deadline = time.time() + int(self.config.get("startupTimeoutSeconds", 180))
            while time.time() < deadline and not self._service_available():
                time.sleep(0.5)
            if not self._service_available():
                raise RuntimeError("Local model service did not become available in time.")
            with self.lock:
                self.status = "ready"
                self.error = None
            # Do not block agent availability on model generation. CPU-only models
            # may take minutes to answer even a warm-up prompt; the first real
            # request is logged and carries the configured request timeout.
            server_log("local-llm", "startup.ready", model=self.config.get("model"), warmup="deferred")
        except Exception as error:
            with self.lock:
                self.status = "error"
                self.error = str(error)
            server_log("local-llm", "startup.error", error=str(error))

    def _service_available(self):
        try:
            with urllib_request.urlopen(f"{self.config['apiBaseUrl'].rstrip('/')}/api/tags", timeout=2):
                return True
        except (OSError, urllib_error.URLError):
            return False

    def generate(self, prompt, keep_alive=None, options=None, response_format=None):
        request_id = str(uuid4())[:8]
        started = time.monotonic()
        server_log(
            "local-llm", "request.begin", requestId=request_id, model=self.config.get("model"),
            promptCharacters=len(prompt), promptPreview=prompt[:240].replace("\n", " "),
        )
        request_payload = {
            "model": self.config["model"],
            "prompt": prompt,
            "stream": False,
            "options": {**self.config.get("options", {}), **(options or {})},
            "think": bool(self.config.get("think", False)),
        }
        if keep_alive is not None:
            request_payload["keep_alive"] = keep_alive
        if response_format is not None:
            request_payload["format"] = response_format
        request = urllib_request.Request(
            f"{self.config['apiBaseUrl'].rstrip('/')}/api/generate",
            data=json.dumps(request_payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib_request.urlopen(request, timeout=int(self.config.get("requestTimeoutSeconds", 300))) as response:
                result = json.loads(response.read().decode("utf-8"))
            server_log(
                "local-llm", "request.complete", requestId=request_id,
                durationMs=round((time.monotonic() - started) * 1000),
                inputTokens=int(result.get("prompt_eval_count") or 0), outputTokens=int(result.get("eval_count") or 0),
                responseCharacters=len(str(result.get("response", ""))),
                responsePreview=str(result.get("response", ""))[:320].replace("\n", " "),
            )
            return result
        except Exception as error:
            server_log("local-llm", "request.error", requestId=request_id, durationMs=round((time.monotonic() - started) * 1000), error=str(error))
            raise

    def snapshot(self):
        with self.lock:
            return {
                "status": self.status,
                "ready": self.status == "ready",
                "model": self.config.get("model"),
                "error": self.error,
            }

    def stop(self):
        if self.process and self.process.poll() is None:
            self.process.terminate()


SUBAGENT = LocalSubagentRuntime(CONFIG.get("subagent", {}))
atexit.register(SUBAGENT.stop)


def request_chat_completion(history, model=None, json_response=False):
    llm_config = CONFIG.get("llm", {})
    selected_model = model or llm_config.get("defaultModel")
    configured_models = {entry.get("id") for entry in llm_config.get("models", [])}
    if not selected_model:
        raise RuntimeError("No default LLM model is configured in backend/config.json.")
    if configured_models and selected_model not in configured_models:
        raise ValueError("The selected model is not available in the LLM configuration.")

    api_key = os.environ.get("GEMINI_API_KEY") or llm_config.get("apiKey", "")
    if not api_key:
        raise RuntimeError("Missing Gemini API key in backend/config.json.")

    prompt = "\n".join(
        f"{message['role']}: {message['content']}" for message in history
    ) or "You are a helpful assistant."
    api_base_url = str(llm_config.get("apiBaseUrl", "")).rstrip("/")
    if not api_base_url:
        raise RuntimeError("Missing LLM apiBaseUrl in backend/config.json.")
    url = f"{api_base_url}/models/{selected_model}:generateContent?key={api_key}"
    request_body = {"contents": [{"role": "user", "parts": [{"text": prompt}]}]}
    if json_response:
        request_body["generationConfig"] = {"responseMimeType": "application/json"}
    body = json.dumps(request_body).encode("utf-8")
    outgoing = urllib_request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )

    try:
        with urllib_request.urlopen(outgoing, timeout=90) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except urllib_error.HTTPError as http_error:
        try:
            payload = json.loads(http_error.read().decode("utf-8"))
            message = payload.get("error", {}).get("message")
        except (json.JSONDecodeError, UnicodeDecodeError):
            message = None
        raise RuntimeError(message or "Google Gemini request failed.") from http_error
    except urllib_error.URLError as network_error:
        raise RuntimeError("Could not reach the Google Gemini API.") from network_error

    candidates = payload.get("candidates") or []
    parts = candidates[0].get("content", {}).get("parts", []) if candidates else []
    reply = "".join(str(part.get("text", "")) for part in parts).strip()
    usage = payload.get("usageMetadata") or {}
    return {
        "reply": reply or "No response",
        "usage": {
            "inputTokens": int(usage.get("promptTokenCount") or 0),
            "cachedInputTokens": int(usage.get("cachedContentTokenCount") or 0),
            "outputTokens": int(usage.get("candidatesTokenCount") or 0),
        },
    }


def project_slug(name):
    slug = "".join(
        character.lower() if character.isalnum() else "-"
        for character in name.strip()
    )
    slug = "-".join(part for part in slug.split("-") if part)

    if not slug:
        raise ValueError("Project name must contain at least one letter or number.")

    return slug[:80]


def conversation_dir(conversation_id):
    safe_id = project_slug(conversation_id)
    directory = (CONVERSATIONS_PATH / safe_id).resolve()
    if CONVERSATIONS_PATH.resolve() not in directory.parents:
        raise ValueError("Conversation path is outside the configured workspace.")
    return directory


def initialize_conversation(directory, conversation_id, name, model=None):
    directory.mkdir(parents=True, exist_ok=False)
    (directory / "messages").mkdir()
    write_json_file(
        directory / "conversation.json",
        {
            "id": conversation_id,
            "name": name,
            "repositoryPath": CONFIG.get("defaultRepositoryPath"),
            "createdAt": current_timestamp(),
        },
    )
    write_json_file(
        directory / "state.json",
        {
            "focusedMessageId": None,
            "currentPath": [],
            "model": model,
            "flow": "horizontal",
            "statistics": empty_token_usage(),
            "scrollPosition": {"left": 0, "top": 0},
            "zoom": 1,
            "updatedAt": current_timestamp(),
        },
    )


def read_conversation(directory, include_graph=False):
    metadata_path = directory / "conversation.json"
    if not metadata_path.exists():
        return None
    metadata = read_json_file(metadata_path, {})
    messages_dir = directory / "messages"
    messages_dir.mkdir(exist_ok=True)
    messages = []
    for path in sorted(messages_dir.glob("*.json")):
        message = read_json_file(path, None)
        if isinstance(message, dict):
            messages.append(message)
    messages.sort(key=lambda message: (message.get("createdAt", 0), message.get("id", "")))
    summary = {
        "id": metadata.get("id", directory.name),
        "name": metadata.get("name", directory.name),
        "repositoryPath": metadata.get("repositoryPath") or CONFIG.get("defaultRepositoryPath"),
        "messageCount": len(messages),
        "updatedAt": read_json_file(directory / "state.json", {}).get("updatedAt"),
    }
    if not include_graph:
        return summary
    links = [
        {
            "id": f"{message.get('parentMessageId')}--{message.get('id')}",
            "source": message.get("parentMessageId"),
            "target": message.get("id"),
            "relation": "previous_message",
        }
        for message in messages
        if message.get("parentMessageId")
    ]
    return {
        "conversation": summary,
        "messages": messages,
        "links": links,
        "state": read_json_file(directory / "state.json", {}),
    }


def list_conversations():
    conversations = []
    for directory in sorted(CONVERSATIONS_PATH.iterdir()):
        if directory.is_dir():
            conversation = read_conversation(directory)
            if conversation:
                conversations.append(conversation)
    return conversations


def set_conversation_repository(directory, repository_path):
    metadata_path = directory / "conversation.json"
    metadata = read_json_file(metadata_path, None)
    if not isinstance(metadata, dict):
        raise ValueError("Conversation not found.")
    candidate = Path(str(repository_path or "")).expanduser()
    if not candidate.is_absolute():
        candidate = BACKEND_DIR.parent / candidate
    candidate = candidate.resolve()
    if not candidate.exists() or not candidate.is_dir():
        raise ValueError("Repository path must reference an existing local directory.")
    metadata["repositoryPath"] = str(candidate)
    metadata["updatedAt"] = current_timestamp()
    write_json_file(metadata_path, metadata)
    return read_conversation(directory)


def save_conversation_message(directory, payload):
    message_id = str(payload.get("id", "")).strip()
    role = payload.get("role")
    content = str(payload.get("content", "")).strip()
    parent_id = payload.get("parentMessageId")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", message_id) or role not in {"user", "assistant", "summary"} or not content:
        raise ValueError("Message requires id, user/assistant/summary role, and content.")
    if parent_id is not None:
        parent_id = str(parent_id).strip()
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", parent_id):
            raise ValueError("Parent message id is invalid.")
        if not (directory / "messages" / f"{parent_id}.json").exists():
            raise ValueError("Parent message does not exist in this conversation.")
    usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else empty_token_usage()
    message = {
        "id": message_id,
        "parentMessageId": parent_id,
        "role": role,
        "content": content,
        "createdAt": payload.get("createdAt") or current_timestamp(),
        "model": payload.get("model"),
        "usage": {
            "inputTokens": int(usage.get("inputTokens") or 0),
            "cachedInputTokens": int(usage.get("cachedInputTokens") or 0),
            "outputTokens": int(usage.get("outputTokens") or 0),
        },
        "statistics": payload.get("statistics") if isinstance(payload.get("statistics"), dict) else {},
        "synthetic": bool(payload.get("synthetic", role == "summary")),
        "summaryOf": payload.get("summaryOf") if isinstance(payload.get("summaryOf"), dict) else None,
    }
    write_json_file(directory / "messages" / f"{message_id}.json", message)
    return message


def change_conversation_message_parent(directory, message_id, parent_id):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", str(message_id)):
        raise ValueError("Message id is invalid.")
    message_path = directory / "messages" / f"{message_id}.json"
    message = read_json_file(message_path, None)
    if not isinstance(message, dict):
        raise ValueError("Message not found.")
    if not isinstance(parent_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", parent_id):
        raise ValueError("New parent message id is invalid.")
    if not (directory / "messages" / f"{parent_id}.json").exists():
        raise ValueError("New parent message does not exist.")
    if parent_id == message_id:
        raise ValueError("A message cannot be its own parent.")
    ancestor_id = parent_id
    visited = set()
    while ancestor_id and ancestor_id not in visited:
        if ancestor_id == message_id:
            raise ValueError("Relinking would create a message cycle.")
        visited.add(ancestor_id)
        ancestor = read_json_file(directory / "messages" / f"{ancestor_id}.json", {})
        ancestor_id = ancestor.get("parentMessageId")
    message["parentMessageId"] = parent_id
    message.setdefault("statistics", {})["relinkedAt"] = current_timestamp()
    write_json_file(message_path, message)
    return message


def save_conversation_state(directory, payload):
    messages_by_id = {}
    for path in (directory / "messages").glob("*.json"):
        message = read_json_file(path, None)
        if isinstance(message, dict):
            messages_by_id[path.stem] = message
    message_ids = set(messages_by_id)
    focused_id = payload.get("focusedMessageId")
    if focused_id is not None and focused_id not in message_ids:
        raise ValueError("Focused message does not exist in this conversation.")
    current_path = payload.get("currentPath", [])
    if not isinstance(current_path, list) or any(item not in message_ids for item in current_path):
        raise ValueError("Current path contains an unknown message.")
    expected_path = []
    current_id = focused_id
    visited = set()
    while current_id and current_id not in visited:
        visited.add(current_id)
        expected_path.insert(0, current_id)
        current_id = messages_by_id[current_id].get("parentMessageId")
    if current_path != expected_path:
        raise ValueError("Current path does not match the focused message ancestry.")
    state = {
        "focusedMessageId": focused_id,
        "currentPath": current_path,
        "model": payload.get("model"),
        "flow": payload.get("flow") if payload.get("flow") in {"horizontal", "vertical"} else "horizontal",
        "statistics": payload.get("statistics") if isinstance(payload.get("statistics"), dict) else empty_token_usage(),
        "scrollPosition": payload.get("scrollPosition") if isinstance(payload.get("scrollPosition"), dict) else {"left": 0, "top": 0},
        "zoom": min(2.5, max(0.35, float(payload.get("zoom") or 1))),
        "updatedAt": current_timestamp(),
    }
    write_json_file(directory / "state.json", state)
    return state


def write_json_file(path, payload):
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def current_timestamp():
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat()


def empty_token_usage():
    return {"inputTokens": 0, "cachedInputTokens": 0, "outputTokens": 0}


def load_profile(profile_id=None):
    selected_id = project_slug(profile_id or CONFIG["selectedProfile"])
    profile_path = PROFILES_PATH / selected_id / "profile.json"
    profile = read_json_file(profile_path, None)
    if not isinstance(profile, dict):
        raise ValueError(f"Profile '{selected_id}' was not found.")
    profile["id"] = selected_id
    profile["agents"] = []
    agents_path = PROFILES_PATH / selected_id / "agents"
    if agents_path.exists():
        for agent_path in sorted(agents_path.glob("*/agent.json")):
            agent = read_json_file(agent_path, None)
            if isinstance(agent, dict):
                profile["agents"].append(agent)
    return profile


def knowledge_paths(directory, profile_id):
    safe_profile = project_slug(profile_id)
    notes_path = directory / "notes" / safe_profile
    connections_path = directory / "note-connections" / safe_profile
    notes_path.mkdir(parents=True, exist_ok=True)
    connections_path.mkdir(parents=True, exist_ok=True)
    return notes_path, connections_path


def read_profile_knowledge(directory, profile_id):
    profile = load_profile(profile_id)
    notes_path, connections_path = knowledge_paths(directory, profile["id"])
    notes = [item for item in (read_json_file(path, None) for path in sorted(notes_path.glob("*.json"))) if isinstance(item, dict)]
    connections = [item for item in (read_json_file(path, None) for path in sorted(connections_path.glob("*.json"))) if isinstance(item, dict)]
    return {"profile": profile, "notes": notes, "connections": connections}


def subagent_catalog():
    catalog = [
        {
            "id": "local-summarizer",
            "displayName": "Local conversation summarizer",
            "description": "Summarizes selected messages and related knowledge notes with the configured local model.",
            "acceptedEntityKinds": ["message", "note"],
            "producedEntityKinds": ["message"],
            "enabled": CONFIG.get("subagent", {}).get("enabled", True),
            "requiresSelection": True,
            "requiresRepository": False,
            "deterministic": False,
        }
    ]
    for agent in load_profile().get("agents", []):
        task = agent.get("task")
        catalog.append({
            "id": agent.get("id"),
            "displayName": agent.get("displayName", agent.get("id")),
            "description": agent.get("description", "Profile-scoped knowledge subagent."),
            "acceptedEntityKinds": agent.get("acceptedEntityKinds", []),
            "producedEntityKinds": agent.get("producedEntityKinds", ["note", "connection"]),
            "enabled": bool(agent.get("enabled", False)),
            "requiresSelection": bool(agent.get("requiresSelection", task not in {"scan_repository_structure", "analyze_behavioral_flow"})),
            "requiresRepository": bool(agent.get("requiresRepository", task in {"scan_repository_structure", "analyze_behavioral_flow"})),
            "deterministic": bool(agent.get("deterministic", False)),
            "options": agent.get("options", {}),
        })
    return catalog


REPOSITORY_EXCLUDED_DIRECTORIES = {
    ".git", ".hg", ".svn", "node_modules", "vendor", ".venv", "venv", "env",
    "__pycache__", "dist", "build", "out", "target", "coverage", ".next", ".nuxt",
    ".cache", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".agents", ".codex", "workspace",
}
REPOSITORY_EXCLUDED_SUFFIXES = {
    ".pyc", ".pyo", ".class", ".o", ".obj", ".so", ".dll", ".dylib", ".exe",
    ".wasm", ".map",
}
SOURCE_SUFFIXES = {".py", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".java", ".cs", ".c", ".cc", ".cpp", ".h", ".hpp", ".go", ".rs", ".rb", ".php"}


def stable_repository_id(kind, *parts):
    digest = hashlib.sha1("\0".join(str(part) for part in parts).encode("utf-8")).hexdigest()[:24]
    return f"repo-{kind}-{digest}"


def python_source_symbols(source):
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError):
        return []
    symbols = []

    class Visitor(ast.NodeVisitor):
        def __init__(self):
            self.scope = []

        def add(self, kind, name, node):
            parent = ".".join(item[1] for item in self.scope) or None
            qualified = ".".join([*(item[1] for item in self.scope), name])
            symbols.append({"kind": kind, "name": name, "qualifiedName": qualified, "parent": parent, "line": getattr(node, "lineno", 1)})

        def visit_ClassDef(self, node):
            self.add("class", node.name, node)
            self.scope.append(("class", node.name))
            self.generic_visit(node)
            self.scope.pop()

        def visit_FunctionDef(self, node):
            self.add("method" if self.scope and self.scope[-1][0] == "class" else "function", node.name, node)
            self.scope.append(("function", node.name))
            arguments = [*getattr(node.args, "posonlyargs", []), *node.args.args, *node.args.kwonlyargs]
            if node.args.vararg:
                arguments.append(node.args.vararg)
            if node.args.kwarg:
                arguments.append(node.args.kwarg)
            seen_arguments = set()
            for argument in arguments:
                if argument.arg not in seen_arguments:
                    seen_arguments.add(argument.arg)
                    self.add("parameter", argument.arg, argument)
            self.generic_visit(node)
            self.scope.pop()

        visit_AsyncFunctionDef = visit_FunctionDef

        def visit_Assign(self, node):
            for target in node.targets:
                for name in assignment_names(target):
                    self.add("variable", name, node)
            self.generic_visit(node.value)

        def visit_AnnAssign(self, node):
            for name in assignment_names(node.target):
                self.add("variable", name, node)
            if node.value:
                self.generic_visit(node.value)

        def visit_For(self, node):
            for name in assignment_names(node.target):
                self.add("variable", name, node)
            self.generic_visit(node)

        visit_AsyncFor = visit_For

        def visit_With(self, node):
            for item in node.items:
                if item.optional_vars:
                    for name in assignment_names(item.optional_vars):
                        self.add("variable", name, item.optional_vars)
            self.generic_visit(node)

        visit_AsyncWith = visit_With

        def visit_NamedExpr(self, node):
            for name in assignment_names(node.target):
                self.add("variable", name, node)
            self.generic_visit(node.value)

    def assignment_names(node):
        if isinstance(node, ast.Name):
            return [node.id]
        if isinstance(node, (ast.Tuple, ast.List)):
            return [name for item in node.elts for name in assignment_names(item)]
        if isinstance(node, ast.Attribute):
            parts = []
            current = node
            while isinstance(current, ast.Attribute):
                parts.insert(0, current.attr)
                current = current.value
            if isinstance(current, ast.Name):
                parts.insert(0, current.id)
                return [".".join(parts)]
        return []

    Visitor().visit(tree)
    return symbols


def regex_source_symbols(source):
    declaration_patterns = [
        ("class", re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)")),
        ("interface", re.compile(r"^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)")),
        ("type", re.compile(r"^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=")),
        ("enum", re.compile(r"^\s*(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)")),
        ("function", re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)")),
    ]
    variable_pattern = re.compile(r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)")
    arrow_pattern = re.compile(r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>")
    method_pattern = re.compile(r"^\s*(?:(?:public|private|protected|static|readonly|abstract|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*(?::[^={]+)?[={;]")
    symbols = []
    scopes = []
    brace_depth = 0

    def add_symbol(kind, name, line_number, parent, parameters=None):
        qualified = f"{parent}.{name}" if parent else name
        symbols.append({"kind": kind, "name": name, "qualifiedName": qualified, "parent": parent, "line": line_number})
        for parameter in parameters or []:
            parameter_name = re.sub(r"[?].*$|:.*$|=.*$", "", parameter.strip()).strip()
            parameter_name = parameter_name.removeprefix("...").strip()
            if re.fullmatch(r"[A-Za-z_$][\w$]*", parameter_name):
                symbols.append({"kind": "parameter", "name": parameter_name, "qualifiedName": f"{qualified}.{parameter_name}", "parent": qualified, "line": line_number})
        return qualified

    for line_number, line in enumerate(source.splitlines(), 1):
        while scopes and scopes[-1]["depth"] > brace_depth:
            scopes.pop()
        parent = scopes[-1]["qualifiedName"] if scopes else None
        declared_scope = None
        arrow_match = arrow_pattern.search(line)
        if arrow_match:
            declared_scope = ("function", arrow_match.group(1), arrow_match.group(2).split(","))
        elif scopes and scopes[-1]["kind"] in {"class", "interface"}:
            method_match = method_pattern.search(line)
            if method_match and method_match.group(1) not in {"if", "for", "while", "switch", "catch"}:
                declared_scope = ("method", method_match.group(1), method_match.group(2).split(","))
        if not declared_scope:
            for kind, pattern in declaration_patterns:
                match = pattern.search(line)
                if match:
                    parameters = match.group(2).split(",") if kind == "function" and match.lastindex and match.lastindex >= 2 else []
                    declared_scope = (kind, match.group(1), parameters)
                    break

        declared_qualified = None
        if declared_scope:
            kind, name, parameters = declared_scope
            declared_qualified = add_symbol(kind, name, line_number, parent, parameters)
        else:
            variable_match = variable_pattern.search(line)
            if variable_match:
                add_symbol("variable", variable_match.group(1), line_number, parent)

        opens = line.count("{")
        closes = line.count("}")
        next_depth = max(0, brace_depth + opens - closes)
        if declared_qualified and opens > closes and declared_scope[0] in {"class", "interface", "function", "method"}:
            scopes.append({"qualifiedName": declared_qualified, "kind": declared_scope[0], "depth": next_depth})
        brace_depth = next_depth
    return symbols


def source_symbols(path):
    if path.suffix.lower() not in SOURCE_SUFFIXES or path.stat().st_size > 2_000_000:
        return []
    try:
        source = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return []
    return python_source_symbols(source) if path.suffix.lower() == ".py" else regex_source_symbols(source)


def scan_repository_structure(directory, profile_id):
    conversation = read_conversation(directory)
    repository_path = Path(str(conversation.get("repositoryPath") or "")).resolve()
    if not repository_path.exists() or not repository_path.is_dir():
        raise ValueError("Choose an existing repository before running the repository scanner.")
    profile = load_profile(profile_id)
    required_categories = {"filesystem", "codeStructure"}
    required_relations = {"contains", "defines"}
    if not required_categories.issubset({item.get("id") for item in profile.get("categories", [])}) or not required_relations.issubset({item.get("id") for item in profile.get("relations", [])}):
        raise ValueError("The selected profile does not define repository scanner categories and relations.")

    notes = {}
    connections = {}
    filesystem_ids = {}

    def add_note(note_id, category_id, title, content, metadata):
        notes[note_id] = {
            "id": note_id, "profileId": profile["id"], "categoryId": category_id,
            "title": title, "content": content, "messageIds": [],
            "source": {"kind": "agent", "agentId": "repository-scanner", "model": None},
            "confidence": 1, "metadata": {**metadata, "repositoryPath": str(repository_path), "deterministic": True},
        }

    def add_connection(relation_id, source_id, target_id):
        connection_id = stable_repository_id("connection", relation_id, source_id, target_id)
        connections[connection_id] = {
            "id": connection_id, "profileId": profile["id"], "relationId": relation_id,
            "source": {"kind": "note", "id": source_id}, "target": {"kind": "note", "id": target_id},
            "directed": True, "sourceInfo": {"kind": "agent", "agentId": "repository-scanner"},
            "metadata": {"repositoryPath": str(repository_path), "deterministic": True},
        }

    root_id = stable_repository_id("fs", ".")
    filesystem_ids["."] = root_id
    add_note(root_id, "filesystem", repository_path.name, "Repository root: .", {"entityType": "folder", "relativePath": "."})

    for current_root, dir_names, file_names in os.walk(repository_path, topdown=True, followlinks=False):
        current_path = Path(current_root)
        dir_names[:] = sorted(name for name in dir_names if name.lower() not in REPOSITORY_EXCLUDED_DIRECTORIES)
        relative_root = current_path.relative_to(repository_path).as_posix() or "."
        parent_id = filesystem_ids.get(relative_root)
        if parent_id is None:
            parent_id = stable_repository_id("fs", relative_root)
            filesystem_ids[relative_root] = parent_id
            add_note(parent_id, "filesystem", current_path.name, f"Folder: {relative_root}", {"entityType": "folder", "relativePath": relative_root})

        for directory_name in dir_names:
            relative_path = (current_path / directory_name).relative_to(repository_path).as_posix()
            entity_id = stable_repository_id("fs", relative_path)
            filesystem_ids[relative_path] = entity_id
            add_note(entity_id, "filesystem", directory_name, f"Folder: {relative_path}", {"entityType": "folder", "relativePath": relative_path})
            add_connection("contains", parent_id, entity_id)

        for file_name in sorted(file_names):
            file_path = current_path / file_name
            lower_name = file_name.lower()
            if file_path.suffix.lower() in REPOSITORY_EXCLUDED_SUFFIXES or lower_name.endswith((".min.js", ".min.css")):
                continue
            relative_path = file_path.relative_to(repository_path).as_posix()
            file_id = stable_repository_id("fs", relative_path)
            filesystem_ids[relative_path] = file_id
            try:
                size = file_path.stat().st_size
            except OSError:
                size = 0
            add_note(file_id, "filesystem", file_name, f"File: {relative_path}", {"entityType": "file", "relativePath": relative_path, "sizeBytes": size, "extension": file_path.suffix.lower()})
            add_connection("contains", parent_id, file_id)

            symbols = source_symbols(file_path)
            if file_path.suffix.lower() not in SOURCE_SUFFIXES:
                continue
            script_id = stable_repository_id("code", relative_path, "script")
            add_note(script_id, "codeStructure", file_name, f"Script scope for {relative_path}", {
                "entityType": "codeScope", "symbolKind": "script", "name": file_name,
                "qualifiedName": relative_path, "scopeQualifiedName": None,
                "relativePath": relative_path, "line": 1,
            })
            add_connection("defines", file_id, script_id)

            file_symbol_ids = {}
            symbol_entities = []
            for symbol in symbols:
                symbol_key = (symbol["qualifiedName"], symbol["kind"], symbol["line"])
                symbol_id = stable_repository_id("code", relative_path, *symbol_key)
                file_symbol_ids.setdefault(symbol["qualifiedName"], symbol_id)
                symbol_entities.append((symbol, symbol_id))
                add_note(symbol_id, "codeStructure", symbol["name"], f"{symbol['kind'].replace('_', ' ').title()} {symbol['qualifiedName']} in {relative_path}:{symbol['line']}", {
                    "entityType": "codeSymbol", "symbolKind": symbol["kind"], "name": symbol["name"],
                    "qualifiedName": symbol["qualifiedName"], "scopeQualifiedName": symbol.get("parent") or relative_path,
                    "relativePath": relative_path, "line": symbol["line"],
                })
            for symbol, symbol_id in symbol_entities:
                parent_symbol_id = file_symbol_ids.get(symbol.get("parent")) or script_id
                notes[symbol_id]["metadata"]["scopeId"] = parent_symbol_id
                add_connection("contains", parent_symbol_id, symbol_id)

    notes_path, connections_path = knowledge_paths(directory, profile["id"])
    scan_time = current_timestamp()
    for note in notes.values():
        existing = read_json_file(notes_path / f"{note['id']}.json", {})
        write_json_file(notes_path / f"{note['id']}.json", {
            **note,
            "createdAt": existing.get("createdAt", scan_time),
            "updatedAt": scan_time,
        })
    stale_note_ids = set()
    for path in notes_path.glob("*.json"):
        existing = read_json_file(path, {})
        if existing.get("source", {}).get("agentId") == "repository-scanner" and path.stem not in notes:
            stale_note_ids.add(path.stem)
            path.unlink()
    for connection in connections.values():
        existing = read_json_file(connections_path / f"{connection['id']}.json", {})
        write_json_file(connections_path / f"{connection['id']}.json", {
            **connection,
            "createdAt": existing.get("createdAt", scan_time),
            "updatedAt": scan_time,
        })
    for path in connections_path.glob("*.json"):
        existing = read_json_file(path, {})
        scanner_owned = existing.get("sourceInfo", {}).get("agentId") == "repository-scanner"
        references_stale = existing.get("source", {}).get("id") in stale_note_ids or existing.get("target", {}).get("id") in stale_note_ids
        if (scanner_owned and path.stem not in connections) or references_stale:
            path.unlink()

    filesystem_count = sum(note["categoryId"] == "filesystem" for note in notes.values())
    code_count = sum(note["categoryId"] == "codeStructure" for note in notes.values())
    return {
        "agentId": "repository-scanner",
        "repositoryPath": str(repository_path),
        "resolvedSelection": [],
        "producedEntities": [
            *({"kind": "note", "entity": {"id": note_id}} for note_id in notes),
            *({"kind": "connection", "entity": {"id": connection_id}} for connection_id in connections),
        ],
        "statistics": {"filesystemEntities": filesystem_count, "codeStructureEntities": code_count, "connections": len(connections), "removedEntities": len(stale_note_ids)},
        "usage": empty_token_usage(),
    }


def analyze_behavior_flow_pilot(directory, profile_id):
    profile = load_profile(profile_id)
    required_categories = {"behaviorFlow", "dataState", "assurance", "strategy"}
    required_relations = {
        "contains", "starts", "next", "branches_to", "produces", "transforms",
        "persists", "renders", "implements", "governed_by", "supported_by",
        "summarizes", "detaches", "requires_evidence",
    }
    category_ids = {item.get("id") for item in profile.get("categories", [])}
    relation_by_id = {item.get("id"): item for item in profile.get("relations", [])}
    if not required_categories.issubset(category_ids) or not required_relations.issubset(relation_by_id):
        raise ValueError("The selected profile does not define the behavioral-flow pilot schema.")

    # Refresh implementation and product-context evidence before building the derived graph.
    scan_repository_structure(directory, profile["id"])
    conversation = read_conversation(directory)
    repository_path = Path(str(conversation.get("repositoryPath") or "")).resolve()
    knowledge = read_profile_knowledge(directory, profile["id"])
    existing_notes = {note["id"]: note for note in knowledge.get("notes", [])}
    code_notes = [note for note in existing_notes.values() if note.get("categoryId") == "codeStructure"]
    filesystem_notes = [note for note in existing_notes.values() if note.get("categoryId") == "filesystem"]
    notes = {}
    connections = {}
    agent_id = "behavior-flow-pilot"

    def entity_id(key):
        return stable_repository_id("behavior", "chat-summary-relink", key)

    def add_note(key, category_id, title, content, entity_type, **metadata):
        note_id = entity_id(key)
        notes[note_id] = {
            "id": note_id,
            "profileId": profile["id"],
            "categoryId": category_id,
            "title": title,
            "content": content,
            "messageIds": [],
            "source": {"kind": "agent", "agentId": agent_id, "model": None},
            "confidence": metadata.pop("confidence", 1),
            "metadata": {
                "entityType": entity_type,
                "featureKey": "chat-summary-relink",
                "deterministic": True,
                "repositoryPath": str(repository_path),
                **metadata,
            },
        }
        return note_id

    def add_connection(relation_id, source_id, target_id, **metadata):
        connection_id = stable_repository_id("behavior-connection", relation_id, source_id, target_id)
        connections[connection_id] = {
            "id": connection_id,
            "profileId": profile["id"],
            "relationId": relation_id,
            "source": {"kind": "note", "id": source_id},
            "target": {"kind": "note", "id": target_id},
            "directed": bool(relation_by_id[relation_id].get("directed", True)),
            "sourceInfo": {"kind": "agent", "agentId": agent_id},
            "metadata": {"deterministic": True, "featureKey": "chat-summary-relink", **metadata},
        }

    feature = add_note(
        "feature", "behaviorFlow", "Summarize and rebase a conversation",
        "Preserve the first three user/LLM exchanges while replacing their context on a second path with a summary followed by the detached fourth exchange.",
        "feature", status="pilot",
    )
    use_case = add_note(
        "use-case", "behaviorFlow", "Summarize three exchanges and continue the fourth",
        "Given M1→R1→M2→R2→M3→R3→M4→R4, summarize the first six entities, preserve that original branch, and relink M4→R4 after the summary.",
        "useCase", actor="user",
    )
    scenario = add_note("scenario-success", "behaviorFlow", "Successful summary and relink", "The primary successful end-to-end scenario.", "scenario", scenarioKind="success")
    step_specs = [
        ("step-existing-chain", "Start with four complete chat exchanges", "The persisted parent path is M1→R1→M2→R2→M3→R3→M4→R4."),
        ("step-select-range", "Select the first three exchanges", "Select M1 through R3 as one contiguous ancestry range."),
        ("step-request-summary", "Request a local summary", "Send the selected six entities to the configured local summarization model."),
        ("step-create-summary", "Create the summary root", "Create S123 with the parent that preceded M1; because M1 is the root in this pilot, S123 is also a root."),
        ("step-detach-fourth", "Detach M4 from R3", "Remove the original R3→M4 parent relation without copying M4 or R4."),
        ("step-relink-fourth", "Relink M4 after S123", "Set M4.parentMessageId to S123 while retaining R4.parentMessageId=M4."),
        ("step-persist", "Persist messages, parents, and graph state", "Save the summary, changed M4 parent, summary provenance, current path, focus, token usage, and statistics."),
        ("step-render", "Render both conversation paths", "Show the preserved M1→R1→M2→R2→M3→R3 path and the S123→M4→R4 path."),
    ]
    steps = [add_note(key, "behaviorFlow", title, content, "actionStep", sequence=index + 1) for index, (key, title, content) in enumerate(step_specs)]
    original_outcome = add_note("outcome-original", "behaviorFlow", "Original three-exchange path remains", "M1→R1→M2→R2→M3→R3 remains intact and terminates at R3.", "outcome", outcomeKind="success")
    summary_outcome = add_note("outcome-summary", "behaviorFlow", "Summarized continuation path is available", "S123→M4→R4 is a second root path, with M4 moved rather than copied.", "outcome", outcomeKind="success")

    full_chain = add_note("data-full-chain", "dataState", "Original eight-entity message chain", "M1, R1, M2, R2, M3, R3, M4, and R4 with their original parent relationships.", "dataObject", dataKind="conversationPath")
    selected_range = add_note("data-selected-range", "dataState", "Selected summary range", "The ordered six-entity range M1→R1→M2→R2→M3→R3.", "dataObject", dataKind="messageRange")
    summary_data = add_note("data-summary", "dataState", "Summary S123", "A synthetic summary carrying provenance for the selected range.", "dataObject", dataKind="summaryMessage")
    parent_graph = add_note("data-parent-graph", "dataState", "Rebased parent graph", "Parent relationships after detaching M4 from R3 and attaching it to S123.", "state", dataKind="conversationGraph")
    persisted_files = add_note("data-persistence", "dataState", "Persisted conversation files", "Per-message JSON files plus conversation state containing focus, current path, usage, and graph statistics.", "dataStore", dataKind="filesystem")

    requirement = add_note("requirement-preserve", "strategy", "Preserve the first three exchanges", "The original path through R3 must remain intact after summarization.", "requirement", provenance="codexConversation")
    decision = add_note("decision-move-m4", "strategy", "Move M4 rather than copy it", "M4 is detached from R3 and becomes a child of S123; R4 remains a child of M4.", "decision", provenance="codexConversation")
    test_decision = add_note("decision-isolated-test", "strategy", "Validate in an isolated environment", "Runtime validation is approved only with temporary conversation storage and a mocked LLM response.", "decision", provenance="codexConversation")
    runtime_gap = add_note(
        "gap-runtime-trace", "assurance", "Runtime trace has not yet been attached",
        "The static feature graph is defined, but an isolated execution trace must still prove the HTTP calls, filesystem writes, parent changes, and rendered paths.",
        "missingInformation", confidence=1, status="needsEvidence", severity="medium",
    )

    add_connection("contains", feature, use_case)
    add_connection("contains", use_case, scenario)
    for item in [*steps, original_outcome, summary_outcome]:
        add_connection("contains", scenario, item)
    add_connection("starts", scenario, steps[0])
    for source, target in zip(steps, steps[1:]):
        add_connection("next", source, target)
    add_connection("branches_to", steps[-1], original_outcome, branch="preserved")
    add_connection("branches_to", steps[-1], summary_outcome, branch="summarized")
    add_connection("produces", steps[0], full_chain)
    add_connection("produces", steps[1], selected_range)
    add_connection("transforms", selected_range, summary_data)
    add_connection("produces", steps[2], summary_data)
    add_connection("summarizes", summary_data, selected_range)
    add_connection("detaches", steps[4], parent_graph, removedParent="R3", child="M4")
    add_connection("produces", steps[5], parent_graph, newParent="S123", child="M4")
    add_connection("persists", steps[6], persisted_files)
    add_connection("renders", steps[7], original_outcome)
    add_connection("renders", steps[7], summary_outcome)
    add_connection("governed_by", feature, requirement)
    add_connection("governed_by", steps[4], decision)
    add_connection("governed_by", feature, test_decision)
    add_connection("requires_evidence", feature, runtime_gap)

    code_bindings = {
        "runSummaryAgent": [steps[1], steps[2], steps[3]],
        "relinkSummaryContinuation": [steps[4], steps[5]],
        "saveConversationMessage": [steps[3], steps[6]],
        "saveConversationState": [steps[6]],
        "renderConversationGraph": [steps[7]],
        "save_conversation_message": [steps[6]],
    }
    for name, targets in code_bindings.items():
        candidates = [note for note in code_notes if note.get("metadata", {}).get("name") == name]
        for code_note in candidates:
            for target in targets:
                add_connection("implements", code_note["id"], target, evidenceKind="static", confidence=1)

    context_sources = [
        note for note in filesystem_notes
        if str(note.get("metadata", {}).get("relativePath", "")).startswith(".agent/context/codex/")
        and str(note.get("metadata", {}).get("relativePath", "")).endswith(".md")
    ]
    for source_note in context_sources:
        for target in [requirement, decision, test_decision]:
            add_connection("supported_by", target, source_note["id"], evidenceKind="exportedConversation")

    notes_path, connections_path = knowledge_paths(directory, profile["id"])
    now = current_timestamp()
    for note in notes.values():
        existing = read_json_file(notes_path / f"{note['id']}.json", {})
        write_json_file(notes_path / f"{note['id']}.json", {**note, "createdAt": existing.get("createdAt", now), "updatedAt": now})
    stale_note_ids = set()
    for path_item in notes_path.glob("*.json"):
        existing = read_json_file(path_item, {})
        if existing.get("source", {}).get("agentId") == agent_id and path_item.stem not in notes:
            stale_note_ids.add(path_item.stem)
            path_item.unlink()
    for connection in connections.values():
        existing = read_json_file(connections_path / f"{connection['id']}.json", {})
        write_json_file(connections_path / f"{connection['id']}.json", {**connection, "createdAt": existing.get("createdAt", now), "updatedAt": now})
    for path_item in connections_path.glob("*.json"):
        existing = read_json_file(path_item, {})
        owned = existing.get("sourceInfo", {}).get("agentId") == agent_id
        stale_reference = existing.get("source", {}).get("id") in stale_note_ids or existing.get("target", {}).get("id") in stale_note_ids
        if (owned and path_item.stem not in connections) or stale_reference:
            path_item.unlink()

    behavior_count = sum(note["categoryId"] == "behaviorFlow" for note in notes.values())
    data_count = sum(note["categoryId"] == "dataState" for note in notes.values())
    assurance_count = sum(note["categoryId"] == "assurance" for note in notes.values())
    return {
        "agentId": agent_id,
        "repositoryPath": str(repository_path),
        "resolvedSelection": [],
        "producedEntities": [
            *({"kind": "note", "entity": {"id": note_id}} for note_id in notes),
            *({"kind": "connection", "entity": {"id": connection_id}} for connection_id in connections),
        ],
        "statistics": {
            "behaviorEntities": behavior_count,
            "dataEntities": data_count,
            "assuranceEntities": assurance_count,
            "connections": len(connections),
            "missingImplementationBindings": sum(1 for name in code_bindings if not any(note.get("metadata", {}).get("name") == name for note in code_notes)),
            "contextSources": len(context_sources),
            "removedEntities": len(stale_note_ids),
        },
        "usage": empty_token_usage(),
    }


def parse_exported_conversation(path):
    text = path.read_text(encoding="utf-8")
    frontmatter = {}
    body = text
    if text.startswith("---\n"):
        closing = text.find("\n---\n", 4)
        if closing >= 0:
            for line in text[4:closing].splitlines():
                key, separator, value = line.partition(":")
                if separator:
                    frontmatter[key.strip()] = value.strip()
            body = text[closing + 5:]
    heading = re.compile(r"^##\s+(\d+)\.\s+(User|Assistant)\s*$", re.MULTILINE | re.IGNORECASE)
    matches = list(heading.finditer(body))
    messages = []
    for index, match in enumerate(matches):
        section = body[match.end():matches[index + 1].start() if index + 1 < len(matches) else len(body)].strip()
        timestamp = None
        timestamp_match = re.match(r"^_([^\n]+)_\s*\n", section)
        if timestamp_match:
            timestamp = timestamp_match.group(1).strip()
            section = section[timestamp_match.end():].strip()
        if section:
            messages.append({
                "number": int(match.group(1)),
                "role": match.group(2).lower(),
                "content": section,
                "timestamp": timestamp,
            })
    return {
        "sessionId": frontmatter.get("codex_session_id") or path.stem,
        "source": frontmatter.get("source", "markdown"),
        "startedAt": frontmatter.get("started_at"),
        "messages": messages,
    }


def parse_llm_json(text):
    candidate = str(text or "").strip()
    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", candidate, re.IGNORECASE)
    if fenced:
        candidate = fenced.group(1).strip()
    try:
        value = json.loads(candidate)
    except json.JSONDecodeError:
        start, end = candidate.find("{"), candidate.rfind("}")
        if start < 0 or end <= start:
            raise ValueError("The extraction model did not return valid JSON.")
        try:
            value = json.loads(candidate[start:end + 1])
        except json.JSONDecodeError as error:
            raise ValueError("The extraction model did not return valid JSON.") from error
    if not isinstance(value, dict):
        raise ValueError("The extraction model response must be a JSON object.")
    return value


def conversation_import_batches(messages, maximum_characters=18000):
    batches, current, size = [], [], 0
    for message in messages:
        message_size = len(message["content"]) + 80
        if current and size + message_size > maximum_characters:
            batches.append(current)
            current, size = [], 0
        current.append(message)
        size += message_size
    if current:
        batches.append(current)
    return batches


def import_conversation_context(directory, profile_id, options, inference=None):
    profile = load_profile(profile_id)
    conversation = read_conversation(directory)
    repository_path = Path(str(conversation.get("repositoryPath") or "")).resolve()
    path_suffix = str((options or {}).get("pathSuffix") or ".agent/context/codex").strip()
    suffix_path = Path(path_suffix)
    if suffix_path.is_absolute() or ".." in suffix_path.parts:
        raise ValueError("Conversation source path must be relative to the selected repository.")
    source_directory = (repository_path / suffix_path).resolve()
    if source_directory != repository_path and repository_path not in source_directory.parents:
        raise ValueError("Conversation source path is outside the selected repository.")
    if not source_directory.exists() or not source_directory.is_dir():
        raise ValueError(f"Conversation source folder was not found: {path_suffix}")

    provider = str((options or {}).get("inferenceProvider") or "local")
    if provider not in {"local", "default"}:
        raise ValueError("Inference provider must be local or default.")
    if provider == "local" and inference is None and not SUBAGENT.snapshot()["ready"]:
        raise RuntimeError("Local extraction model is not ready.")

    source_files = sorted(path for path in source_directory.rglob("*.md") if path.name.lower() != "readme.md")
    parsed_sources = [parse_exported_conversation(path) for path in source_files]
    parsed_sources = [source for source in parsed_sources if source["messages"]]
    if not parsed_sources:
        raise ValueError("No exported User/Assistant messages were found in the selected folder.")

    extraction_categories = [category for category in profile.get("categories", []) if category.get("id") not in {"filesystem", "codeStructure"}]
    category_ids = {category.get("id") for category in extraction_categories}
    relation_ids = {relation.get("id") for relation in profile.get("relations", [])}
    extraction_relations = [relation for relation in profile.get("relations", []) if relation.get("id") not in {"contains", "defines"}]
    agent_id = "conversation-context-importer"
    planned_notes = []
    planned_connections = []
    imported_messages = []
    total_usage = empty_token_usage()
    server_log(
        "conversation-importer", "import.begin", conversationId=conversation.get("id"), repositoryPath=str(repository_path),
        pathSuffix=path_suffix, provider=provider, sourceFiles=len(parsed_sources),
        sourceMessages=sum(len(source["messages"]) for source in parsed_sources),
    )

    # Complete the lossless import for every source before starting semantic
    # extraction, so an LLM failure cannot leave later conversations invisible.
    for source in parsed_sources:
        parent_id = None
        message_ids_by_number = {}
        source_imported_messages = []
        for order, message in enumerate(source["messages"]):
            message_id = stable_repository_id("codex-message", source["sessionId"], message["number"])
            message_ids_by_number[message["number"]] = message_id
            timestamp = message.get("timestamp")
            try:
                created_at = int(datetime.fromisoformat(timestamp.replace("Z", "+00:00")).timestamp() * 1000) if timestamp else order
            except (ValueError, AttributeError):
                created_at = order
            source_imported_messages.append({
                "id": message_id,
                "parentMessageId": parent_id,
                "role": message["role"],
                "content": message["content"],
                "createdAt": created_at,
                "model": None,
                "usage": empty_token_usage(),
                "synthetic": False,
                "statistics": {
                    "agentId": agent_id,
                    "sourceSessionId": source["sessionId"],
                    "sourcePath": path_suffix,
                    "sourceMessageNumber": message["number"],
                    "sourceKind": source["source"],
                    "imported": True,
                },
            })
            parent_id = message_id
        for message in source_imported_messages:
            save_conversation_message(directory, message)
        imported_messages.extend(source_imported_messages)
        source["messageIdsByNumber"] = message_ids_by_number
        server_log("conversation-importer", "source.messages_saved", sessionId=source["sessionId"], messages=len(source_imported_messages))

    for source_index, source in enumerate(parsed_sources):
        server_log("conversation-importer", "source.begin", sourceIndex=source_index + 1, sourceCount=len(parsed_sources), sessionId=source["sessionId"], messages=len(source["messages"]))
        message_ids_by_number = source["messageIdsByNumber"]

        # Keep local prompts safely below small-model context windows (the configured
        # qwen3.5:4b runtime currently reports 4096 tokens).
        batches = conversation_import_batches(source["messages"], 7000 if provider == "local" else 18000)
        for batch_index, batch in enumerate(batches):
            transcript = "\n\n".join(f"[{item['number']}] {item['role'].upper()}: {item['content']}" for item in batch)
            prompt = (
                "Extract durable knowledge from this product-development conversation. Return JSON only with this schema: "
                '{"entities":[{"key":"stable-short-key","categoryId":"allowed-id","title":"concise title","content":"self-contained statement","sourceMessageNumbers":[1]}],'
                '"connections":[{"relationId":"allowed-id","sourceKey":"entity-key","targetKey":"entity-key"}]}. '
                "Extract requirements, decisions, facts/evidence, workflows, questions, behavior/data state, and assurance gaps when supported. "
                "Do not invent information. Preserve conflicts as separate entities and connect them with contradicts. "
                f"Allowed categories: {json.dumps([{'id': item.get('id'), 'name': item.get('displayName')} for item in extraction_categories])}. "
                f"Allowed relations: {json.dumps([{'id': item.get('id'), 'name': item.get('displayName')} for item in extraction_relations])}.\n\n"
                + transcript
            )
            server_log(
                "conversation-importer", "batch.begin", sessionId=source["sessionId"], batch=batch_index + 1,
                batchCount=len(batches), messages=len(batch), promptCharacters=len(prompt), provider=provider,
            )
            if inference is not None:
                model_result = inference(prompt, provider)
            elif provider == "local":
                raw = SUBAGENT.generate(prompt, options={"temperature": 0.1, "num_predict": 1200}, response_format="json")
                model_result = {
                    "text": raw.get("response", ""),
                    "model": SUBAGENT.snapshot().get("model"),
                    "usage": {
                        "inputTokens": int(raw.get("prompt_eval_count") or 0),
                        "cachedInputTokens": 0,
                        "outputTokens": int(raw.get("eval_count") or 0),
                    },
                }
            else:
                server_log("default-llm", "request.begin", model=CONFIG.get("llm", {}).get("defaultModel"), promptCharacters=len(prompt), purpose="conversation-import")
                default_started = time.monotonic()
                raw = request_chat_completion([{"role": "user", "content": prompt}], json_response=True)
                server_log("default-llm", "request.complete", model=CONFIG.get("llm", {}).get("defaultModel"), durationMs=round((time.monotonic() - default_started) * 1000), usage=raw.get("usage", {}), responseCharacters=len(str(raw.get("reply", ""))))
                model_result = {"text": raw.get("reply", ""), "model": CONFIG.get("llm", {}).get("defaultModel"), "usage": raw.get("usage", {})}
            usage = model_result.get("usage", {})
            for key in total_usage:
                total_usage[key] += int(usage.get(key) or 0)
            extracted = parse_llm_json(model_result.get("text"))
            batch_numbers = {item["number"] for item in batch}
            key_to_id = {}
            for entity_index, entity in enumerate(extracted.get("entities", [])):
                if not isinstance(entity, dict) or entity.get("categoryId") not in category_ids:
                    continue
                source_numbers = [number for number in entity.get("sourceMessageNumbers", []) if number in batch_numbers]
                title, content = str(entity.get("title", "")).strip(), str(entity.get("content", "")).strip()
                if not title or not content or not source_numbers:
                    continue
                entity_key = str(entity.get("key") or entity_index)
                note_id = stable_repository_id("conversation-extract", source["sessionId"], batch_index, entity_key)
                key_to_id[entity_key] = note_id
                planned_notes.append({
                    "id": note_id,
                    "profileId": profile["id"],
                    "categoryId": entity["categoryId"],
                    "title": title,
                    "content": content,
                    "messageIds": [message_ids_by_number[number] for number in source_numbers],
                    "source": {"kind": "agent", "agentId": agent_id, "model": model_result.get("model")},
                    "confidence": entity.get("confidence"),
                    "metadata": {"sourceSessionId": source["sessionId"], "sourceMessageNumbers": source_numbers, "inferenceProvider": provider, "pathSuffix": path_suffix},
                })
            for connection in extracted.get("connections", []):
                if not isinstance(connection, dict) or connection.get("relationId") not in relation_ids:
                    continue
                source_id, target_id = key_to_id.get(str(connection.get("sourceKey"))), key_to_id.get(str(connection.get("targetKey")))
                if not source_id or not target_id or source_id == target_id:
                    continue
                planned_connections.append({"relationId": connection["relationId"], "sourceId": source_id, "targetId": target_id})
            server_log(
                "conversation-importer", "batch.complete", sessionId=source["sessionId"], batch=batch_index + 1,
                extractedEntities=len(key_to_id), proposedConnections=sum(1 for item in planned_connections if item["sourceId"] in key_to_id.values()),
            )

    persisted_notes = [save_profile_note(directory, profile["id"], note) for note in planned_notes]
    persisted_connections = []
    for connection in planned_connections:
        persisted_connections.append(save_note_connection(directory, profile["id"], {
            "id": stable_repository_id("conversation-extract-connection", connection["relationId"], connection["sourceId"], connection["targetId"]),
            "profileId": profile["id"],
            "relationId": connection["relationId"],
            "source": {"kind": "note", "id": connection["sourceId"]},
            "target": {"kind": "note", "id": connection["targetId"]},
            "sourceInfo": {"kind": "agent", "agentId": agent_id},
            "metadata": {"inferenceProvider": provider, "pathSuffix": path_suffix},
        }))
    for note in persisted_notes:
        for message_id in note.get("messageIds", []):
            persisted_connections.append(save_note_connection(directory, profile["id"], {
                "id": stable_repository_id("conversation-source-link", note["id"], message_id),
                "profileId": profile["id"],
                "relationId": "derived_from",
                "source": {"kind": "note", "id": note["id"]},
                "target": {"kind": "message", "id": message_id},
                "sourceInfo": {"kind": "agent", "agentId": agent_id},
                "metadata": {"evidenceKind": "sourceMessage", "pathSuffix": path_suffix},
            }))
    server_log(
        "conversation-importer", "import.complete", sourceFiles=len(parsed_sources), importedMessages=len(imported_messages),
        extractedEntities=len(persisted_notes), connections=len(persisted_connections), usage=total_usage,
    )
    return {
        "agentId": agent_id,
        "resolvedSelection": [],
        "producedEntities": [
            *({"kind": "message", "entity": message} for message in imported_messages),
            *({"kind": "note", "entity": note} for note in persisted_notes),
            *({"kind": "connection", "entity": connection} for connection in persisted_connections),
        ],
        "statistics": {
            "sourceFiles": len(parsed_sources),
            "importedMessages": len(imported_messages),
            "extractedEntities": len(persisted_notes),
            "connections": len(persisted_connections),
            "inferenceProvider": provider,
        },
        "usage": total_usage,
    }


def resolve_agent_selection(directory, profile_id, selection):
    graph = read_conversation(directory, include_graph=True)
    knowledge = read_profile_knowledge(directory, profile_id)
    messages = {message["id"]: message for message in graph.get("messages", [])}
    notes = {note["id"]: note for note in knowledge.get("notes", [])}

    def key(reference):
        if not isinstance(reference, dict) or reference.get("kind") not in {"message", "note"}:
            raise ValueError("Agent selection contains an invalid entity reference.")
        entity_id = str(reference.get("id", ""))
        collection = messages if reference["kind"] == "message" else notes
        if entity_id not in collection:
            raise ValueError("Agent selection references an unknown entity.")
        return f"{reference['kind']}:{entity_id}"

    adjacency = {f"message:{item_id}": set() for item_id in messages}
    adjacency.update({f"note:{item_id}": set() for item_id in notes})

    def connect(left, right):
        if left in adjacency and right in adjacency:
            adjacency[left].add(right)
            adjacency[right].add(left)

    for message in messages.values():
        if message.get("parentMessageId"):
            connect(f"message:{message['parentMessageId']}", f"message:{message['id']}")
    for note in notes.values():
        for message_id in note.get("messageIds", []):
            connect(f"note:{note['id']}", f"message:{message_id}")
    for connection in knowledge.get("connections", []):
        source, target = connection.get("source", {}), connection.get("target", {})
        if source.get("kind") in {"message", "note"} and target.get("kind") in {"message", "note"}:
            connect(f"{source['kind']}:{source.get('id')}", f"{target['kind']}:{target.get('id')}")

    mode = selection.get("mode") if isinstance(selection, dict) else None
    if mode == "manual":
        references = selection.get("entities", [])
        if not isinstance(references, list) or not references:
            raise ValueError("Select at least one entity for the agent.")
        selected_keys = list(dict.fromkeys(key(reference) for reference in references))
    elif mode == "path":
        start_key, end_key = key(selection.get("start")), key(selection.get("end"))
        queue = [start_key]
        parents = {start_key: None}
        for current in queue:
            if current == end_key:
                break
            for neighbor in sorted(adjacency[current]):
                if neighbor not in parents:
                    parents[neighbor] = current
                    queue.append(neighbor)
        if end_key not in parents:
            raise ValueError("No connected path exists between the selected entities.")
        selected_keys = []
        current = end_key
        while current is not None:
            selected_keys.insert(0, current)
            current = parents[current]
    else:
        raise ValueError("Agent selection mode must be manual or path.")

    resolved = []
    for entity_key in selected_keys:
        kind, entity_id = entity_key.split(":", 1)
        entity = messages[entity_id] if kind == "message" else notes[entity_id]
        resolved.append({
            "kind": kind,
            "id": entity_id,
            "role": entity.get("role") if kind == "message" else None,
            "title": entity.get("title") if kind == "note" else None,
            "content": entity.get("content", ""),
        })
    return resolved


def run_conversation_subagent(directory, payload):
    agent_id = payload.get("agentId")
    if agent_id == "repository-scanner":
        return scan_repository_structure(directory, payload.get("profileId"))
    if agent_id == "behavior-flow-pilot":
        return analyze_behavior_flow_pilot(directory, payload.get("profileId"))
    if agent_id == "conversation-context-importer":
        return import_conversation_context(directory, payload.get("profileId"), payload.get("options"))
    if agent_id != "local-summarizer":
        raise ValueError("The selected subagent is not available.")
    if not SUBAGENT.snapshot()["ready"]:
        raise RuntimeError("Local summarization model is not ready.")
    profile = load_profile(payload.get("profileId"))
    entities = resolve_agent_selection(directory, profile["id"], payload.get("selection"))
    transcript = []
    for entity in entities:
        label = entity.get("role", "").upper() if entity["kind"] == "message" else f"NOTE — {entity.get('title', '')}"
        transcript.append(f"{label}: {entity['content']}")
    prompt = (
        "Summarize the selected conversation and knowledge entities. Preserve concrete decisions, requirements, "
        "constraints, unresolved questions, and important factual context. Do not mention that you are summarizing. "
        "Be concise but complete.\n\n" + "\n\n".join(transcript)
    )
    result = SUBAGENT.generate(prompt)
    summary = str(result.get("response", "")).strip()
    if not summary:
        raise RuntimeError("Local model returned an empty summary.")
    message_entities = [entity for entity in entities if entity["kind"] == "message"]
    usage = {
        "inputTokens": int(result.get("prompt_eval_count") or 0),
        "cachedInputTokens": 0,
        "outputTokens": int(result.get("eval_count") or 0),
    }
    summary_message = save_conversation_message(directory, {
        "id": str(uuid4()),
        "parentMessageId": message_entities[-1]["id"] if message_entities else None,
        "role": "summary",
        "content": summary,
        "model": SUBAGENT.snapshot()["model"],
        "usage": usage,
        "synthetic": True,
        "summaryOf": {
            "startMessageId": message_entities[0]["id"] if message_entities else None,
            "endMessageId": message_entities[-1]["id"] if message_entities else None,
            "continuationMessageId": None,
            "relinked": False,
            "entityRefs": [{"kind": entity["kind"], "id": entity["id"]} for entity in entities],
        },
        "statistics": {
            "agentId": agent_id,
            "selectedEntityCount": len(entities),
            "totalDurationNs": int(result.get("total_duration") or 0),
            "loadDurationNs": int(result.get("load_duration") or 0),
            "promptEvalDurationNs": int(result.get("prompt_eval_duration") or 0),
            "evalDurationNs": int(result.get("eval_duration") or 0),
        },
    })
    return {
        "agentId": agent_id,
        "resolvedSelection": [{"kind": entity["kind"], "id": entity["id"]} for entity in entities],
        "producedEntities": [{"kind": "message", "entity": summary_message}],
        "usage": usage,
    }


def save_profile_note(directory, profile_id, payload):
    profile = load_profile(profile_id)
    category_ids = {category.get("id") for category in profile.get("categories", [])}
    note_id = str(payload.get("id") or uuid4())
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", note_id):
        raise ValueError("Note id is invalid.")
    category_id = payload.get("categoryId")
    if category_id not in category_ids:
        raise ValueError("Note category is not defined by the selected profile.")
    message_ids = payload.get("messageIds", [])
    if not isinstance(message_ids, list):
        raise ValueError("Note message references must be an array.")
    existing_message_ids = {path.stem for path in (directory / "messages").glob("*.json")}
    if any(message_id not in existing_message_ids for message_id in message_ids):
        raise ValueError("A note references an unknown message.")
    title = str(payload.get("title", "")).strip()
    content = str(payload.get("content", "")).strip()
    if not title or not content:
        raise ValueError("A note requires a title and content.")
    source = payload.get("source") if isinstance(payload.get("source"), dict) else {"kind": "manual"}
    if source.get("kind") not in {"manual", "agent"}:
        raise ValueError("Note source must be manual or agent.")
    agent_ids = {agent.get("id") for agent in profile.get("agents", [])}
    if source.get("kind") == "agent" and source.get("agentId") not in agent_ids:
        raise ValueError("Note source references an agent outside the selected profile.")
    notes_path, _ = knowledge_paths(directory, profile["id"])
    existing = read_json_file(notes_path / f"{note_id}.json", {})
    now = current_timestamp()
    note = {
        "id": note_id,
        "profileId": profile["id"],
        "categoryId": category_id,
        "title": title,
        "content": content,
        "messageIds": list(dict.fromkeys(message_ids)),
        "source": source,
        "confidence": payload.get("confidence"),
        "metadata": payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {},
        "createdAt": existing.get("createdAt", now),
        "updatedAt": now,
    }
    write_json_file(notes_path / f"{note_id}.json", note)
    return note


def save_note_connection(directory, profile_id, payload):
    profile = load_profile(profile_id)
    relation_ids = {relation.get("id") for relation in profile.get("relations", [])}
    connection_id = str(payload.get("id") or uuid4())
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", connection_id):
        raise ValueError("Connection id is invalid.")
    relation_id = payload.get("relationId")
    if relation_id not in relation_ids:
        raise ValueError("Connection relation is not defined by the selected profile.")
    source = payload.get("source")
    target = payload.get("target")
    if not isinstance(source, dict) or not isinstance(target, dict):
        raise ValueError("Connection requires source and target references.")
    notes_path, connections_path = knowledge_paths(directory, profile["id"])
    message_ids = {path.stem for path in (directory / "messages").glob("*.json")}
    note_ids = {path.stem for path in notes_path.glob("*.json")}
    for reference in [source, target]:
        kind, item_id = reference.get("kind"), reference.get("id")
        if kind == "note" and item_id not in note_ids:
            raise ValueError("Connection references an unknown note.")
        if kind == "message" and item_id not in message_ids:
            raise ValueError("Connection references an unknown message.")
        if kind not in {"note", "message"}:
            raise ValueError("Connection endpoints must be notes or messages.")
    source_info = payload.get("sourceInfo") if isinstance(payload.get("sourceInfo"), dict) else {"kind": "manual"}
    if source_info.get("kind") not in {"manual", "agent"}:
        raise ValueError("Connection source must be manual or agent.")
    agent_ids = {agent.get("id") for agent in profile.get("agents", [])}
    if source_info.get("kind") == "agent" and source_info.get("agentId") not in agent_ids:
        raise ValueError("Connection source references an agent outside the selected profile.")
    existing = read_json_file(connections_path / f"{connection_id}.json", {})
    now = current_timestamp()
    connection = {
        "id": connection_id,
        "profileId": profile["id"],
        "relationId": relation_id,
        "source": source,
        "target": target,
        "directed": bool(payload.get("directed", True)),
        "sourceInfo": source_info,
        "metadata": payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {},
        "createdAt": existing.get("createdAt", now),
        "updatedAt": now,
    }
    write_json_file(connections_path / f"{connection_id}.json", connection)
    return connection


def project_dir(project_id):
    safe_id = project_slug(project_id)
    directory = (WORKSPACE_PATH / safe_id).resolve()

    if WORKSPACE_PATH.resolve() not in directory.parents and directory != WORKSPACE_PATH.resolve():
        raise ValueError("Project path is outside the configured workspace.")

    return directory


def initialize_project(directory, project_id, name):
    directory.mkdir(parents=True, exist_ok=False)
    (directory / "project.json").write_text(
        json.dumps({"id": project_id, "name": name}, indent=2) + "\n",
        encoding="utf-8",
    )
    (directory / "schema.json").write_text(
        json.dumps(
            {
                "nodeTypes": {},
                "linkTypes": {},
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    (directory / "nodes").mkdir()
    (directory / "links").mkdir()


def read_project(directory):
    metadata_path = directory / "project.json"

    if not metadata_path.exists():
        return None

    ensure_project_files(directory)
    normalize_existing_graph(directory)

    with metadata_path.open(encoding="utf-8") as metadata_file:
        metadata = json.load(metadata_file)

    return {
        "id": metadata["id"],
        "name": metadata["name"],
        "nodeCount": collection_count(directory, "nodes"),
        "linkCount": collection_count(directory, "links"),
    }


def list_projects():
    projects = []

    for directory in sorted(WORKSPACE_PATH.iterdir()):
        if directory.is_dir():
            project = read_project(directory)
            if project:
                projects.append(project)

    return projects


def ensure_project_files(directory):
    schema_path = directory / "schema.json"
    if not schema_path.exists():
        schema_path.write_text(
            json.dumps({"nodeTypes": {}, "linkTypes": {}}, indent=2) + "\n",
            encoding="utf-8",
        )

    for collection in ["nodes", "links"]:
        (directory / collection).mkdir(exist_ok=True)


def normalize_existing_graph(directory):
    legacy_nodes = directory / "nodes.json"
    legacy_links = directory / "links.json"

    if legacy_nodes.exists():
        for node in read_json_file(legacy_nodes, []):
            if isinstance(node, dict):
                write_graph_item(directory, "nodes", normalize_node(node))

    if legacy_links.exists():
        for link in read_json_file(legacy_links, []):
            if isinstance(link, dict):
                write_graph_item(directory, "links", normalize_link(directory, link))

    for collection in ["nodes", "links"]:
        for item in read_collection(directory, collection):
            normalized = normalize_node(item) if collection == "nodes" else normalize_link(directory, item)
            if normalized != item:
                write_graph_item(directory, collection, normalized)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/api/hello":
            self._send_json(
                {
                    "message": "Hello from the Python backend.",
                }
            )
            return

        if self.path == "/api/config":
            try:
                llm_config = CONFIG.get("llm", {})
                self._send_json(
                    {
                        "defaultModel": llm_config.get("defaultModel"),
                        "models": llm_config.get("models", []),
                    }
                )
            except (OSError, json.JSONDecodeError) as error:
                self._send_json({"error": f"Unable to load LLM configuration: {error}"}, status=500)
            return

        if self.path == "/api/subagent/status":
            self._send_json({**SUBAGENT.snapshot(), "agents": subagent_catalog()})
            return

        if self.path == "/api/profiles/active":
            try:
                self._send_json({"profile": load_profile()})
            except ValueError as error:
                self._send_json({"error": str(error)}, status=404)
            return

        if self.path == "/api/conversations":
            self._send_json(
                {
                    "workspacePath": str(CONVERSATIONS_PATH),
                    "conversations": list_conversations(),
                }
            )
            return

        if self.path.startswith("/api/conversations/") and self.path.endswith("/graph"):
            conversation_id = unquote(
                self.path.removeprefix("/api/conversations/").removesuffix("/graph")
            )
            try:
                conversation = read_conversation(conversation_dir(conversation_id), include_graph=True)
                if not conversation:
                    self._send_json({"error": "Conversation not found."}, status=404)
                    return
                self._send_json(conversation)
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            return

        knowledge_match = re.fullmatch(r"/api/conversations/([^/]+)/knowledge(?:\?profile=([^&]+))?", self.path)
        if knowledge_match:
            try:
                conversation_id = unquote(knowledge_match.group(1))
                profile_id = unquote(knowledge_match.group(2)) if knowledge_match.group(2) else None
                directory = conversation_dir(conversation_id)
                if not read_conversation(directory):
                    self._send_json({"error": "Conversation not found."}, status=404)
                    return
                self._send_json(read_profile_knowledge(directory, profile_id))
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            return

        if self.path == "/api/projects":
            self._send_json(
                {
                    "workspacePath": str(WORKSPACE_PATH),
                    "projects": list_projects(),
                }
            )
            return

        if self.path.startswith("/api/projects/") and self.path.endswith("/graph"):
            project_id = unquote(self.path.removeprefix("/api/projects/").removesuffix("/graph"))
            try:
                directory = project_dir(project_id)
                project = read_project(directory)
                if not project:
                    self._send_json({"error": "Project not found."}, status=404)
                    return

                self._send_json(
                    {
                        "project": project,
                        "nodes": read_collection(directory, "nodes"),
                        "links": read_collection(directory, "links"),
                    }
                )
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            return

        graph_item = parse_graph_item_path(self.path)
        if graph_item:
            project_id, collection, item_id = graph_item
            try:
                directory = project_dir(project_id)
                if not read_project(directory):
                    self._send_json({"error": "Project not found."}, status=404)
                    return

                items = read_collection(directory, collection)
                item = next((entry for entry in items if entry.get("id") == item_id), None)
                if not item:
                    self._send_json({"error": f"{collection[:-1].title()} not found."}, status=404)
                    return

                self._send_json({collection[:-1]: item})
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            return

        self._send_json(
            {
                "message": "Python backend is running.",
                "helloEndpoint": "/api/hello",
                "projectsEndpoint": "/api/projects",
            }
        )

    def do_POST(self):
        agent_run_match = re.fullmatch(r"/api/conversations/([^/]+)/subagents/run", self.path)
        if agent_run_match:
            agent_id = None
            try:
                directory = conversation_dir(unquote(agent_run_match.group(1)))
                if not read_conversation(directory):
                    self._send_json({"error": "Conversation not found."}, status=404)
                    return
                request_payload = self._read_json_body()
                agent_id = request_payload.get("agentId")
                server_log("subagent", "run.begin", agentId=agent_id, conversationId=directory.name)
                result = run_conversation_subagent(directory, request_payload)
                server_log("subagent", "run.complete", agentId=agent_id, conversationId=directory.name, statistics=result.get("statistics"))
                self._send_json(result, status=201)
            except ValueError as error:
                server_log("subagent", "run.error", agentId=agent_id, error=str(error), status=400)
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                server_log("subagent", "run.error", agentId=agent_id, error="Request body must be valid JSON.", status=400)
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            except (OSError, RuntimeError, urllib_error.URLError) as error:
                server_log("subagent", "run.error", agentId=agent_id, error=str(error), status=503)
                self._send_json({"error": str(error)}, status=503)
            return

        note_match = re.fullmatch(r"/api/conversations/([^/]+)/knowledge/notes", self.path)
        if note_match:
            try:
                directory = conversation_dir(unquote(note_match.group(1)))
                if not read_conversation(directory):
                    self._send_json({"error": "Conversation not found."}, status=404)
                    return
                payload = self._read_json_body()
                note = save_profile_note(directory, payload.get("profileId"), payload)
                self._send_json({"note": note}, status=201)
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        connection_match = re.fullmatch(r"/api/conversations/([^/]+)/knowledge/connections", self.path)
        if connection_match:
            try:
                directory = conversation_dir(unquote(connection_match.group(1)))
                if not read_conversation(directory):
                    self._send_json({"error": "Conversation not found."}, status=404)
                    return
                payload = self._read_json_body()
                connection = save_note_connection(directory, payload.get("profileId"), payload)
                self._send_json({"connection": connection}, status=201)
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        if self.path == "/api/subagents/summarize":
            try:
                if not SUBAGENT.snapshot()["ready"]:
                    self._send_json({"error": "Local summarization model is not ready."}, status=503)
                    return
                payload = self._read_json_body()
                messages = payload.get("messages", [])
                if not isinstance(messages, list) or not messages:
                    raise ValueError("Select at least one message to summarize.")
                transcript = []
                for message in messages:
                    if not isinstance(message, dict) or message.get("role") not in {"user", "assistant", "summary"}:
                        raise ValueError("Summary input contains an invalid message.")
                    content = str(message.get("content", "")).strip()
                    if not content:
                        raise ValueError("Summary input contains an empty message.")
                    transcript.append(f"{message['role'].upper()}: {content}")
                prompt = (
                    "Summarize the following contiguous conversation segment. Preserve concrete decisions, "
                    "requirements, constraints, unresolved questions, and important factual context. "
                    "Do not mention that you are summarizing. Be concise but complete.\n\n"
                    + "\n\n".join(transcript)
                )
                result = SUBAGENT.generate(prompt)
                summary = str(result.get("response", "")).strip()
                if not summary:
                    raise RuntimeError("Local model returned an empty summary.")
                self._send_json({
                    "summary": summary,
                    "model": SUBAGENT.snapshot()["model"],
                    "usage": {
                        "inputTokens": int(result.get("prompt_eval_count") or 0),
                        "cachedInputTokens": 0,
                        "outputTokens": int(result.get("eval_count") or 0),
                    },
                    "statistics": {
                        "totalDurationNs": int(result.get("total_duration") or 0),
                        "loadDurationNs": int(result.get("load_duration") or 0),
                        "promptEvalDurationNs": int(result.get("prompt_eval_duration") or 0),
                        "evalDurationNs": int(result.get("eval_duration") or 0),
                    },
                })
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            except (OSError, RuntimeError, urllib_error.URLError) as error:
                self._send_json({"error": str(error)}, status=502)
            return

        if self.path == "/api/chat":
            try:
                payload = self._read_json_body()
                history = payload.get("history", [])
                if not isinstance(history, list) or not history:
                    raise ValueError("Chat history must contain at least one message.")

                normalized_history = []
                for message in history:
                    if not isinstance(message, dict):
                        raise ValueError("Each chat history entry must be an object.")
                    role = message.get("role")
                    content = str(message.get("content", "")).strip()
                    if role not in {"user", "assistant"} or not content:
                        raise ValueError("Each message needs a user/assistant role and content.")
                    normalized_history.append({"role": role, "content": content})

                result = request_chat_completion(normalized_history, payload.get("model"))
                self._send_json(result)
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            except (OSError, RuntimeError) as error:
                self._send_json({"error": str(error)}, status=502)
            return

        if self.path == "/api/conversations":
            try:
                payload = self._read_json_body()
                name = str(payload.get("name", "")).strip()
                conversation_id = project_slug(name)
                directory = conversation_dir(conversation_id)
                if directory.exists():
                    self._send_json({"error": "A conversation with this name already exists."}, status=409)
                    return
                initialize_conversation(directory, conversation_id, name, payload.get("model"))
                self._send_json({"conversation": read_conversation(directory)}, status=201)
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        if self.path.startswith("/api/conversations/") and self.path.endswith("/messages"):
            conversation_id = unquote(
                self.path.removeprefix("/api/conversations/").removesuffix("/messages")
            )
            try:
                directory = conversation_dir(conversation_id)
                if not read_conversation(directory):
                    self._send_json({"error": "Conversation not found."}, status=404)
                    return
                message = save_conversation_message(directory, self._read_json_body())
                self._send_json({"message": message}, status=201)
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        if self.path == "/api/projects":
            try:
                payload = self._read_json_body()
                name = str(payload.get("name", "")).strip()
                project_id = project_slug(name)
                directory = project_dir(project_id)

                if directory.exists():
                    self._send_json(
                        {"error": "A project with this name already exists."},
                        status=409,
                    )
                    return

                initialize_project(directory, project_id, name)
                self._send_json({"project": read_project(directory)}, status=201)
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        graph_import = parse_project_action_path(self.path, "graph/import")
        if graph_import:
            project_id = graph_import
            try:
                directory = project_dir(project_id)
                if not read_project(directory):
                    self._send_json({"error": "Project not found."}, status=404)
                    return

                payload = self._read_json_body()
                result = inject_graph_payload(directory, payload)
                self._send_json({"result": result, "project": read_project(directory)}, status=200)
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        design_agent = parse_project_action_path(self.path, "agents/design-summary")
        if design_agent:
            project_id = design_agent
            try:
                directory = project_dir(project_id)
                if not read_project(directory):
                    self._send_json({"error": "Project not found."}, status=404)
                    return

                payload = self._read_json_body()
                result = run_design_summary_agent(
                    directory,
                    str(payload.get("file") or "design-conversation-summary.md"),
                )
                self._send_json({"result": result, "project": read_project(directory)}, status=200)
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        graph_collection = parse_graph_collection_path(self.path)
        if graph_collection:
            project_id, collection = graph_collection
            try:
                directory = project_dir(project_id)
                if not read_project(directory):
                    self._send_json({"error": "Project not found."}, status=404)
                    return

                payload = self._read_json_body()
                item = upsert_graph_item(directory, collection, payload)
                self._send_json({collection[:-1]: item, "project": read_project(directory)}, status=201)
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        self._send_json({"error": "Endpoint not found."}, status=404)

    def do_PUT(self):
        repository_update = re.fullmatch(r"/api/conversations/([^/]+)/repository", self.path)
        if repository_update:
            try:
                directory = conversation_dir(unquote(repository_update.group(1)))
                if not read_conversation(directory):
                    self._send_json({"error": "Conversation not found."}, status=404)
                    return
                conversation = set_conversation_repository(directory, self._read_json_body().get("repositoryPath"))
                self._send_json({"conversation": conversation})
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        parent_update = re.fullmatch(r"/api/conversations/([^/]+)/messages/([^/]+)/parent", self.path)
        if parent_update:
            try:
                conversation_id = unquote(parent_update.group(1))
                message_id = unquote(parent_update.group(2))
                directory = conversation_dir(conversation_id)
                payload = self._read_json_body()
                message = change_conversation_message_parent(directory, message_id, payload.get("parentMessageId"))
                self._send_json({"message": message})
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        if self.path.startswith("/api/conversations/") and self.path.endswith("/state"):
            conversation_id = unquote(
                self.path.removeprefix("/api/conversations/").removesuffix("/state")
            )
            try:
                directory = conversation_dir(conversation_id)
                if not read_conversation(directory):
                    self._send_json({"error": "Conversation not found."}, status=404)
                    return
                state = save_conversation_state(directory, self._read_json_body())
                self._send_json({"state": state})
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        if self.path.startswith("/api/projects/") and self.path.endswith("/graph"):
            project_id = unquote(self.path.removeprefix("/api/projects/").removesuffix("/graph"))
            try:
                directory = project_dir(project_id)
                project = read_project(directory)
                if not project:
                    self._send_json({"error": "Project not found."}, status=404)
                    return

                payload = self._read_json_body()
                nodes = payload.get("nodes", [])
                links = payload.get("links", [])

                if not isinstance(nodes, list) or not isinstance(links, list):
                    self._send_json(
                        {"error": "Graph payload must contain nodes and links arrays."},
                        status=400,
                    )
                    return

                write_collection(directory, "nodes", [normalize_node(node) for node in nodes])
                write_collection(directory, "links", [normalize_link(directory, link) for link in links])
                self._send_json({"project": read_project(directory)})
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        graph_item = parse_graph_item_path(self.path)
        if graph_item:
            project_id, collection, item_id = graph_item
            try:
                directory = project_dir(project_id)
                if not read_project(directory):
                    self._send_json({"error": "Project not found."}, status=404)
                    return

                payload = self._read_json_body()
                payload["id"] = item_id
                item = upsert_graph_item(directory, collection, payload)
                self._send_json({collection[:-1]: item, "project": read_project(directory)})
            except ValueError as error:
                self._send_json({"error": str(error)}, status=400)
            except json.JSONDecodeError:
                self._send_json({"error": "Request body must be valid JSON."}, status=400)
            return

        self._send_json({"error": "Endpoint not found."}, status=404)

    def do_OPTIONS(self):
        self.send_response(204)
        self._send_cors_headers()
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def _read_json_body(self):
        content_length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(content_length)
        return json.loads(body.decode("utf-8"))

    def _send_json(self, payload, status=200):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self._send_cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def _send_cors_headers(self):
        origin = self.headers.get("Origin")
        if origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)


def read_json_file(path, fallback):
    if not path.exists():
        return fallback

    with path.open(encoding="utf-8") as data_file:
        return json.load(data_file)


def parse_graph_collection_path(path):
    prefix = "/api/projects/"
    if not path.startswith(prefix):
        return None

    parts = path.removeprefix(prefix).split("/")
    if len(parts) == 2 and parts[1] in {"nodes", "links"}:
        return unquote(parts[0]), parts[1]

    return None


def parse_graph_item_path(path):
    prefix = "/api/projects/"
    if not path.startswith(prefix):
        return None

    parts = path.removeprefix(prefix).split("/")
    if len(parts) == 3 and parts[1] in {"nodes", "links"}:
        return unquote(parts[0]), parts[1], unquote(parts[2])

    return None


def parse_project_action_path(path, action):
    prefix = "/api/projects/"
    suffix = f"/{action}"

    if path.startswith(prefix) and path.endswith(suffix):
        return unquote(path.removeprefix(prefix).removesuffix(suffix))

    return None


def read_collection(directory, collection):
    collection_dir = directory / collection
    collection_dir.mkdir(exist_ok=True)
    items = []

    for path in sorted(collection_dir.iterdir()):
        if path.is_file():
            item = read_json_file(path, None)
            if isinstance(item, dict):
                items.append(item)

    return items


def write_collection(directory, collection, items):
    collection_dir = directory / collection
    collection_dir.mkdir(exist_ok=True)

    for path in collection_dir.iterdir():
        if path.is_file():
            path.unlink()

    for item in items:
        write_graph_item(directory, collection, item)


def collection_count(directory, collection):
    collection_dir = directory / collection
    if not collection_dir.exists():
        return 0

    return len([path for path in collection_dir.iterdir() if path.is_file()])


def item_file_path(directory, collection, item_id):
    item_id = validate_item_id(item_id)
    collection_dir = directory / collection
    collection_dir.mkdir(exist_ok=True)
    return collection_dir / item_id


def validate_item_id(item_id):
    item_id = str(item_id or "").strip()
    if not item_id:
        raise ValueError("Graph item id must not be empty.")
    if item_id in {".", ".."} or "/" in item_id or "\\" in item_id or "\x00" in item_id:
        raise ValueError("Graph item id must be a safe file name.")
    return item_id


def write_graph_item(directory, collection, item):
    path = item_file_path(directory, collection, item["id"])
    path.write_text(json.dumps(item, indent=2) + "\n", encoding="utf-8")


def upsert_graph_item(directory, collection, payload):
    if not isinstance(payload, dict):
        raise ValueError("Payload must be a JSON object.")

    if collection == "nodes":
        item = normalize_node(payload)
    else:
        item = normalize_link(directory, payload)

    write_graph_item(directory, collection, item)
    return item


def inject_graph_payload(directory, payload):
    nodes = []
    links = []
    files = payload.get("files", [])

    if not isinstance(files, list):
        raise ValueError("Import payload files must be an array.")

    for file_name in files:
        file_path = project_file_path(directory, str(file_name))
        graph_payload = read_json_file(file_path, None)
        file_nodes, file_links = split_graph_payload(graph_payload)
        nodes.extend(file_nodes)
        links.extend(file_links)

    payload_nodes, payload_links = split_graph_payload(payload)
    nodes.extend(payload_nodes)
    links.extend(payload_links)

    changed_nodes = [upsert_graph_item(directory, "nodes", node) for node in nodes]
    changed_links = [upsert_graph_item(directory, "links", link) for link in links]

    return {
        "nodeCount": len(changed_nodes),
        "linkCount": len(changed_links),
        "nodes": [node["id"] for node in changed_nodes],
        "links": [link["id"] for link in changed_links],
    }


def split_graph_payload(payload):
    if payload is None:
        return [], []

    if isinstance(payload, list):
        nodes = []
        links = []
        for item in payload:
            if not isinstance(item, dict):
                raise ValueError("Graph arrays must contain JSON objects.")
            if looks_like_link(item):
                links.append(item)
            else:
                nodes.append(item)
        return nodes, links

    if not isinstance(payload, dict):
        raise ValueError("Graph payload must be a JSON object or array.")

    nodes = payload.get("nodes", [])
    links = payload.get("links", [])

    if nodes is None:
        nodes = []
    if links is None:
        links = []
    if not isinstance(nodes, list) or not isinstance(links, list):
        raise ValueError("Graph payload nodes and links must be arrays.")

    return nodes, links


def looks_like_link(item):
    return "source" in item and "target" in item


def project_file_path(directory, file_name):
    path = (directory / file_name).resolve()
    directory_root = directory.resolve()

    if directory_root not in path.parents and path != directory_root:
        raise ValueError("File path must stay inside the project folder.")

    if not path.exists() or not path.is_file():
        raise ValueError(f"Project file not found: {file_name}")

    return path


def run_design_summary_agent(directory, markdown_file):
    markdown_path = project_file_path(directory, markdown_file)
    markdown_text = markdown_path.read_text(encoding="utf-8")
    nodes, links = design_summary_markdown_to_graph(markdown_path.name, markdown_text)
    agent_dir = directory / "agent-output"
    agent_dir.mkdir(exist_ok=True)

    nodes_file = agent_dir / f"{markdown_path.stem}.nodes.json"
    links_file = agent_dir / f"{markdown_path.stem}.links.json"
    nodes_file.write_text(json.dumps({"nodes": nodes}, indent=2) + "\n", encoding="utf-8")
    links_file.write_text(json.dumps({"links": links}, indent=2) + "\n", encoding="utf-8")

    import_result = inject_graph_payload(
        directory,
        {
            "files": [
                str(nodes_file.relative_to(directory)),
                str(links_file.relative_to(directory)),
            ]
        },
    )

    return {
        "source": markdown_path.name,
        "generatedFiles": [
            str(nodes_file.relative_to(directory)),
            str(links_file.relative_to(directory)),
        ],
        "import": import_result,
    }


def design_summary_markdown_to_graph(source_name, markdown_text):
    source_id = stable_id("conversation", source_name)
    nodes = [
        {
            "id": source_id,
            "type": "design_conversation",
            "metadata": {
                "source": source_name,
            },
            "information": {
                "label": source_name,
            },
        }
    ]
    links = []
    current_section_id = source_id

    for raw_line in markdown_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue

        heading_match = re.match(r"^(#{1,6})\s+(.+)$", line)
        if heading_match:
            title = heading_match.group(2).strip()
            current_section_id = stable_id("feature", title)
            nodes.append(
                {
                    "id": current_section_id,
                    "type": classify_design_text(title),
                    "metadata": {
                        "source": source_name,
                        "level": len(heading_match.group(1)),
                    },
                    "information": {
                        "label": title,
                    },
                }
            )
            links.append(
                {
                    "id": stable_id("link", source_id, "contains", current_section_id),
                    "relation": "contains",
                    "source": source_id,
                    "target": current_section_id,
                    "metadata": {},
                    "information": {},
                }
            )
            continue

        bullet_match = re.match(r"^[-*]\s+(.+)$", line)
        if bullet_match:
            text = bullet_match.group(1).strip()
            node_id = stable_id("behavior", current_section_id, text)
            nodes.append(
                {
                    "id": node_id,
                    "type": classify_design_text(text),
                    "metadata": {
                        "source": source_name,
                    },
                    "information": {
                        "label": text[:96],
                        "summary": text,
                    },
                }
            )
            links.append(
                {
                    "id": stable_id("link", current_section_id, "describes", node_id),
                    "relation": "describes",
                    "source": current_section_id,
                    "target": node_id,
                    "metadata": {},
                    "information": {},
                }
            )

    return dedupe_by_id(nodes), dedupe_by_id(links)


def classify_design_text(text):
    normalized = text.lower()
    if any(term in normalized for term in ["api", "endpoint", "server", "backend"]):
        return "api_behavior"
    if any(term in normalized for term in ["store", "folder", "file", "json", "workspace"]):
        return "storage_behavior"
    if any(term in normalized for term in ["client", "sidebar", "tab", "editor", "menu", "button"]):
        return "ui_behavior"
    if any(term in normalized for term in ["graph", "node", "link", "3d", "selection"]):
        return "graph_behavior"
    return "feature"


def stable_id(*parts):
    text = "-".join(str(part).strip().lower() for part in parts if str(part).strip())
    slug = re.sub(r"[^a-z0-9]+", "-", text).strip("-")
    return slug[:96] or f"item-{uuid4().hex[:12]}"


def dedupe_by_id(items):
    deduped = {}
    for item in items:
        deduped[item["id"]] = item
    return list(deduped.values())


def normalize_node(payload):
    node_id = validate_item_id(payload.get("id") or f"node-{uuid4().hex[:12]}")
    node_type = str(payload.get("type") or "default")
    metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    information = payload.get("information") if isinstance(payload.get("information"), dict) else {}

    for key, value in payload.items():
        if key not in {"id", "type", "metadata", "information"}:
            information.setdefault(key, value)

    return {
        "id": node_id,
        "type": node_type,
        "metadata": metadata,
        "information": information,
    }


def normalize_link(directory, payload):
    link_id = validate_item_id(payload.get("id") or f"link-{uuid4().hex[:12]}")
    relation = str(payload.get("relation") or payload.get("type") or "related_to")
    source = str(payload.get("source") or "")
    target = str(payload.get("target") or "")

    if not source or not target:
        raise ValueError("Link must include source and target.")

    node_ids = {node.get("id") for node in read_collection(directory, "nodes")}
    if source not in node_ids or target not in node_ids:
        raise ValueError("Link source and target must reference existing nodes.")

    metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    information = payload.get("information") if isinstance(payload.get("information"), dict) else {}

    for key, value in payload.items():
        if key not in {"id", "relation", "source", "target", "metadata", "information", "type"}:
            information.setdefault(key, value)

    return {
        "id": link_id,
        "relation": relation,
        "source": source,
        "target": target,
        "metadata": metadata,
        "information": information,
    }


if __name__ == "__main__":
    SUBAGENT.start()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"Backend server running at http://{HOST}:{PORT}")
    print(f"Hello API available at http://{HOST}:{PORT}/api/hello")
    print(f"Projects workspace: {WORKSPACE_PATH}")
    print(f"Local subagent: {CONFIG.get('subagent', {}).get('model', 'disabled')} (requests logged to server output)")
    server.serve_forever()
