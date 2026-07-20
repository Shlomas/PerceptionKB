# Python Backend + TypeScript Client

This project has a tiny Python backend server and a TypeScript browser client.

## Start the backend

From the project root:

Create the local configuration once (it is intentionally ignored by Git):

```bash
cp backend/config.example.json backend/config.json
```

Set `llm.apiKey` in `backend/config.json`, or provide `GEMINI_API_KEY` in the
environment. Then start the server:

```bash
./scripts/run-backend.sh
```

The backend runs at:

```text
http://127.0.0.1:8000
```

The hello API is:

```text
http://127.0.0.1:8000/api/hello
```

The script first checks whether port `8000` is already in use. If it is, it
stops the previous listener and then starts the backend.

## Start the client

In a second terminal:

```bash
cd client
npm install
npm run dev
```

Open the hello page at:

```text
http://127.0.0.1:5173
```

The page calls the Python backend and shows the backend's hello message.

## Client views

The client opens with the `Perception View` tab. It contains a Three.js
canvas that renders a large node/link graph with GPU buffer geometry, which is
the right shape for scaling toward tens of thousands of nodes and links.

The `Conversation Map` tab is a branchable LLM chat rendered as a 2D message
graph. Every message points to its parent. Selecting a node shows the exact
ancestor path used as model context; `Split from here` starts the next user
message at that node without including later messages from the original path.
The conversation sidebar can create and switch between saved conversation
graphs.

Conversation data is stored under `workspace/conversations/{conversationId}`:

```text
conversation.json
state.json
messages/
  {messageId}.json
```

Each message file contains its id, parent message id, role, content, model,
token usage, and content/request statistics. `state.json` stores the focused
message, current path, aggregate statistics, model, flow direction, and canvas
scroll position.

The selected conversation path also supports local summarization. Mark a
beginning and end message in the path panel, then run the summary agent. Its
result is stored as a synthetic `summary` message with source-range metadata
and is rendered in purple. By default, the first message after the summarized
range is reparented to the summary; this can be disabled before running and
performed later with `Link remaining path`. Source messages are preserved as
their own branch.

The backend starts and warms the configured Ollama model in the background.
An amber/green/red status indicator shows whether the local subagent is
starting, ready, or unavailable.

The `Layer Explorer` tab renders the selected conversation and its profile-
scoped knowledge in 3D. Messages remain on the conversation plane. Each note
is placed at its category height and approximately around the centroid of all
messages it references, with deterministic spreading for multiple notes in the
same category. Notes may reference several messages, and typed connections may
join any note or message endpoints. The sidebar supports manual note and
connection creation; the same persistence API accepts `source.kind: "agent"`
for profile-local extraction agents.

Messages progress left-to-right on the mirrored X axis. Messages and notes are
rendered as thin outlined rectangles with stable compact identifiers. The same
identifier is used in the graph, creation controls, and editable inspector.
Knowledge planes use expanded visual spacing, and the POV selector moves the
camera directly between the conversation and category layers.

The bottom agent workbench can collect an ordered manual entity list or a
start/end range. Range resolution runs on the server and finds the shortest
path over message-parent links, note origins, and explicit knowledge
connections. The first available workbench agent is the configured local
summarizer. Its result is persisted as a synthetic summary message with token
usage, source entity references, and execution statistics. The runner returns
a generic `producedEntities` collection so future profile agents can produce
notes and connections through the same client workflow.

The profile also includes a `Conversation context importer`. Give it a path
relative to the selected repository (the default is `.agent/context/codex`)
and choose either the local model or the configured default LLM. It parses all
exported User/Assistant sections into real chat entities, preserves each source
conversation's parent order, and asks the selected model to extract categorized
knowledge entities and typed relations. Every extracted entity retains explicit
`derived_from` provenance to its imported source messages. Stable IDs make a
repeat import update the same entities rather than duplicate them.

Each conversation is also associated with a validated local code repository.
Choose or change its path in the Layer Explorer sidebar. New conversations use
`defaultRepositoryPath` from `backend/config.json`. The deterministic
`repository-scanner` agent creates stable `filesystem` entities for repository
folders/files and `codeStructure` entities for source declarations. Python is
parsed with its AST; common JavaScript/TypeScript and C-style declarations are
indexed without executing code. `contains` and `defines` connections retain
the repository hierarchy. Dependency, VCS, cache, workspace-data, build, and
compiled-output paths are excluded. Rerunning reconciles stale scanner output
without invoking an LLM.

The filesystem layer is hierarchical rather than a flat cloud. Its collapsed
state shows only top-level repository folders. Expanding a selected folder (or
double-clicking it) grows its rectangle into a translucent compound container
and lays out the next `contains` step inside it. Nested expansion grows all
ancestor containers so ownership remains visually explicit. The toolbar also
supports expand-all and collapse-all for the selected folder's complete
descendant subtree; expanding a folder moves the camera to that container
while higher knowledge layers remain behind the viewpoint. Hiding a knowledge
layer also hides every connection whose source or target belongs to that
layer.

The Code Structure layer uses the same hierarchy controls. Its collapsed view
shows one explicit script-scope entity per scanned source file. Expanding a
script reveals top-level declarations; classes contain their methods and class
variables, while functions/methods contain parameters, local variables, and
nested scopes. Python ownership is derived from the AST. JavaScript and
TypeScript ownership is tracked deterministically with lexical brace scopes.
Every symbol records its qualified name, owning scope name, scope entity ID,
file path, and source line.

Knowledge for multiple profiles coexists inside each conversation:

```text
notes/{profileId}/{noteId}.json
note-connections/{profileId}/{connectionId}.json
```

Profiles are hot-loaded from `profiles/{profileId}`. Edit `profile.json` to
change categories, heights, colors, or relation types. Every task-specific
agent lives below that profile's `agents/{agentId}/` directory with its own
`agent.json` and prompt/resources. This keeps profile evolution isolated and
does not require client or server code changes for manifest-only updates.

The LLM backend reads its Gemini endpoint, models, default model, and API key
from `backend/config.json`. The API key is not exposed to the browser:

```text
GET  /api/config
POST /api/chat
GET  /api/conversations
POST /api/conversations
GET  /api/conversations/{conversationId}/graph
POST /api/conversations/{conversationId}/messages
PUT  /api/conversations/{conversationId}/state
GET  /api/subagent/status
POST /api/subagents/summarize
POST /api/conversations/{conversationId}/subagents/run
PUT  /api/conversations/{conversationId}/repository
PUT  /api/conversations/{conversationId}/messages/{messageId}/parent
GET  /api/profiles/active
GET  /api/conversations/{conversationId}/knowledge
POST /api/conversations/{conversationId}/knowledge/notes
POST /api/conversations/{conversationId}/knowledge/connections
```

`POST /api/chat` accepts `{ "model": "...", "history": [...] }` and forwards
the complete selected branch history. Responses include input, cached-input,
and output token usage. The graph supports horizontal and vertical flow, and
message cards can be expanded through three doubling levels (`2×`, `4×`, and
`8×`) and collapsed one level at a time. Resizing keeps the card selected and
anchored in the viewport. `GEMINI_API_KEY` can override the configured key.

The conversation canvas includes zoom-in, zoom-out, and reset controls from
35% to 250%. Ctrl/Command + mouse wheel zooms around the pointer. Dragging an
empty area of the canvas pans the message graph. Zoom and pan position are
stored in the selected conversation's `state.json`.

Selecting a message also exposes `Change parent`. While that mode is active,
the next clicked message becomes its new parent. Both the client and backend
reject self-parenting and descendant-parent choices that would create a cycle.

The left sidebar lets you select an existing project or create a new one. When
a project is created, the backend creates a dedicated project folder with:

```text
project.json
schema.json
nodes/
links/
```

Each node and link is stored as its own JSON file. The file name is the graph
item id:

```text
nodes/{nodeId}
links/{linkId}
```

The `Backend Status` tab calls the Python `/api/hello` endpoint through the
Vite local dev proxy.

Project API endpoints:

```text
GET  /api/projects
POST /api/projects
GET  /api/projects/{projectId}/graph
PUT  /api/projects/{projectId}/graph
POST /api/projects/{projectId}/nodes
PUT  /api/projects/{projectId}/nodes/{nodeId}
POST /api/projects/{projectId}/links
PUT  /api/projects/{projectId}/links/{linkId}
POST /api/projects/{projectId}/graph/import
POST /api/projects/{projectId}/agents/design-summary
```

The graph endpoint stores and reads the project's `nodes/` and `links/`
folders.

The client renders only the selected project's saved graph data. Right-clicking
the graph opens the graph action menu. Creating or selecting a node/link opens a
right-side JSON editor; saving sends the JSON to the backend, and the backend
updates the project files.

Nodes use this shape:

```json
{
  "id": "node-id",
  "type": "feature",
  "metadata": {},
  "information": {}
}
```

Links use this shape:

```json
{
  "id": "link-id",
  "relation": "depends_on",
  "source": "source-node-id",
  "target": "target-node-id",
  "metadata": {},
  "information": {}
}
```

The sidebar includes a node type filter. Node types are rendered at different
z-axis heights in the graph. When editing a link, the right panel includes
source/target comboboxes and graph-picking buttons.

`/graph/import` accepts project-local JSON files and upserts nodes/links by id.
Files may contain `{ "nodes": [...], "links": [...] }` or arrays whose objects
can be inferred as nodes or links.

`/agents/design-summary` reads a markdown design-conversation summary from the
project folder, writes generated node/link JSON files into `agent-output/`, and
imports those files into the project graph.

## Project workspace configuration

The projects workspace path is configured in:

```text
backend/config.json
```

By default it is:

```json
{
  "workspacePath": "workspace",
  "defaultRepositoryPath": ".",
  "profilesPath": "profiles",
  "selectedProfile": "default",
  "subagent": {
    "enabled": true,
    "runtime": "ollama",
    "serveCommand": ["ollama", "serve"],
    "apiBaseUrl": "http://127.0.0.1:11434",
    "model": "qwen3.5:4b",
    "think": false,
    "startupTimeoutSeconds": 180,
    "requestTimeoutSeconds": 300,
    "options": {
      "temperature": 0.2
    }
  },
  "llm": {
    "provider": "google",
    "apiBaseUrl": "https://generativelanguage.googleapis.com/v1beta",
    "defaultModel": "gemini-3.5-flash",
    "models": [
      {
        "id": "gemini-3.5-flash",
        "displayName": "Gemini 3.5 Flash",
        "provider": "google"
      }
    ],
    "apiKey": "YOUR_API_KEY"
  }
}
```

Relative paths are resolved from the project root. With the default config,
projects are stored under:

```text
workspace/
```
