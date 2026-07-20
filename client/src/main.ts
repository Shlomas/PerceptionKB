import "./styles.css";
import type { GraphLink, GraphNode, GraphSelection } from "./perceptionView";
import type { KnowledgeNote, KnowledgeProfile, KnowledgeReference, NoteConnection, LayerSelection } from "./layerExplorer";
import type { Explore2Controller } from "./explore2View";
import { CHAT_LAYER_COLOR } from "./layerPalette";

type TabId = "perception" | "conversation" | "layers" | "explore2" | "status";

type ChatRole = "user" | "assistant" | "summary";

type TokenUsage = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
};

type ConversationMessage = {
  id: string;
  parentId: string | null;
  role: ChatRole;
  content: string;
  createdAt: number;
  usage?: TokenUsage;
  model?: string;
  synthetic?: boolean;
  summaryOf?: {
    startMessageId: string;
    endMessageId: string;
    continuationMessageId: string | null;
    relinked: boolean;
  };
  statistics?: Record<string, unknown>;
};

type ConversationSummary = {
  id: string;
  name: string;
  messageCount: number;
  repositoryPath?: string;
  updatedAt?: string;
};

type ConversationState = {
  focusedMessageId: string | null;
  currentPath: string[];
  model?: string;
  flow: "horizontal" | "vertical";
  statistics: TokenUsage & { messageCount?: number; branchCount?: number };
  scrollPosition?: { left: number; top: number };
  zoom?: number;
};

type ModelOption = {
  id: string;
  displayName: string;
};

type SubagentDescriptor = {
  id: string;
  displayName: string;
  description: string;
  acceptedEntityKinds: Array<"message" | "note">;
  producedEntityKinds: Array<"message" | "note" | "connection">;
  enabled: boolean;
  requiresSelection?: boolean;
  requiresRepository?: boolean;
  deterministic?: boolean;
  options?: { pathSuffix?: string; inferenceProvider?: "local" | "default" };
};

type Project = {
  id: string;
  name: string;
  nodeCount: number;
  linkCount: number;
};

type ProjectsResponse = {
  workspacePath: string;
  projects: Project[];
};

type GraphResponse = {
  project: Project;
  nodes: GraphNode[];
  links: GraphLink[];
};

type EditorState = {
  kind: "node" | "link";
  mode: "create" | "edit";
  text: string;
  error: string;
} | null;

type ContextMenuState = {
  x: number;
  y: number;
} | null;

const app = document.querySelector<HTMLDivElement>("#app");
let activeTab: TabId = "perception";
let destroyPerceptionView: (() => void) | undefined;
let destroyLayerExplorer: (() => void) | undefined;
let explore2Controller: Explore2Controller | undefined;
let renderVersion = 0;
let projects: Project[] = [];
let selectedProjectId = "";
let workspacePath = "";
let graphNodes: GraphNode[] = [];
let graphLinks: GraphLink[] = [];
let selectedGraphItem: GraphSelection | null = null;
let nodeTypeFilter = "all";
let linkEndpointPick: "source" | "target" | null = null;
let projectMessage = "Loading projects...";
let isCreatingProject = false;
let isRunningAgent = false;
let contextMenu: ContextMenuState = null;
let editor: EditorState = null;
let conversationMessages: ConversationMessage[] = [];
let selectedMessageId: string | null = null;
let branchFromMessageId: string | null = null;
let chatDraft = "";
let chatModels: ModelOption[] = [];
let selectedChatModel = "";
let isSendingChat = false;
let chatError = "";
let conversationFlow: "horizontal" | "vertical" = "horizontal";
let messageExpansionLevels = new Map<string, number>();
let conversationScroll = { left: 0, top: 0 };
let conversationZoom = 1;
let pendingMessageAnchor: { messageId: string; x: number; y: number } | null = null;
let changingParentForId: string | null = null;
let conversations: ConversationSummary[] = [];
let selectedConversationId = "";
let conversationWorkspacePath = "";
let conversationMessage = "Loading conversations…";
let isCreatingConversation = false;
let subagentStatus: "starting" | "ready" | "error" | "disabled" = "starting";
let subagentModel = "";
let subagentError = "";
let summarizeStartId: string | null = null;
let summarizeEndId: string | null = null;
let autoRelinkSummary = true;
let isSummarizing = false;
let activeKnowledgeProfile: KnowledgeProfile | null = null;
let knowledgeNotes: KnowledgeNote[] = [];
let knowledgeConnections: NoteConnection[] = [];
let visibleKnowledgeCategories = new Set<string>();
let selectedLayerItem: LayerSelection = null;
let knowledgeError = "";
let isSavingKnowledge = false;
let availableSubagents: SubagentDescriptor[] = [];
let selectedKnowledgeAgentId = "local-summarizer";
let knowledgeAgentSelectionMode: "manual" | "path" = "manual";
let manualAgentSelection: KnowledgeReference[] = [];
let agentPathStart: KnowledgeReference | null = null;
let agentPathEnd: KnowledgeReference | null = null;
let resolvedAgentSelection: KnowledgeReference[] = [];
let isRunningKnowledgeAgent = false;
let knowledgeAgentResult = "";
let layerFocusId = "all";
let agentSelectionConversationId = "";
let expandedFilesystemIds = new Set<string>();
let filesystemFocusRevision = 0;
let filesystemFocusId: string | null = null;
let expandedCodeStructureIds = new Set<string>();
let codeStructureFocusRevision = 0;
let codeStructureFocusId: string | null = null;
let expandedBehaviorIds = new Set<string>();
let behaviorFocusRevision = 0;
let behaviorFocusId: string | null = null;
let conversationImportPathSuffix = ".agent/context/codex";
let conversationImportProvider: "local" | "default" = "local";

function renderApp(): void {
  if (!app) {
    return;
  }

  renderVersion += 1;
  const currentRenderVersion = renderVersion;
  destroyPerceptionView?.();
  destroyPerceptionView = undefined;
  destroyLayerExplorer?.();
  destroyLayerExplorer = undefined;
  explore2Controller?.destroy();
  explore2Controller = undefined;

  app.innerHTML = `
    <div class="app-shell">
      <header class="top-bar">
        <div>
          <h1>Perception Workspace</h1>
          <p class="subtitle">${workspacePath || "Project workspace loading..."}</p>
        </div>
        <nav class="tabs" aria-label="Workspace views">
          <button class="tab" data-tab="perception" aria-selected="${activeTab === "perception"}">
            Perception View
          </button>
          <button class="tab" data-tab="conversation" aria-selected="${activeTab === "conversation"}">
            Conversation Map
          </button>
          <button class="tab" data-tab="layers" aria-selected="${activeTab === "layers"}">
            Layer Explorer
          </button>
          <button class="tab experimental-tab" data-tab="explore2" aria-selected="${activeTab === "explore2"}">
            Explore 2 <small>Experimental</small>
          </button>
          <button class="tab" data-tab="status" aria-selected="${activeTab === "status"}">
            Backend Status
          </button>
        </nav>
      </header>
      <main class="workspace">
        ${activeTab === "perception" ? renderPerceptionTab() : activeTab === "conversation" ? renderConversationTab() : activeTab === "layers" ? renderLayerExplorerTab() : activeTab === "explore2" ? renderExplore2Tab() : renderStatusTab()}
      </main>
      <div id="context-menu-root"></div>
    </div>
  `;

  document.querySelectorAll<HTMLButtonElement>(".tab").forEach((button) => {
    button.addEventListener("click", () => {
      activeTab = button.dataset.tab as TabId;
      closeContextMenu();
      renderApp();
      if (activeTab === "layers" || activeTab === "explore2") void loadKnowledge();
    });
  });

  bindProjectControls();
  bindEditorControls();
  bindAgentControls();
  bindFilterControls();
  bindLinkEndpointControls();
  bindGraphPanelMenu();
  bindConversationControls();
  bindLayerExplorerControls();

  if (activeTab === "perception") {
    const panel = document.querySelector<HTMLElement>("#perception-panel");
    if (panel) {
      void import("./perceptionView").then(({ mountPerceptionView }) => {
        if (activeTab === "perception" && currentRenderVersion === renderVersion) {
          destroyPerceptionView = mountPerceptionView(panel, {
            nodes: visibleNodes(),
            links: visibleLinks(),
            selected: selectedGraphItem,
            onSelectionChange: (selection) => {
              if (linkEndpointPick && selection?.kind === "node" && editor?.kind === "link") {
                updateLinkEditorEndpoint(linkEndpointPick, selection.id);
                linkEndpointPick = null;
                return;
              }

              selectedGraphItem = selection;
              closeContextMenu();
              if (selection) {
                openEditorForSelection(selection);
              } else {
                editor = null;
                renderApp();
              }
            },
            onContextMenu: (request) => {
              openContextMenu(request.clientX, request.clientY);
            },
          });
        }
      });
    }
  } else if (activeTab === "layers") {
    const panel = document.querySelector<HTMLElement>("#layer-explorer-panel");
    if (panel && activeKnowledgeProfile) {
      void import("./layerExplorer").then(({ mountLayerExplorer }) => {
        if (activeTab === "layers" && currentRenderVersion === renderVersion) {
          destroyLayerExplorer = mountLayerExplorer(panel, {
            messages: conversationMessages,
            notes: knowledgeNotes,
            connections: knowledgeConnections,
            profile: activeKnowledgeProfile!,
            visibleCategoryIds: visibleKnowledgeCategories,
            selected: selectedLayerItem,
            agentSelectedRefs: new Set((resolvedAgentSelection.length ? resolvedAgentSelection : knowledgeAgentSelectionMode === "manual" ? manualAgentSelection : [agentPathStart, agentPathEnd].filter(Boolean) as KnowledgeReference[]).map(entityReferenceKey)),
            focusLayerId: layerFocusId,
            expandedFilesystemIds,
            filesystemFocusRevision,
            filesystemFocusId,
            expandedCodeStructureIds,
            codeStructureFocusRevision,
            codeStructureFocusId,
            expandedBehaviorIds,
            behaviorFocusRevision,
            behaviorFocusId,
            onSelectionChange: (selection) => {
              selectedLayerItem = selection;
              if (selection?.kind === "message") selectedMessageId = selection.id;
              renderApp();
            },
            onToggleFilesystem: (noteId) => toggleFilesystemEntity(noteId),
            onToggleCodeStructure: (noteId) => toggleCodeStructureEntity(noteId),
            onToggleBehavior: (noteId) => toggleHierarchyEntity(noteId),
          });
        }
      });
    }
  } else if (activeTab === "explore2") {
    const panel = document.querySelector<HTMLElement>("#explore2-panel");
    if (panel && activeKnowledgeProfile) {
      void import("./explore2View").then(({ mountExplore2 }) => {
        if (activeTab === "explore2" && currentRenderVersion === renderVersion) {
          explore2Controller = mountExplore2(panel, {
            messages: conversationMessages,
            notes: knowledgeNotes,
            connections: knowledgeConnections,
            profile: activeKnowledgeProfile!,
            visibleCategoryIds: visibleKnowledgeCategories,
            selected: selectedLayerItem,
            expandedFilesystemIds,
            expandedCodeStructureIds,
            expandedBehaviorIds,
            focusLayerId: layerFocusId,
            focusEntityId: layerFocusId === "filesystem" ? filesystemFocusId : layerFocusId === "codeStructure" ? codeStructureFocusId : layerFocusId === "behaviorFlow" ? behaviorFocusId : null,
            onSelectionChange: (selection) => {
              selectedLayerItem = selection;
              if (selection?.kind === "message") selectedMessageId = selection.id;
              refreshExplore2SelectionUi();
            },
            onToggleHierarchy: (noteId) => toggleHierarchyEntity(noteId),
          });
        }
      });
    }
  } else if (activeTab === "status") {
    void loadHello();
  }
}

function renderConversationTab(): string {
  const history = selectedMessageId ? collectConversationHistory(selectedMessageId) : [];
  const selectedMessage = conversationMessages.find((message) => message.id === selectedMessageId);
  const usage = totalTokenUsage(history);
  const branchPoint = branchFromMessageId
    ? conversationMessages.find((message) => message.id === branchFromMessageId)
    : null;

  return `
    <section class="conversation-layout">
      <aside class="conversation-sidebar">
        <div class="conversation-intro">
          <span class="eyebrow">Branchable dialogue</span>
          <h2>Conversation map</h2>
          <p>Every reply becomes an entity. Select any entity to inspect its exact context or continue from that point.</p>
        </div>
        <form id="conversation-form" class="conversation-picker">
          <label for="conversation-select">Conversation</label>
          <select id="conversation-select" ${conversations.length === 0 || isSendingChat ? "disabled" : ""}>
            ${conversations.length ? conversations.map((conversation) => `<option value="${escapeHtml(conversation.id)}" ${conversation.id === selectedConversationId ? "selected" : ""}>${escapeHtml(conversation.name)} · ${conversation.messageCount}</option>`).join("") : `<option>No conversations yet</option>`}
          </select>
          <div class="new-conversation-row">
            <input id="conversation-name" type="text" placeholder="New conversation name" autocomplete="off" ${isCreatingConversation || isSendingChat ? "disabled" : ""} />
            <button type="submit" ${isCreatingConversation || isSendingChat ? "disabled" : ""}>Add</button>
          </div>
          <p>${escapeHtml(conversationMessage)}</p>
        </form>
        <label class="chat-field" for="chat-model">
          <span>Model</span>
          <select id="chat-model" ${isSendingChat ? "disabled" : ""}>
            ${chatModels.length ? chatModels.map((model) => `<option value="${escapeHtml(model.id)}" ${model.id === selectedChatModel ? "selected" : ""}>${escapeHtml(model.displayName)}</option>`).join("") : `<option>Loading configuration…</option>`}
          </select>
        </label>
        <div class="branch-notice ${branchPoint ? "visible" : ""}">
          <span>New branch after</span>
          <strong>${branchPoint ? escapeHtml(messagePreview(branchPoint.content, 70)) : ""}</strong>
          <button id="cancel-branch" type="button">Cancel</button>
        </div>
        <section class="summarizer-card">
          <header>
            <div><span class="subagent-indicator ${subagentStatus}"></span><strong>Local summary agent</strong></div>
            <small>${escapeHtml(subagentModel || subagentStatus)}</small>
          </header>
          <div class="summary-range">
            <span>Begin <strong>${escapeHtml(rangeMessageLabel(summarizeStartId))}</strong></span>
            <span>End <strong>${escapeHtml(rangeMessageLabel(summarizeEndId))}</strong></span>
          </div>
          <label class="summary-checkbox"><input id="auto-relink-summary" type="checkbox" ${autoRelinkSummary ? "checked" : ""} /> Link the remaining path to the summary</label>
          <button id="run-summary-agent" type="button" ${!canRunSummary() || subagentStatus !== "ready" || isSummarizing ? "disabled" : ""}>${isSummarizing ? "Summarizing…" : "Summarize selected range"}</button>
          ${subagentError ? `<p>${escapeHtml(subagentError)}</p>` : ""}
        </section>
        <div class="chat-composer">
          <textarea id="chat-draft" placeholder="Ask something…" ${isSendingChat ? "disabled" : ""}>${escapeHtml(chatDraft)}</textarea>
          <div class="composer-actions">
            <button id="send-chat" class="send-button" type="button" ${isSendingChat || !selectedConversationId || !chatDraft.trim() ? "disabled" : ""}>
              ${isSendingChat ? "Thinking…" : branchPoint ? "Send branch" : "Send message"}
            </button>
          </div>
          <p class="composer-hint">⌘/Ctrl + Enter to send</p>
          ${!selectedConversationId ? `<p class="chat-error neutral">Create a conversation before sending a message.</p>` : chatError ? `<p class="chat-error">${escapeHtml(chatError)}</p>` : ""}
        </div>
        <div class="history-summary">
          <div><span>Entities in context</span><strong>${history.length}</strong></div>
          <div><span>Total entities</span><strong>${conversationMessages.length}</strong></div>
          <div class="token-total"><span>Input tokens</span><strong>i:${usage.inputTokens.toLocaleString()}</strong></div>
          <div class="token-total"><span>Cached input</span><strong>c:${usage.cachedInputTokens.toLocaleString()}</strong></div>
          <div class="token-total"><span>Output tokens</span><strong>o:${usage.outputTokens.toLocaleString()}</strong></div>
        </div>
      </aside>
      <section class="conversation-main">
        <div class="conversation-toolbar">
          <div><span class="eyebrow">2D canvas</span><h3>Entity topology <span class="toolbar-ready ${subagentStatus}" title="Local subagent: ${escapeHtml(subagentStatus)}"></span></h3></div>
          <div class="toolbar-actions">
            <div class="zoom-controls" aria-label="Conversation zoom controls">
              <button type="button" data-zoom-action="out" aria-label="Zoom out" title="Zoom out">−</button>
              <button type="button" data-zoom-action="reset" aria-label="Reset zoom" title="Reset zoom">${Math.round(conversationZoom * 100)}%</button>
              <button type="button" data-zoom-action="in" aria-label="Zoom in" title="Zoom in">+</button>
            </div>
            <div class="flow-switch" aria-label="Conversation flow direction">
              <button type="button" data-flow="horizontal" aria-pressed="${conversationFlow === "horizontal"}">Horizontal</button>
              <button type="button" data-flow="vertical" aria-pressed="${conversationFlow === "vertical"}">Vertical</button>
            </div>
            <div class="legend"><span class="user-dot">User</span><span class="assistant-dot">Assistant</span></div>
          </div>
        </div>
        <div class="conversation-canvas">
          ${conversationMessages.length ? renderConversationGraph() : `<div class="conversation-empty"><div class="empty-orbit">✦</div><h3>Your ideas will branch here</h3><p>Send a message to create the first node.</p></div>`}
        </div>
        <aside class="thread-panel">
          <header><div><span class="eyebrow">Selected path</span><h3>Conversation context</h3></div><div class="thread-header-actions">${selectedMessageId ? `<button id="branch-message" type="button" ${isSendingChat ? "disabled" : ""}>Split from here</button><button id="change-message-parent" type="button">Change parent</button>` : ""}${selectedMessage?.role === "summary" && !selectedMessage.summaryOf?.relinked && selectedMessage.summaryOf?.continuationMessageId ? `<button id="link-summary-continuation" type="button">Link remaining path</button>` : ""}</div></header>
          ${selectedMessage ? `<div class="selected-entity-id"><span>Entity ID</span><code>${escapeHtml(selectedMessage.id)}</code></div>` : ""}
          ${changingParentForId ? `<div class="parent-change-notice"><span>Choose a new parent for <strong>${escapeHtml(rangeMessageLabel(changingParentForId))}</strong></span><button id="cancel-parent-change" type="button">Cancel</button></div>` : ""}
          <div class="thread-messages">
            ${history.length ? history.map((message) => `<article class="thread-message ${message.role} ${message.id === summarizeStartId ? "range-start" : ""} ${message.id === summarizeEndId ? "range-end" : ""}"><div class="thread-message-heading"><span>${messageRoleLabel(message)}</span><div><button type="button" data-range-start="${escapeHtml(message.id)}">Start</button><button type="button" data-range-end="${escapeHtml(message.id)}">End</button></div></div><p>${escapeHtml(message.content)}</p></article>`).join("") : `<p class="thread-placeholder">Select an entity to see the context sent to the model.</p>`}
          </div>
        </aside>
      </section>
    </section>
  `;
}

function renderLayerExplorerTab(): string {
  const profile = activeKnowledgeProfile;
  const selectedConversation = conversations.find((conversation) => conversation.id === selectedConversationId);
  const selectedNote = selectedLayerItem?.kind === "note" ? knowledgeNotes.find((note) => note.id === selectedLayerItem!.id) : null;
  const selectedMessage = selectedLayerItem?.kind === "message" ? conversationMessages.find((message) => message.id === selectedLayerItem!.id) : null;
  const selectedHierarchyNote = selectedNote && ["filesystem", "codeStructure", "behaviorFlow"].includes(selectedNote.categoryId) ? selectedNote : null;
  const selectedExpandedIds = hierarchyExpandedIds(selectedHierarchyNote?.categoryId);
  const expandableFilesystemIds = new Set(knowledgeConnections.filter((connection) => connection.relationId === "contains" && connection.source.kind === "note" && connection.target.kind === "note").map((connection) => connection.source.id));
  const selectedFilesystemSubtree = selectedHierarchyNote ? knowledgeSubtreeIds(selectedHierarchyNote.id) : new Set<string>();
  const selectedExpandableSubtree = Array.from(selectedFilesystemSubtree).filter((id) => expandableFilesystemIds.has(id));
  const selectedReference = selectedLayerItem ? `${selectedLayerItem.kind}:${selectedLayerItem.id}` : "";
  const selectedIdentity = selectedNote
    ? selectedNote.title
    : selectedMessage
      ? messagePreview(selectedMessage.content, 64)
      : "No entity selected";
  return `
    <section class="layer-explorer-layout">
      <aside class="layer-sidebar">
        <div class="conversation-intro"><span class="eyebrow">Profile-backed knowledge</span><h2>Layer explorer</h2><p>Conversation entities form the ground plane. Other entities are distributed around their origins at the height defined by their category.</p></div>
        <label class="layer-field"><span>Conversation</span><select id="layer-conversation-select" ${conversations.length ? "" : "disabled"}>${conversations.map((conversation) => `<option value="${escapeHtml(conversation.id)}" ${conversation.id === selectedConversationId ? "selected" : ""}>${escapeHtml(conversation.name)}</option>`).join("") || `<option>No conversations</option>`}</select></label>
        <form id="repository-path-form" class="repository-path-form"><label><span>Local code repository</span><input id="repository-path-input" value="${escapeHtml(selectedConversation?.repositoryPath ?? "")}" placeholder="/absolute/path/to/repository" ${selectedConversationId ? "" : "disabled"}/></label><button type="submit" ${selectedConversationId ? "" : "disabled"}>Use repository</button><small>The path is validated and stored with this conversation.</small></form>
        <div class="profile-summary"><span>Active profile</span><strong>${escapeHtml(profile?.displayName ?? "Loading…")}</strong><small>${escapeHtml(profile?.id ?? "")}</small></div>
        <div class="selected-origin"><span>Selected origin</span><strong>${escapeHtml(selectedIdentity)}</strong><small>Selection is reused by the creation controls below.</small></div>
        <fieldset class="category-filters"><legend>Visible layers</legend><label><input type="checkbox" data-category-visibility="chat" ${visibleKnowledgeCategories.has("chat") ? "checked" : ""}/><i style="background:${CHAT_LAYER_COLOR}"></i><span>Chat</span><small>z 0</small></label>${profile?.categories.map((category) => `<label><input type="checkbox" data-category-visibility="${escapeHtml(category.id)}" ${visibleKnowledgeCategories.has(category.id) ? "checked" : ""}/><i style="background:${escapeHtml(category.color)}"></i><span>${escapeHtml(category.displayName)}</span><small>z ${category.height}</small></label>`).join("") ?? ""}</fieldset>
        <details class="knowledge-creator" open>
          <summary>Add entity</summary>
          <form id="knowledge-note-form">
            <select id="knowledge-note-category" required>${profile?.categories.map((category) => `<option value="${escapeHtml(category.id)}">${escapeHtml(category.displayName)}</option>`).join("") ?? ""}</select>
            <input id="knowledge-note-title" placeholder="Entity title" required />
            <textarea id="knowledge-note-content" placeholder="Entity content" required></textarea>
            <label>Related entities<select id="knowledge-note-messages" multiple size="5" required>${conversationMessages.map((message) => `<option value="${escapeHtml(message.id)}" ${selectedLayerItem?.kind === "message" && message.id === selectedLayerItem.id ? "selected" : ""}>${escapeHtml(messagePreview(message.content, 56) || "Untitled entity")}</option>`).join("")}</select></label>
            <button type="submit" ${isSavingKnowledge || !selectedConversationId ? "disabled" : ""}>Create manual entity</button>
          </form>
        </details>
        <details class="knowledge-creator">
          <summary>Add connection</summary>
          <form id="knowledge-connection-form">
            <label>From<select id="knowledge-connection-source">${knowledgeEndpointOptions(selectedReference)}</select></label>
            <select id="knowledge-connection-relation">${profile?.relations.map((relation) => `<option value="${escapeHtml(relation.id)}">${escapeHtml(relation.displayName)}</option>`).join("") ?? ""}</select>
            <label>To<select id="knowledge-connection-target">${knowledgeEndpointOptions(undefined, selectedReference)}</select></label>
            <button type="submit" ${isSavingKnowledge || knowledgeNotes.length === 0 ? "disabled" : ""}>Create connection</button>
          </form>
        </details>
        ${knowledgeError ? `<p class="chat-error">${escapeHtml(knowledgeError)}</p>` : ""}
      </aside>
      <section class="layer-stage">
        <header><div><span class="eyebrow">3D knowledge space</span><h3>${(conversationMessages.length + knowledgeNotes.length).toLocaleString()} entities · ${knowledgeConnections.length.toLocaleString()} connections</h3></div><div class="layer-view-controls"><div class="filesystem-hierarchy-controls" aria-label="Hierarchy controls"><button id="expand-hierarchy-selected" type="button" ${selectedHierarchyNote && expandableFilesystemIds.has(selectedHierarchyNote.id) && !selectedExpandedIds.has(selectedHierarchyNote.id) ? "" : "disabled"}>Expand selected</button><button id="collapse-hierarchy-selected" type="button" ${selectedHierarchyNote && selectedExpandedIds.has(selectedHierarchyNote.id) ? "" : "disabled"}>Collapse selected</button><button id="expand-hierarchy-all" type="button" ${selectedHierarchyNote && selectedExpandableSubtree.some((id) => !selectedExpandedIds.has(id)) ? "" : "disabled"}>Expand all</button><button id="collapse-hierarchy-all" type="button" ${selectedHierarchyNote && selectedExpandableSubtree.some((id) => selectedExpandedIds.has(id)) ? "" : "disabled"}>Collapse all</button></div><label>Move POV to<select id="layer-focus-select"><option value="all" ${layerFocusId === "all" ? "selected" : ""}>Overview</option><option value="chat" ${layerFocusId === "chat" ? "selected" : ""}>Chat</option>${profile?.categories.map((category) => `<option value="${escapeHtml(category.id)}" ${layerFocusId === category.id ? "selected" : ""}>${escapeHtml(category.displayName)}</option>`).join("") ?? ""}</select></label><p>All = selected subtree · Double-click scopes · Wheel to zoom</p></div></header>
        <div id="layer-explorer-panel" class="layer-explorer-panel">${!selectedConversationId ? `<div class="conversation-empty"><h3>Select a conversation</h3></div>` : ""}</div>
      </section>
      <aside class="layer-inspector">
        <span class="eyebrow">Selection</span>
        ${selectedNote ? renderNoteInspector(selectedNote) : selectedMessage ? renderMessageInspector(selectedMessage) : `<div class="thread-placeholder">Select an entity in the 3D panel.</div>`}
        <div class="profile-agents"><span class="eyebrow">Profile agents</span>${profile?.agents.map((agent) => `<div><strong>${escapeHtml(agent.displayName)}</strong><small>${agent.enabled ? "enabled" : "disabled"} · ${escapeHtml(agent.task)}</small></div>`).join("") || `<p>No agents declared.</p>`}</div>
      </aside>
      ${renderKnowledgeAgentTray()}
    </section>
  `;
}

function renderExplore2Tab(): string {
  const profile = activeKnowledgeProfile;
  const selectedConversation = conversations.find((conversation) => conversation.id === selectedConversationId);
  const hierarchy = selectedHierarchyState();
  return `
    <section class="layer-explorer-layout explore2-layout">
      <aside class="layer-sidebar">
        <div class="conversation-intro"><span class="eyebrow">Experimental high-scale view</span><h2>Explore 2</h2><p>GPU-instanced entities and batched connections keep the scene responsive as the graph grows. Labels appear selectively so geometry remains legible.</p></div>
        <label class="layer-field"><span>Conversation</span><select id="layer-conversation-select" ${conversations.length ? "" : "disabled"}>${conversations.map((conversation) => `<option value="${escapeHtml(conversation.id)}" ${conversation.id === selectedConversationId ? "selected" : ""}>${escapeHtml(conversation.name)}</option>`).join("") || `<option>No conversations</option>`}</select></label>
        <form id="repository-path-form" class="repository-path-form"><label><span>Local code repository</span><input id="repository-path-input" value="${escapeHtml(selectedConversation?.repositoryPath ?? "")}" placeholder="/absolute/path/to/repository" ${selectedConversationId ? "" : "disabled"}/></label><button type="submit" ${selectedConversationId ? "" : "disabled"}>Use repository</button><small>The repository is shared with Layer Explorer and its agents.</small></form>
        <div class="profile-summary"><span>Active profile</span><strong>${escapeHtml(profile?.displayName ?? "Loading…")}</strong><small>${escapeHtml(profile?.id ?? "")}</small></div>
        <div class="selected-origin"><span>Selected entity</span><strong>${escapeHtml(selectedLayerIdentity())}</strong><small>Click an instance to inspect it; double-click a hierarchy scope to expand it.</small></div>
        <fieldset class="category-filters"><legend>Visible layers</legend><label><input type="checkbox" data-category-visibility="chat" ${visibleKnowledgeCategories.has("chat") ? "checked" : ""}/><i style="background:${CHAT_LAYER_COLOR}"></i><span>Chat</span><small>z 0</small></label>${profile?.categories.map((category) => `<label><input type="checkbox" data-category-visibility="${escapeHtml(category.id)}" ${visibleKnowledgeCategories.has(category.id) ? "checked" : ""}/><i style="background:${escapeHtml(category.color)}"></i><span>${escapeHtml(category.displayName)}</span><small>z ${category.height}</small></label>`).join("") ?? ""}</fieldset>
        <div class="explore2-note"><strong>Authoring is preserved</strong><p>Use Layer Explorer for bulk entity and connection creation. Edits, hierarchy controls, filters, repository scans, and subagents work here.</p></div>
        ${knowledgeError ? `<p class="chat-error">${escapeHtml(knowledgeError)}</p>` : ""}
      </aside>
      <section class="layer-stage">
        <header><div><span class="eyebrow">Instanced 3D knowledge space</span><h3>${(conversationMessages.length + knowledgeNotes.length).toLocaleString()} entities · ${knowledgeConnections.length.toLocaleString()} connections</h3></div><div class="layer-view-controls"><div class="filesystem-hierarchy-controls" aria-label="Hierarchy controls"><button id="expand-hierarchy-selected" type="button" ${hierarchy.canExpandSelected ? "" : "disabled"}>Expand selected</button><button id="collapse-hierarchy-selected" type="button" ${hierarchy.canCollapseSelected ? "" : "disabled"}>Collapse selected</button><button id="expand-hierarchy-all" type="button" ${hierarchy.canExpandAll ? "" : "disabled"}>Expand all</button><button id="collapse-hierarchy-all" type="button" ${hierarchy.canCollapseAll ? "" : "disabled"}>Collapse all</button></div><label>Move POV to<select id="layer-focus-select"><option value="all" ${layerFocusId === "all" ? "selected" : ""}>Overview</option><option value="chat" ${layerFocusId === "chat" ? "selected" : ""}>Chat</option>${profile?.categories.map((category) => `<option value="${escapeHtml(category.id)}" ${layerFocusId === category.id ? "selected" : ""}>${escapeHtml(category.displayName)}</option>`).join("") ?? ""}</select></label><p>Drag to orbit · wheel to zoom · double-click scopes</p></div></header>
        <div id="explore2-panel" class="layer-explorer-panel">${!selectedConversationId ? `<div class="conversation-empty"><h3>Select a conversation</h3></div>` : ""}</div>
      </section>
      <aside class="layer-inspector"><span class="eyebrow">Selection</span><div id="explore2-inspector-content">${renderSelectedLayerInspector()}</div><div class="profile-agents"><span class="eyebrow">Renderer strategy</span><div><strong>Instancing + semantic LOD</strong><small>One mesh per style group, one line buffer, and at most 220 persistent labels.</small></div></div></aside>
      ${renderKnowledgeAgentTray()}
    </section>`;
}

function renderSelectedLayerInspector(): string {
  const selectedNote = selectedLayerItem?.kind === "note" ? knowledgeNotes.find((note) => note.id === selectedLayerItem!.id) : null;
  const selectedMessage = selectedLayerItem?.kind === "message" ? conversationMessages.find((message) => message.id === selectedLayerItem!.id) : null;
  return selectedNote ? renderNoteInspector(selectedNote) : selectedMessage ? renderMessageInspector(selectedMessage) : `<div class="thread-placeholder">Select an entity in the 3D panel.</div>`;
}

function selectedLayerIdentity(): string {
  if (selectedLayerItem?.kind === "note") {
    const note = knowledgeNotes.find((item) => item.id === selectedLayerItem!.id);
    if (note) return note.title || "Untitled entity";
  }
  if (selectedLayerItem?.kind === "message") {
    const message = conversationMessages.find((item) => item.id === selectedLayerItem!.id);
    if (message) return messagePreview(message.content, 64) || "Untitled entity";
  }
  return "No entity selected";
}

function hierarchyExpandedIds(categoryId?: string): Set<string> {
  if (categoryId === "codeStructure") return expandedCodeStructureIds;
  if (categoryId === "behaviorFlow") return expandedBehaviorIds;
  return expandedFilesystemIds;
}

function selectedHierarchyState() {
  const selected = selectedLayerItem?.kind === "note" ? knowledgeNotes.find((note) => note.id === selectedLayerItem!.id) : null;
  const hierarchyNote = selected && ["filesystem", "codeStructure", "behaviorFlow"].includes(selected.categoryId) ? selected : null;
  const expanded = hierarchyExpandedIds(hierarchyNote?.categoryId);
  const expandable = new Set(knowledgeConnections.filter((connection) => connection.relationId === "contains" && connection.source.kind === "note" && connection.target.kind === "note").map((connection) => connection.source.id));
  const subtree = hierarchyNote ? Array.from(knowledgeSubtreeIds(hierarchyNote.id)).filter((id) => expandable.has(id)) : [];
  return {
    canExpandSelected: Boolean(hierarchyNote && expandable.has(hierarchyNote.id) && !expanded.has(hierarchyNote.id)),
    canCollapseSelected: Boolean(hierarchyNote && expanded.has(hierarchyNote.id)),
    canExpandAll: Boolean(hierarchyNote && subtree.some((id) => !expanded.has(id))),
    canCollapseAll: Boolean(hierarchyNote && subtree.some((id) => expanded.has(id))),
  };
}

function refreshExplore2SelectionUi(): void {
  if (activeTab !== "explore2") return;
  const identity = document.querySelector<HTMLElement>(".selected-origin strong");
  if (identity) identity.textContent = selectedLayerIdentity();
  const inspector = document.querySelector<HTMLElement>("#explore2-inspector-content");
  if (inspector) inspector.innerHTML = renderSelectedLayerInspector();
  const hierarchy = selectedHierarchyState();
  const states: Array<[string, boolean]> = [
    ["#expand-hierarchy-selected", hierarchy.canExpandSelected], ["#collapse-hierarchy-selected", hierarchy.canCollapseSelected],
    ["#expand-hierarchy-all", hierarchy.canExpandAll], ["#collapse-hierarchy-all", hierarchy.canCollapseAll],
  ];
  states.forEach(([selector, enabled]) => { const button = document.querySelector<HTMLButtonElement>(selector); if (button) button.disabled = !enabled; });
  const reference = selectedLayerItem ? { kind: selectedLayerItem.kind, id: selectedLayerItem.id } as KnowledgeReference : null;
  const addCurrent = document.querySelector<HTMLButtonElement>("#add-current-agent-entity");
  if (addCurrent) { addCurrent.disabled = !reference; addCurrent.textContent = `Add current: ${reference ? entityReferenceLabel(reference) : "none"}`; }
  ["#set-agent-path-start", "#set-agent-path-end"].forEach((selector) => { const button = document.querySelector<HTMLButtonElement>(selector); if (button) button.disabled = !reference; });
  bindSelectedLayerInspectorForms();
}

function bindSelectedLayerInspectorForms(): void {
  document.querySelector<HTMLFormElement>("#selected-note-form")?.addEventListener("submit", (event) => { event.preventDefault(); void updateSelectedKnowledgeNote(); });
  document.querySelector<HTMLFormElement>("#selected-message-form")?.addEventListener("submit", (event) => { event.preventDefault(); void updateSelectedLayerMessage(); });
}

function renderKnowledgeAgentTray(): string {
  const currentReference = selectedLayerItem ? { kind: selectedLayerItem.kind, id: selectedLayerItem.id } as KnowledgeReference : null;
  const selectedAgent = availableSubagents.find((agent) => agent.id === selectedKnowledgeAgentId);
  const selectedConversation = conversations.find((conversation) => conversation.id === selectedConversationId);
  const requiresSelection = selectedAgent?.requiresSelection !== false;
  const usesDefaultImporterModel = selectedAgent?.id === "conversation-context-importer" && conversationImportProvider === "default";
  const agentReady = Boolean(selectedAgent?.deterministic) || usesDefaultImporterModel || subagentStatus === "ready";
  const manualItems = manualAgentSelection.map((reference, index) => `<span class="agent-entity-chip">${escapeHtml(entityReferenceLabel(reference))}<button type="button" data-remove-agent-entity="${index}" aria-label="Remove ${escapeHtml(entityReferenceLabel(reference))}">×</button></span>`).join("");
  const pathLabel = `<span>${agentPathStart ? escapeHtml(entityReferenceLabel(agentPathStart)) : "Choose start"}</span><i>→ shortest connected path →</i><span>${agentPathEnd ? escapeHtml(entityReferenceLabel(agentPathEnd)) : "Choose end"}</span>`;
  const selectionReady = !requiresSelection || (knowledgeAgentSelectionMode === "manual" ? manualAgentSelection.length > 0 : Boolean(agentPathStart && agentPathEnd));
  const repositoryReady = !selectedAgent?.requiresRepository || Boolean(selectedConversation?.repositoryPath);
  const canRun = Boolean(selectedAgent?.enabled ?? true) && agentReady && repositoryReady && !isRunningKnowledgeAgent && selectionReady;
  const noSelectionInput = selectedAgent?.id === "conversation-context-importer"
    ? `<div class="repository-agent-input conversation-import-input"><label><span>Path under repository</span><input id="conversation-import-path" value="${escapeHtml(conversationImportPathSuffix)}" placeholder=".agent/context/codex" /></label><label><span>Inference model</span><select id="conversation-import-provider"><option value="local" ${conversationImportProvider === "local" ? "selected" : ""}>Local LLM</option><option value="default" ${conversationImportProvider === "default" ? "selected" : ""}>Configured default LLM</option></select></label><small>Every User/Assistant message is imported; the selected model extracts categorized entities and relations.</small></div>`
    : `<div class="repository-agent-input"><span>Repository</span><strong>${escapeHtml(selectedConversation?.repositoryPath ?? "Not selected")}</strong><small>Dependencies, VCS metadata, caches, and compiled outputs are excluded.</small></div>`;
  return `<aside class="knowledge-agent-tray">
    <div class="agent-tray-heading"><span class="toolbar-ready ${agentReady ? "ready" : subagentStatus}"></span><div><span class="eyebrow">Local agent workbench</span><strong>${selectedAgent?.deterministic ? "Deterministic · no LLM" : usesDefaultImporterModel ? "Configured default LLM" : subagentModel || "Local model"}</strong></div></div>
    <div class="agent-tray-config"><label>Subagent<select id="knowledge-agent-select">${availableSubagents.map((agent) => `<option value="${escapeHtml(agent.id)}" ${agent.id === selectedKnowledgeAgentId ? "selected" : ""} ${agent.enabled ? "" : "disabled"}>${escapeHtml(agent.displayName)}</option>`).join("") || `<option value="local-summarizer">Local conversation summarizer</option>`}</select></label>${requiresSelection ? `<div class="agent-mode-switch"><button type="button" data-agent-mode="manual" aria-pressed="${knowledgeAgentSelectionMode === "manual"}">Manual list</button><button type="button" data-agent-mode="path" aria-pressed="${knowledgeAgentSelectionMode === "path"}">Connected path</button></div>` : `<small class="agent-description">${escapeHtml(selectedAgent?.description ?? "")}</small>`}</div>
    <div class="agent-selection-builder">${requiresSelection ? knowledgeAgentSelectionMode === "manual" ? `<div class="agent-chip-list">${manualItems || `<small>No entities added.</small>`}</div><button type="button" id="add-current-agent-entity" ${currentReference ? "" : "disabled"}>Add current: ${currentReference ? escapeHtml(entityReferenceLabel(currentReference)) : "none"}</button>` : `<div class="agent-path-selection">${pathLabel}</div><div class="agent-path-actions"><button type="button" id="set-agent-path-start" ${currentReference ? "" : "disabled"}>Set current as start</button><button type="button" id="set-agent-path-end" ${currentReference ? "" : "disabled"}>Set current as end</button></div>` : noSelectionInput}</div>
    <div class="agent-run-area"><button id="run-knowledge-agent" type="button" ${canRun ? "" : "disabled"}>${isRunningKnowledgeAgent ? "Running…" : selectedAgent?.id === "repository-scanner" ? "Scan repository" : selectedAgent?.id === "behavior-flow-pilot" ? "Build behavior flow" : selectedAgent?.id === "conversation-context-importer" ? "Import conversations" : "Run subagent"}</button><small>${knowledgeAgentResult ? escapeHtml(knowledgeAgentResult) : resolvedAgentSelection.length ? `${resolvedAgentSelection.length} entities resolved` : selectedAgent?.requiresRepository && !repositoryReady ? "Choose a repository in the left sidebar first." : "The server resolves inputs and persists produced entities."}</small></div>
  </aside>`;
}

function renderNoteInspector(note: KnowledgeNote): string {
  const category = activeKnowledgeProfile?.categories.find((item) => item.id === note.categoryId);
  const relatedConnections = knowledgeConnections.filter((connection) => (connection.source.kind === "note" && connection.source.id === note.id) || (connection.target.kind === "note" && connection.target.id === note.id));
  return `<div class="entity-identity"><strong>${escapeHtml(note.title || "Untitled entity")}</strong><span>Entity</span></div><div class="selected-entity-id"><span>Entity ID</span><code>${escapeHtml(note.id)}</code></div><form id="selected-note-form" class="inspector-editor"><label>Category<select id="selected-note-category">${activeKnowledgeProfile?.categories.map((item) => `<option value="${escapeHtml(item.id)}" ${item.id === note.categoryId ? "selected" : ""}>${escapeHtml(item.displayName)}</option>`).join("") ?? ""}</select></label><label>Title<input id="selected-note-title" value="${escapeHtml(note.title)}" required /></label><label>Content<textarea id="selected-note-content" required>${escapeHtml(note.content)}</textarea></label><label>Related entities${note.source.kind === "agent" ? " (optional)" : ""}<select id="selected-note-messages" multiple size="6">${conversationMessages.map((message) => `<option value="${escapeHtml(message.id)}" ${note.messageIds.includes(message.id) ? "selected" : ""}>${escapeHtml(messagePreview(message.content, 56) || "Untitled entity")}</option>`).join("")}</select></label><button type="submit" ${isSavingKnowledge ? "disabled" : ""}>Save entity</button></form><span class="note-category" style="--note-color:${escapeHtml(category?.color ?? "#777")}">${escapeHtml(category?.displayName ?? note.categoryId)}</span><dl><dt>Connections</dt><dd>${relatedConnections.length}</dd><dt>Source</dt><dd>${escapeHtml(note.source.kind)}</dd></dl>`;
}

function renderMessageInspector(message: ConversationMessage): string {
  return `<div class="entity-identity"><strong>${escapeHtml(messagePreview(message.content, 70) || "Untitled entity")}</strong><span>Entity</span></div><div class="selected-entity-id"><span>Entity ID</span><code>${escapeHtml(message.id)}</code></div><form id="selected-message-form" class="inspector-editor"><label>Content<textarea id="selected-message-content" required>${escapeHtml(message.content)}</textarea></label><button type="submit">Save entity</button></form><dl><dt>Role</dt><dd>${escapeHtml(message.role)}</dd><dt>Connected entities</dt><dd>${knowledgeNotes.filter((note) => note.messageIds.includes(message.id)).length}</dd></dl>`;
}

function knowledgeEndpointOptions(preferredValue?: string, avoidValue?: string): string {
  const endpoints = [
    ...knowledgeNotes.map((note) => ({ value: `note:${note.id}`, label: note.title || "Untitled entity" })),
    ...conversationMessages.map((message) => ({ value: `message:${message.id}`, label: messagePreview(message.content, 56) || "Untitled entity" })),
  ];
  const selectedValue = preferredValue && endpoints.some((endpoint) => endpoint.value === preferredValue)
    ? preferredValue
    : endpoints.find((endpoint) => endpoint.value !== avoidValue)?.value;
  return endpoints.map((endpoint) => `<option value="${escapeHtml(endpoint.value)}" ${endpoint.value === selectedValue ? "selected" : ""}>${escapeHtml(endpoint.label)}</option>`).join("");
}

function entityReferenceKey(reference: KnowledgeReference): string {
  return `${reference.kind}:${reference.id}`;
}

function entityReferenceLabel(reference: KnowledgeReference): string {
  if (reference.kind === "message") {
    const message = conversationMessages.find((item) => item.id === reference.id);
    return message ? messagePreview(message.content, 52) || "Untitled entity" : "Unknown entity";
  }
  const note = knowledgeNotes.find((item) => item.id === reference.id);
  return note ? note.title || "Untitled entity" : "Unknown entity";
}

function renderConversationGraph(): string {
  const positions = layoutConversationGraph();
  const activeIds = new Set(selectedMessageId ? collectConversationHistory(selectedMessageId).map((message) => message.id) : []);
  const width = Math.max(760, ...Array.from(positions.values()).map((position) => position.x + position.width + 50));
  const height = Math.max(410, ...Array.from(positions.values()).map((position) => position.y + position.height + 50));
  const scaledWidth = Math.round(width * conversationZoom);
  const scaledHeight = Math.round(height * conversationZoom);
  const links = conversationMessages.filter((message) => message.parentId).map((message) => {
    const source = positions.get(message.parentId!);
    const target = positions.get(message.id);
    if (!source || !target) return "";
    const active = activeIds.has(message.id) && activeIds.has(message.parentId!);
    if (conversationFlow === "vertical") {
      const sourceX = source.x + source.width / 2;
      const targetX = target.x + target.width / 2;
      return `<path class="message-link ${active ? "active" : ""}" d="M ${sourceX} ${source.y + source.height} C ${sourceX} ${source.y + source.height + 40}, ${targetX} ${target.y - 40}, ${targetX} ${target.y}" />`;
    }
    const sourceY = source.y + source.height / 2;
    const targetY = target.y + target.height / 2;
    return `<path class="message-link ${active ? "active" : ""}" d="M ${source.x + source.width} ${sourceY} C ${source.x + source.width + 42} ${sourceY}, ${target.x - 42} ${targetY}, ${target.x} ${targetY}" />`;
  }).join("");
  const nodes = conversationMessages.map((message) => {
    const position = positions.get(message.id)!;
    const selected = message.id === selectedMessageId;
    const expansionLevel = messageExpansionLevels.get(message.id) ?? 0;
    const parentCandidateClass = changingParentForId
      ? (wouldCreateParentCycle(changingParentForId, message.id) ? "invalid-parent" : "parent-candidate")
      : "";
    const tokenLabel = message.usage ? `<span class="node-tokens">i:${message.usage.inputTokens} c:${message.usage.cachedInputTokens} o:${message.usage.outputTokens}</span>` : "";
    return `<foreignObject x="${position.x}" y="${position.y}" width="${position.width + 8}" height="${position.height + 8}"><div xmlns="http://www.w3.org/1999/xhtml" role="button" tabindex="0" class="message-node ${message.role} level-${expansionLevel} ${selected ? "selected" : ""} ${activeIds.has(message.id) ? "in-path" : ""} ${parentCandidateClass}" style="width:${position.width}px;height:${position.height}px" data-message-id="${escapeHtml(message.id)}"><div class="node-header"><span>${message.role === "user" ? "YOU" : message.role === "summary" ? "SUMMARY" : "AI"}</span>${tokenLabel}</div><p>${escapeHtml(message.content)}</p><div class="message-size-controls"><button type="button" data-resize-id="${escapeHtml(message.id)}" data-resize-direction="down" ${expansionLevel === 0 ? "disabled" : ""} title="Collapse one level">−</button><span>${2 ** expansionLevel}×</span><button type="button" data-resize-id="${escapeHtml(message.id)}" data-resize-direction="up" ${expansionLevel === 3 ? "disabled" : ""} title="Expand one level">+</button></div></div></foreignObject>`;
  }).join("");
  return `<div class="graph-scroll"><svg class="conversation-graph" width="${scaledWidth}" height="${scaledHeight}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Conversation entity graph"><defs><filter id="node-shadow"><feDropShadow dx="0" dy="8" stdDeviation="8" flood-opacity=".08"/></filter></defs>${links}${nodes}</svg></div>`;
}

function renderPerceptionTab(): string {
  const selectedProject = projects.find((project) => project.id === selectedProjectId);
  const selectedLabel = selectedGraphItem
    ? `${selectedGraphItem.kind}:${selectedGraphItem.id}`
    : "None";

  return `
    <section class="perception-layout ${editor ? "has-editor" : ""}">
      <aside class="project-sidebar" aria-label="Project selection">
        <form id="project-form" class="project-form">
          <label for="project-select">Project</label>
          <select id="project-select" ${projects.length === 0 ? "disabled" : ""}>
            ${
              projects.length === 0
                ? `<option>No projects yet</option>`
                : projects
                    .map(
                      (project) => `
                        <option value="${escapeHtml(project.id)}" ${project.id === selectedProjectId ? "selected" : ""}>
                          ${escapeHtml(project.name)}
                        </option>
                      `,
                    )
                    .join("")
            }
          </select>
          <div class="new-project-row">
            <input
              id="project-name"
              name="projectName"
              type="text"
              placeholder="New project name"
              autocomplete="off"
              ${isCreatingProject ? "disabled" : ""}
            />
            <button type="submit" ${isCreatingProject ? "disabled" : ""}>Add</button>
          </div>
        </form>
        <p class="project-message">${escapeHtml(projectMessage)}</p>
        <button
          id="run-design-agent"
          class="sidebar-action"
          type="button"
          ${selectedProject && !isRunningAgent ? "" : "disabled"}
        >
          ${isRunningAgent ? "Running agent..." : "Run design agent"}
        </button>
        <label class="filter-control" for="node-type-filter">
          <span>Node type</span>
          <select id="node-type-filter">
            ${nodeTypeOptions()
              .map(
                (type) =>
                  `<option value="${escapeHtml(type)}" ${type === nodeTypeFilter ? "selected" : ""}>${escapeHtml(type)}</option>`,
              )
              .join("")}
          </select>
        </label>
        <div class="metric-group">
          <div>
            <span class="metric-label">Selected</span>
            <strong>${escapeHtml(selectedLabel)}</strong>
          </div>
          <div>
            <span class="metric-label">Nodes</span>
            <strong>${(selectedProject?.nodeCount ?? graphNodes.length).toLocaleString()}</strong>
          </div>
          <div>
            <span class="metric-label">Links</span>
            <strong>${(selectedProject?.linkCount ?? graphLinks.length).toLocaleString()}</strong>
          </div>
          <div>
            <span class="metric-label">Renderer</span>
            <strong>Project data</strong>
          </div>
        </div>
      </aside>
      <section class="visual-panel" aria-label="3D graph panel">
        ${
          selectedProject
            ? `
                <div id="perception-panel" class="perception-panel"></div>
                ${
                  graphNodes.length === 0
                    ? `<div class="empty-panel overlay">Right-click to create the first node.</div>`
                    : ""
                }
              `
            : `<div class="empty-panel">Create a project to start storing nodes and links.</div>`
        }
      </section>
      ${editor ? renderEditor() : ""}
    </section>
  `;
}

function renderEditor(): string {
  if (!editor) {
    return "";
  }

  const title =
    editor.mode === "create"
      ? `Create ${editor.kind}`
      : `Edit ${editor.kind}`;

  return `
    <aside class="item-editor" aria-label="${title}">
      <header>
        <h2>${title}</h2>
        <button id="close-editor" type="button" aria-label="Close editor">Close</button>
      </header>
      ${editor.kind === "link" ? renderLinkControls() : ""}
      <textarea id="item-json" spellcheck="false">${escapeHtml(editor.text)}</textarea>
      ${editor.error ? `<p class="editor-error">${escapeHtml(editor.error)}</p>` : ""}
      <button id="save-item" type="button">Save</button>
    </aside>
  `;
}

function renderLinkControls(): string {
  const link = parseEditorJson();
  const source = typeof link?.source === "string" ? link.source : "";
  const target = typeof link?.target === "string" ? link.target : "";

  return `
    <div class="link-controls">
      ${renderNodeCombobox("source", source)}
      ${renderNodeCombobox("target", target)}
    </div>
  `;
}

function renderNodeCombobox(field: "source" | "target", value: string): string {
  return `
    <label>
      <span>${field}</span>
      <select id="link-${field}">
        <option value="">Select node</option>
        ${graphNodes
          .map(
            (node) => `
              <option value="${escapeHtml(node.id)}" ${node.id === value ? "selected" : ""}>
                ${escapeHtml(nodeLabel(node))}
              </option>
            `,
          )
          .join("")}
      </select>
      <button type="button" data-pick-endpoint="${field}">
        Pick in graph
      </button>
    </label>
  `;
}

function renderStatusTab(): string {
  return `
    <section class="status-page">
      <h2>Backend Status</h2>
      <p id="status">Loading backend message...</p>
    </section>
  `;
}

async function loadHello(): Promise<void> {
  const status = document.querySelector<HTMLParagraphElement>("#status");

  try {
    const response = await fetch("/api/hello");
    if (!response.ok) {
      throw new Error(`Backend returned ${response.status}`);
    }

    const data = (await response.json()) as { message: string };

    if (status) {
      status.textContent = data.message;
    }
  } catch {
    if (status) {
      status.textContent =
        "Could not reach the backend. Start it with: ./scripts/run-backend.sh";
    }
  }
}

async function loadProjects(): Promise<void> {
  try {
    const response = await fetch("/api/projects");
    if (!response.ok) {
      throw new Error(`Backend returned ${response.status}`);
    }

    const data = (await response.json()) as ProjectsResponse;
    projects = data.projects;
    workspacePath = data.workspacePath;

    if (!selectedProjectId || !projects.some((project) => project.id === selectedProjectId)) {
      selectedProjectId = projects[0]?.id ?? "";
    }

    projectMessage =
      projects.length > 0
        ? `Project folders are stored in ${data.workspacePath}`
        : "No projects yet. Create one to make its folder and graph files.";

    await loadGraph();
  } catch {
    projectMessage =
      "Could not load projects. Start the backend with: ./scripts/run-backend.sh";
    renderApp();
  }
}

async function loadGraph(): Promise<void> {
  if (!selectedProjectId) {
    graphNodes = [];
    graphLinks = [];
    renderApp();
    return;
  }

  try {
    const response = await fetch(`/api/projects/${encodeURIComponent(selectedProjectId)}/graph`);
    if (!response.ok) {
      throw new Error(`Backend returned ${response.status}`);
    }

    const data = (await response.json()) as GraphResponse;
    graphNodes = data.nodes;
    graphLinks = data.links;
    updateProjectCounts(data.project);
  } catch {
    projectMessage = "Could not load the selected project graph.";
  }

  renderApp();
}

function bindProjectControls(): void {
  const select = document.querySelector<HTMLSelectElement>("#project-select");
  const form = document.querySelector<HTMLFormElement>("#project-form");

  select?.addEventListener("change", () => {
    selectedProjectId = select.value;
    selectedGraphItem = null;
    editor = null;
    closeContextMenu();
    void loadGraph();
  });

  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    const input = document.querySelector<HTMLInputElement>("#project-name");
    const name = input?.value.trim() ?? "";

    if (!name) {
      projectMessage = "Enter a project name first.";
      renderApp();
      return;
    }

    void createProject(name);
  });
}

function bindEditorControls(): void {
  document.querySelector<HTMLButtonElement>("#close-editor")?.addEventListener("click", () => {
    editor = null;
    renderApp();
  });

  document.querySelector<HTMLButtonElement>("#save-item")?.addEventListener("click", () => {
    const textarea = document.querySelector<HTMLTextAreaElement>("#item-json");
    if (editor && textarea) {
      editor.text = textarea.value;
      void saveEditor();
    }
  });
}

function bindFilterControls(): void {
  document.querySelector<HTMLSelectElement>("#node-type-filter")?.addEventListener("change", (event) => {
    nodeTypeFilter = (event.target as HTMLSelectElement).value;
    selectedGraphItem = null;
    editor = null;
    renderApp();
  });
}

function bindLinkEndpointControls(): void {
  document.querySelector<HTMLSelectElement>("#link-source")?.addEventListener("change", (event) => {
    updateLinkEditorEndpoint("source", (event.target as HTMLSelectElement).value);
  });

  document.querySelector<HTMLSelectElement>("#link-target")?.addEventListener("change", (event) => {
    updateLinkEditorEndpoint("target", (event.target as HTMLSelectElement).value);
  });

  document.querySelectorAll<HTMLButtonElement>("[data-pick-endpoint]").forEach((button) => {
    button.addEventListener("click", () => {
      linkEndpointPick = button.dataset.pickEndpoint as "source" | "target";
      projectMessage = `Click a node in the graph to set link ${linkEndpointPick}.`;
      renderApp();
    });
  });
}

function bindAgentControls(): void {
  document.querySelector<HTMLButtonElement>("#run-design-agent")?.addEventListener("click", () => {
    void runDesignAgent();
  });
}

function bindGraphPanelMenu(): void {
  const panel = document.querySelector<HTMLElement>(".visual-panel");

  panel?.addEventListener("contextmenu", (event) => {
    if (activeTab !== "perception" || !selectedProjectId) {
      return;
    }

    event.preventDefault();
    openContextMenu(event.clientX, event.clientY);
  });
}

function bindConversationControls(): void {
  if (activeTab !== "conversation") return;

  const graphScroll = document.querySelector<HTMLElement>(".graph-scroll");
  if (graphScroll) {
    graphScroll.scrollLeft = conversationScroll.left;
    graphScroll.scrollTop = conversationScroll.top;
    conversationScroll = { left: graphScroll.scrollLeft, top: graphScroll.scrollTop };
    graphScroll.addEventListener("scroll", () => {
      conversationScroll = { left: graphScroll.scrollLeft, top: graphScroll.scrollTop };
    });
    restorePendingMessageAnchor(graphScroll);

    let dragState: { pointerId: number; x: number; y: number; left: number; top: number; moved: boolean } | null = null;
    let suppressNextCanvasClick = false;
    graphScroll.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || (event.target as Element).closest("button, input, select, textarea, .message-node p")) return;
      event.preventDefault();
      dragState = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        left: graphScroll.scrollLeft,
        top: graphScroll.scrollTop,
        moved: false,
      };
      graphScroll.setPointerCapture(event.pointerId);
      graphScroll.classList.add("is-panning");
    });
    graphScroll.addEventListener("pointermove", (event) => {
      if (!dragState || dragState.pointerId !== event.pointerId) return;
      if (Math.abs(event.clientX - dragState.x) > 3 || Math.abs(event.clientY - dragState.y) > 3) dragState.moved = true;
      graphScroll.scrollLeft = dragState.left - (event.clientX - dragState.x);
      graphScroll.scrollTop = dragState.top - (event.clientY - dragState.y);
      conversationScroll = { left: graphScroll.scrollLeft, top: graphScroll.scrollTop };
    });
    const endPan = (event: PointerEvent) => {
      if (!dragState || dragState.pointerId !== event.pointerId) return;
      suppressNextCanvasClick = dragState.moved;
      dragState = null;
      graphScroll.classList.remove("is-panning");
      if (graphScroll.hasPointerCapture(event.pointerId)) graphScroll.releasePointerCapture(event.pointerId);
      persistConversationState();
    };
    graphScroll.addEventListener("pointerup", endPan);
    graphScroll.addEventListener("pointercancel", endPan);
    graphScroll.addEventListener("click", (event) => {
      if (!suppressNextCanvasClick) return;
      suppressNextCanvasClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    graphScroll.addEventListener("wheel", (event) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      setConversationZoom(conversationZoom * factor, event.clientX, event.clientY);
    }, { passive: false });
  }

  document.querySelectorAll<HTMLButtonElement>("[data-zoom-action]").forEach((button) => {
    button.addEventListener("click", () => {
      const action = button.dataset.zoomAction;
      const nextZoom = action === "in" ? conversationZoom * 1.25 : action === "out" ? conversationZoom / 1.25 : 1;
      setConversationZoom(nextZoom);
    });
  });

  document.querySelectorAll<HTMLElement>("[data-message-id]").forEach((node) => {
    const selectNode = () => {
      const clickedMessageId = node.dataset.messageId ?? null;
      if (changingParentForId && clickedMessageId) {
        if (wouldCreateParentCycle(changingParentForId, clickedMessageId)) {
          chatError = "That entity cannot be the new parent because it would create a loop.";
          renderApp();
        } else {
          void changeMessageParent(changingParentForId, clickedMessageId);
        }
        return;
      }
      conversationScroll = {
        left: graphScroll?.scrollLeft ?? conversationScroll.left,
        top: graphScroll?.scrollTop ?? conversationScroll.top,
      };
      selectedMessageId = clickedMessageId;
      selectedLayerItem = clickedMessageId ? { kind: "message", id: clickedMessageId } : null;
      branchFromMessageId = null;
      renderApp();
      persistConversationState();
    };
    node.addEventListener("click", selectNode);
    node.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectNode();
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-resize-id]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const messageId = button.dataset.resizeId!;
      captureMessageAnchor(messageId, graphScroll);
      const currentLevel = messageExpansionLevels.get(messageId) ?? 0;
      const nextLevel = button.dataset.resizeDirection === "up"
        ? Math.min(3, currentLevel + 1)
        : Math.max(0, currentLevel - 1);
      if (nextLevel === 0) messageExpansionLevels.delete(messageId);
      else messageExpansionLevels.set(messageId, nextLevel);
      selectedMessageId = messageId;
      branchFromMessageId = null;
      renderApp();
      persistConversationState();
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-flow]").forEach((button) => {
    button.addEventListener("click", () => {
      conversationFlow = button.dataset.flow as "horizontal" | "vertical";
      conversationScroll = { left: 0, top: 0 };
      renderApp();
      persistConversationState();
    });
  });

  const draft = document.querySelector<HTMLTextAreaElement>("#chat-draft");
  draft?.addEventListener("input", () => {
    chatDraft = draft.value;
    const sendButton = document.querySelector<HTMLButtonElement>("#send-chat");
    if (sendButton) sendButton.disabled = isSendingChat || !selectedConversationId || !chatDraft.trim();
  });
  draft?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void sendChatMessage();
    }
  });

  document.querySelector<HTMLButtonElement>("#send-chat")?.addEventListener("click", () => void sendChatMessage());
  document.querySelector<HTMLButtonElement>("#branch-message")?.addEventListener("click", () => {
    if (!selectedMessageId) return;
    branchFromMessageId = selectedMessageId;
    chatDraft = "";
    renderApp();
    document.querySelector<HTMLTextAreaElement>("#chat-draft")?.focus();
  });
  document.querySelector<HTMLButtonElement>("#change-message-parent")?.addEventListener("click", () => {
    if (!selectedMessageId) return;
    changingParentForId = selectedMessageId;
    chatError = "";
    renderApp();
  });
  document.querySelector<HTMLButtonElement>("#cancel-parent-change")?.addEventListener("click", () => {
    changingParentForId = null;
    renderApp();
  });
  document.querySelector<HTMLButtonElement>("#cancel-branch")?.addEventListener("click", () => {
    branchFromMessageId = null;
    renderApp();
  });
  document.querySelector<HTMLSelectElement>("#chat-model")?.addEventListener("change", (event) => {
    selectedChatModel = (event.target as HTMLSelectElement).value;
    persistConversationState();
  });

  document.querySelector<HTMLSelectElement>("#conversation-select")?.addEventListener("change", (event) => {
    selectedConversationId = (event.target as HTMLSelectElement).value;
    void loadConversationGraph();
  });
  document.querySelector<HTMLFormElement>("#conversation-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = document.querySelector<HTMLInputElement>("#conversation-name")?.value.trim() ?? "";
    if (!name) {
      conversationMessage = "Enter a conversation name first.";
      renderApp();
      return;
    }
    void createConversation(name);
  });

  document.querySelectorAll<HTMLButtonElement>("[data-range-start]").forEach((button) => {
    button.addEventListener("click", () => {
      summarizeStartId = button.dataset.rangeStart ?? null;
      const history = selectedMessageId ? collectConversationHistory(selectedMessageId) : [];
      const startIndex = history.findIndex((message) => message.id === summarizeStartId);
      const endIndex = history.findIndex((message) => message.id === summarizeEndId);
      if (endIndex < startIndex) summarizeEndId = null;
      renderApp();
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-range-end]").forEach((button) => {
    button.addEventListener("click", () => {
      summarizeEndId = button.dataset.rangeEnd ?? null;
      renderApp();
    });
  });
  document.querySelector<HTMLInputElement>("#auto-relink-summary")?.addEventListener("change", (event) => {
    autoRelinkSummary = (event.target as HTMLInputElement).checked;
  });
  document.querySelector<HTMLButtonElement>("#run-summary-agent")?.addEventListener("click", () => {
    void runSummaryAgent();
  });
  document.querySelector<HTMLButtonElement>("#link-summary-continuation")?.addEventListener("click", () => {
    const summary = conversationMessages.find((message) => message.id === selectedMessageId);
    if (summary) void relinkSummaryContinuation(summary).catch((error) => {
      chatError = error instanceof Error ? error.message : "Unable to link the remaining path.";
      renderApp();
    });
  });
}

function bindLayerExplorerControls(): void {
  if (activeTab !== "layers" && activeTab !== "explore2") return;
  document.querySelector<HTMLSelectElement>("#layer-conversation-select")?.addEventListener("change", (event) => {
    selectedConversationId = (event.target as HTMLSelectElement).value;
    void loadConversationGraph().then(() => loadKnowledge());
  });
  document.querySelector<HTMLFormElement>("#repository-path-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveConversationRepository();
  });
  document.querySelectorAll<HTMLInputElement>("[data-category-visibility]").forEach((input) => {
    input.addEventListener("change", () => {
      const categoryId = input.dataset.categoryVisibility!;
      if (input.checked) visibleKnowledgeCategories.add(categoryId);
      else visibleKnowledgeCategories.delete(categoryId);
      if (activeTab === "explore2") explore2Controller?.setVisibleCategories(visibleKnowledgeCategories);
      else renderApp();
    });
  });
  document.querySelector<HTMLSelectElement>("#layer-focus-select")?.addEventListener("change", (event) => {
    layerFocusId = (event.target as HTMLSelectElement).value;
    if (activeTab === "explore2") explore2Controller?.focusLayer(layerFocusId);
    else renderApp();
  });
  document.querySelector<HTMLButtonElement>("#expand-hierarchy-selected")?.addEventListener("click", () => {
    if (selectedLayerItem?.kind === "note") toggleHierarchyEntity(selectedLayerItem.id, true);
  });
  document.querySelector<HTMLButtonElement>("#collapse-hierarchy-selected")?.addEventListener("click", () => {
    if (selectedLayerItem?.kind === "note") toggleHierarchyEntity(selectedLayerItem.id, false);
  });
  document.querySelector<HTMLButtonElement>("#expand-hierarchy-all")?.addEventListener("click", () => {
    const expandableIds = new Set(knowledgeConnections.filter((connection) => connection.relationId === "contains" && connection.source.kind === "note" && connection.target.kind === "note").map((connection) => connection.source.id));
    if (selectedLayerItem?.kind !== "note") return;
    const selected = knowledgeNotes.find((note) => note.id === selectedLayerItem!.id);
    if (!selected || !["filesystem", "codeStructure", "behaviorFlow"].includes(selected.categoryId)) return;
    const expandedIds = hierarchyExpandedIds(selected.categoryId);
    knowledgeSubtreeIds(selectedLayerItem.id).forEach((id) => { if (expandableIds.has(id)) expandedIds.add(id); });
    layerFocusId = selected.categoryId;
    if (selected.categoryId === "codeStructure") {
      codeStructureFocusId = selected.id;
      codeStructureFocusRevision += 1;
    } else if (selected.categoryId === "filesystem") {
      filesystemFocusId = selected.id;
      filesystemFocusRevision += 1;
    } else {
      behaviorFocusId = selected.id;
      behaviorFocusRevision += 1;
    }
    renderApp();
  });
  document.querySelector<HTMLButtonElement>("#collapse-hierarchy-all")?.addEventListener("click", () => {
    if (selectedLayerItem?.kind !== "note") return;
    const selected = knowledgeNotes.find((note) => note.id === selectedLayerItem!.id);
    if (!selected || !["filesystem", "codeStructure", "behaviorFlow"].includes(selected.categoryId)) return;
    const expandedIds = hierarchyExpandedIds(selected.categoryId);
    knowledgeSubtreeIds(selectedLayerItem.id).forEach((id) => expandedIds.delete(id));
    renderApp();
  });
  document.querySelector<HTMLFormElement>("#knowledge-note-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void createKnowledgeNote();
  });
  document.querySelector<HTMLFormElement>("#knowledge-connection-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void createKnowledgeConnection();
  });
  document.querySelector<HTMLFormElement>("#selected-note-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void updateSelectedKnowledgeNote();
  });
  document.querySelector<HTMLFormElement>("#selected-message-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void updateSelectedLayerMessage();
  });
  document.querySelector<HTMLSelectElement>("#knowledge-agent-select")?.addEventListener("change", (event) => {
    selectedKnowledgeAgentId = (event.target as HTMLSelectElement).value;
    const descriptor = availableSubagents.find((agent) => agent.id === selectedKnowledgeAgentId);
    if (descriptor?.id === "conversation-context-importer") {
      conversationImportPathSuffix = descriptor.options?.pathSuffix ?? conversationImportPathSuffix;
      conversationImportProvider = descriptor.options?.inferenceProvider ?? conversationImportProvider;
    }
    knowledgeAgentResult = "";
    resolvedAgentSelection = [];
    renderApp();
  });
  document.querySelector<HTMLSelectElement>("#conversation-import-provider")?.addEventListener("change", (event) => {
    conversationImportProvider = (event.target as HTMLSelectElement).value as "local" | "default";
    renderApp();
  });
  document.querySelector<HTMLInputElement>("#conversation-import-path")?.addEventListener("change", (event) => {
    conversationImportPathSuffix = (event.target as HTMLInputElement).value.trim() || ".agent/context/codex";
  });
  document.querySelectorAll<HTMLButtonElement>("[data-agent-mode]").forEach((button) => {
    button.addEventListener("click", () => {
      knowledgeAgentSelectionMode = button.dataset.agentMode as "manual" | "path";
      resolvedAgentSelection = [];
      knowledgeAgentResult = "";
      renderApp();
    });
  });
  document.querySelector<HTMLButtonElement>("#add-current-agent-entity")?.addEventListener("click", () => {
    if (!selectedLayerItem) return;
    const reference = { kind: selectedLayerItem.kind, id: selectedLayerItem.id } as KnowledgeReference;
    if (!manualAgentSelection.some((item) => entityReferenceKey(item) === entityReferenceKey(reference))) manualAgentSelection.push(reference);
    resolvedAgentSelection = [];
    renderApp();
  });
  document.querySelectorAll<HTMLButtonElement>("[data-remove-agent-entity]").forEach((button) => {
    button.addEventListener("click", () => {
      manualAgentSelection.splice(Number(button.dataset.removeAgentEntity), 1);
      resolvedAgentSelection = [];
      renderApp();
    });
  });
  document.querySelector<HTMLButtonElement>("#set-agent-path-start")?.addEventListener("click", () => {
    if (!selectedLayerItem) return;
    agentPathStart = { kind: selectedLayerItem.kind, id: selectedLayerItem.id } as KnowledgeReference;
    resolvedAgentSelection = [];
    renderApp();
  });
  document.querySelector<HTMLButtonElement>("#set-agent-path-end")?.addEventListener("click", () => {
    if (!selectedLayerItem) return;
    agentPathEnd = { kind: selectedLayerItem.kind, id: selectedLayerItem.id } as KnowledgeReference;
    resolvedAgentSelection = [];
    renderApp();
  });
  document.querySelector<HTMLButtonElement>("#run-knowledge-agent")?.addEventListener("click", () => void runKnowledgeAgent());
}

function toggleFilesystemEntity(noteId: string, expand?: boolean): void {
  toggleHierarchyEntity(noteId, expand);
}

function toggleCodeStructureEntity(noteId: string, expand?: boolean): void {
  toggleHierarchyEntity(noteId, expand);
}

function toggleHierarchyEntity(noteId: string, expand?: boolean): void {
  const note = knowledgeNotes.find((item) => item.id === noteId);
  if (!note || !["filesystem", "codeStructure", "behaviorFlow"].includes(note.categoryId)) return;
  const expandedIds = hierarchyExpandedIds(note.categoryId);
  const shouldExpand = expand ?? !expandedIds.has(noteId);
  const hasChildren = knowledgeConnections.some((connection) => connection.relationId === "contains" && connection.source.kind === "note" && connection.source.id === noteId && connection.target.kind === "note");
  if (shouldExpand && !hasChildren) return;
  if (shouldExpand) expandedIds.add(noteId);
  else expandedIds.delete(noteId);
  selectedLayerItem = { kind: "note", id: noteId };
  layerFocusId = note.categoryId;
  if (shouldExpand) {
    if (note.categoryId === "codeStructure") {
      codeStructureFocusId = noteId;
      codeStructureFocusRevision += 1;
    } else if (note.categoryId === "filesystem") {
      filesystemFocusId = noteId;
      filesystemFocusRevision += 1;
    } else {
      behaviorFocusId = noteId;
      behaviorFocusRevision += 1;
    }
  }
  renderApp();
}

function knowledgeSubtreeIds(rootId: string): Set<string> {
  const children = new Map<string, string[]>();
  knowledgeConnections.forEach((connection) => {
    if (connection.relationId !== "contains" || connection.source.kind !== "note" || connection.target.kind !== "note") return;
    const current = children.get(connection.source.id);
    if (current) current.push(connection.target.id);
    else children.set(connection.source.id, [connection.target.id]);
  });
  const result = new Set<string>();
  const queue = [rootId];
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index];
    if (result.has(current)) continue;
    result.add(current);
    queue.push(...(children.get(current) ?? []));
  }
  return result;
}

async function loadKnowledge(): Promise<void> {
  if (!selectedConversationId) {
    knowledgeNotes = [];
    knowledgeConnections = [];
    renderApp();
    return;
  }
  try {
    const response = await fetch(`/api/conversations/${encodeURIComponent(selectedConversationId)}/knowledge`);
    const payload = (await response.json()) as { profile?: KnowledgeProfile; notes?: KnowledgeNote[]; connections?: NoteConnection[]; error?: string };
    if (!response.ok || !payload.profile) throw new Error(payload.error ?? "Unable to load profile knowledge.");
    const profileChanged = activeKnowledgeProfile?.id !== payload.profile.id;
    activeKnowledgeProfile = payload.profile;
    knowledgeNotes = payload.notes ?? [];
    knowledgeConnections = payload.connections ?? [];
    const currentNoteIds = new Set(knowledgeNotes.map((note) => note.id));
    expandedFilesystemIds = new Set(Array.from(expandedFilesystemIds).filter((id) => currentNoteIds.has(id)));
    expandedCodeStructureIds = new Set(Array.from(expandedCodeStructureIds).filter((id) => currentNoteIds.has(id)));
    expandedBehaviorIds = new Set(Array.from(expandedBehaviorIds).filter((id) => currentNoteIds.has(id)));
    if (profileChanged || visibleKnowledgeCategories.size === 0) {
      visibleKnowledgeCategories = new Set(["chat", ...payload.profile.categories.map((category) => category.id)]);
    }
    if (selectedLayerItem?.kind === "note" && !knowledgeNotes.some((note) => note.id === selectedLayerItem!.id)) selectedLayerItem = null;
    knowledgeError = "";
  } catch (error) {
    knowledgeError = error instanceof Error ? error.message : "Unable to load profile knowledge.";
  }
  if (activeTab === "layers" || activeTab === "explore2") renderApp();
}

async function createKnowledgeNote(): Promise<void> {
  if (!selectedConversationId || !activeKnowledgeProfile) return;
  const categoryId = document.querySelector<HTMLSelectElement>("#knowledge-note-category")?.value ?? "";
  const title = document.querySelector<HTMLInputElement>("#knowledge-note-title")?.value.trim() ?? "";
  const content = document.querySelector<HTMLTextAreaElement>("#knowledge-note-content")?.value.trim() ?? "";
  const messageSelect = document.querySelector<HTMLSelectElement>("#knowledge-note-messages");
  const messageIds = Array.from(messageSelect?.selectedOptions ?? []).map((option) => option.value);
  if (!title || !content || !messageIds.length) {
    knowledgeError = "An entity needs a title, content, and at least one related entity.";
    renderApp();
    return;
  }
  isSavingKnowledge = true;
  renderApp();
  try {
    const response = await fetch(`/api/conversations/${encodeURIComponent(selectedConversationId)}/knowledge/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profileId: activeKnowledgeProfile.id, categoryId, title, content, messageIds, source: { kind: "manual" } }),
    });
    const payload = (await response.json()) as { note?: KnowledgeNote; error?: string };
    if (!response.ok || !payload.note) throw new Error(payload.error ?? "Unable to save entity.");
    knowledgeNotes.push(payload.note);
    selectedLayerItem = { kind: "note", id: payload.note.id };
    knowledgeError = "";
  } catch (error) {
    knowledgeError = error instanceof Error ? error.message : "Unable to save entity.";
  } finally {
    isSavingKnowledge = false;
    renderApp();
  }
}

async function createKnowledgeConnection(): Promise<void> {
  if (!selectedConversationId || !activeKnowledgeProfile) return;
  const sourceValue = document.querySelector<HTMLSelectElement>("#knowledge-connection-source")?.value ?? "";
  const targetValue = document.querySelector<HTMLSelectElement>("#knowledge-connection-target")?.value ?? "";
  const relationId = document.querySelector<HTMLSelectElement>("#knowledge-connection-relation")?.value ?? "";
  if (!sourceValue || !targetValue || sourceValue === targetValue) {
    knowledgeError = "Choose two different endpoints for the connection.";
    renderApp();
    return;
  }
  const toReference = (value: string) => { const [kind, ...idParts] = value.split(":"); return { kind: kind as "note" | "message", id: idParts.join(":") }; };
  const relation = activeKnowledgeProfile.relations.find((item) => item.id === relationId);
  isSavingKnowledge = true;
  renderApp();
  try {
    const response = await fetch(`/api/conversations/${encodeURIComponent(selectedConversationId)}/knowledge/connections`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profileId: activeKnowledgeProfile.id, relationId, source: toReference(sourceValue), target: toReference(targetValue), directed: relation?.directed ?? true, sourceInfo: { kind: "manual" } }),
    });
    const payload = (await response.json()) as { connection?: NoteConnection; error?: string };
    if (!response.ok || !payload.connection) throw new Error(payload.error ?? "Unable to save connection.");
    knowledgeConnections.push(payload.connection);
    knowledgeError = "";
  } catch (error) {
    knowledgeError = error instanceof Error ? error.message : "Unable to save connection.";
  } finally {
    isSavingKnowledge = false;
    renderApp();
  }
}

async function updateSelectedKnowledgeNote(): Promise<void> {
  if (!selectedConversationId || !activeKnowledgeProfile || selectedLayerItem?.kind !== "note") return;
  const note = knowledgeNotes.find((item) => item.id === selectedLayerItem!.id);
  if (!note) return;
  const categoryId = document.querySelector<HTMLSelectElement>("#selected-note-category")?.value ?? note.categoryId;
  const title = document.querySelector<HTMLInputElement>("#selected-note-title")?.value.trim() ?? "";
  const content = document.querySelector<HTMLTextAreaElement>("#selected-note-content")?.value.trim() ?? "";
  const messageIds = Array.from(document.querySelector<HTMLSelectElement>("#selected-note-messages")?.selectedOptions ?? []).map((option) => option.value);
  if (!title || !content || (note.source.kind === "manual" && !messageIds.length)) {
    knowledgeError = "A manual entity needs a title, content, and at least one related entity.";
    renderApp();
    return;
  }
  isSavingKnowledge = true;
  renderApp();
  try {
    const response = await fetch(`/api/conversations/${encodeURIComponent(selectedConversationId)}/knowledge/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: note.id, profileId: activeKnowledgeProfile.id, categoryId, title, content, messageIds, source: note.source, confidence: note.confidence, metadata: note.metadata }),
    });
    const payload = (await response.json()) as { note?: KnowledgeNote; error?: string };
    if (!response.ok || !payload.note) throw new Error(payload.error ?? "Unable to update entity.");
    knowledgeNotes = knowledgeNotes.map((item) => item.id === note.id ? payload.note! : item);
    knowledgeError = "";
  } catch (error) {
    knowledgeError = error instanceof Error ? error.message : "Unable to update entity.";
  } finally {
    isSavingKnowledge = false;
    renderApp();
  }
}

async function updateSelectedLayerMessage(): Promise<void> {
  if (!selectedConversationId || selectedLayerItem?.kind !== "message") return;
  const message = conversationMessages.find((item) => item.id === selectedLayerItem!.id);
  const content = document.querySelector<HTMLTextAreaElement>("#selected-message-content")?.value.trim() ?? "";
  if (!message || !content) {
    knowledgeError = "Entity content cannot be empty.";
    renderApp();
    return;
  }
  isSavingKnowledge = true;
  renderApp();
  try {
    message.content = content;
    await saveConversationMessage(message);
    knowledgeError = "";
  } catch (error) {
    knowledgeError = error instanceof Error ? error.message : "Unable to update entity.";
  } finally {
    isSavingKnowledge = false;
    renderApp();
  }
}

async function saveConversationRepository(): Promise<void> {
  if (!selectedConversationId) return;
  const repositoryPath = document.querySelector<HTMLInputElement>("#repository-path-input")?.value.trim() ?? "";
  if (!repositoryPath) {
    knowledgeError = "Enter a local repository path.";
    renderApp();
    return;
  }
  try {
    const response = await fetch(`/api/conversations/${encodeURIComponent(selectedConversationId)}/repository`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repositoryPath }),
    });
    const payload = (await response.json()) as { conversation?: ConversationSummary; error?: string };
    if (!response.ok || !payload.conversation) throw new Error(payload.error ?? "Unable to associate the repository.");
    conversations = conversations.map((conversation) => conversation.id === payload.conversation!.id ? payload.conversation! : conversation);
    knowledgeError = "";
    knowledgeAgentResult = "Repository associated with this conversation.";
  } catch (error) {
    knowledgeError = error instanceof Error ? error.message : "Unable to associate the repository.";
  }
  renderApp();
}

async function loadConversations(): Promise<void> {
  try {
    const response = await fetch("/api/conversations");
    const payload = (await response.json()) as { workspacePath?: string; conversations?: ConversationSummary[]; error?: string };
    if (!response.ok) throw new Error(payload.error ?? "Unable to load conversations.");
    conversations = payload.conversations ?? [];
    conversationWorkspacePath = payload.workspacePath ?? "";
    if (!selectedConversationId || !conversations.some((item) => item.id === selectedConversationId)) {
      selectedConversationId = conversations[0]?.id ?? "";
    }
    conversationMessage = conversations.length
      ? `Saved in ${conversationWorkspacePath}`
      : "Create a conversation to start a saved entity graph.";
    await loadConversationGraph();
  } catch (error) {
    conversationMessage = error instanceof Error ? error.message : "Unable to load conversations.";
    renderApp();
  }
}

async function loadConversationGraph(): Promise<void> {
  if (agentSelectionConversationId !== selectedConversationId) {
    agentSelectionConversationId = selectedConversationId;
    manualAgentSelection = [];
    agentPathStart = null;
    agentPathEnd = null;
    resolvedAgentSelection = [];
    knowledgeAgentResult = "";
    expandedFilesystemIds.clear();
    filesystemFocusId = null;
    filesystemFocusRevision += 1;
    expandedCodeStructureIds.clear();
    codeStructureFocusId = null;
    codeStructureFocusRevision += 1;
    expandedBehaviorIds.clear();
    behaviorFocusId = null;
    behaviorFocusRevision += 1;
  }
  messageExpansionLevels.clear();
  conversationScroll = { left: 0, top: 0 };
  conversationZoom = 1;
  pendingMessageAnchor = null;
  changingParentForId = null;
  branchFromMessageId = null;
  summarizeStartId = null;
  summarizeEndId = null;
  chatDraft = "";
  chatError = "";
  if (!selectedConversationId) {
    conversationMessages = [];
    selectedMessageId = null;
    renderApp();
    return;
  }
  try {
    const response = await fetch(`/api/conversations/${encodeURIComponent(selectedConversationId)}/graph`);
    const payload = (await response.json()) as {
      messages?: Array<Omit<ConversationMessage, "parentId"> & { parentMessageId: string | null }>;
      state?: ConversationState;
      conversation?: ConversationSummary;
      error?: string;
    };
    if (!response.ok) throw new Error(payload.error ?? "Unable to load the conversation graph.");
    conversationMessages = (payload.messages ?? []).map(({ parentMessageId, ...message }) => ({ ...message, parentId: parentMessageId }));
    const storedFocus = payload.state?.focusedMessageId;
    selectedMessageId = storedFocus && conversationMessages.some((message) => message.id === storedFocus)
      ? storedFocus
      : conversationMessages.find((message) => message.parentId === null)?.id ?? conversationMessages[0]?.id ?? null;
    selectedLayerItem = selectedMessageId ? { kind: "message", id: selectedMessageId } : null;
    if (payload.state?.model && chatModels.some((model) => model.id === payload.state!.model)) selectedChatModel = payload.state.model;
    conversationFlow = payload.state?.flow ?? "horizontal";
    conversationScroll = storedFocus ? payload.state?.scrollPosition ?? { left: 0, top: 0 } : { left: 0, top: 0 };
    conversationZoom = Math.min(2.5, Math.max(0.35, payload.state?.zoom ?? 1));
    if (payload.conversation) {
      conversations = conversations.map((item) => item.id === payload.conversation!.id ? payload.conversation! : item);
    }
    renderApp();
    if (!storedFocus && selectedMessageId) persistConversationState();
  } catch (error) {
    chatError = error instanceof Error ? error.message : "Unable to load the conversation graph.";
    renderApp();
  }
}

async function createConversation(name: string): Promise<void> {
  isCreatingConversation = true;
  conversationMessage = "Creating conversation folder…";
  renderApp();
  try {
    const response = await fetch("/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, model: selectedChatModel }),
    });
    const payload = (await response.json()) as { conversation?: ConversationSummary; error?: string };
    if (!response.ok || !payload.conversation) throw new Error(payload.error ?? "Unable to create conversation.");
    selectedConversationId = payload.conversation.id;
    await loadConversations();
  } catch (error) {
    conversationMessage = error instanceof Error ? error.message : "Unable to create conversation.";
  } finally {
    isCreatingConversation = false;
    renderApp();
  }
}

async function loadChatConfiguration(): Promise<void> {
  try {
    const response = await fetch("/api/config");
    const payload = (await response.json()) as { defaultModel?: string; models?: ModelOption[]; error?: string };
    if (!response.ok) throw new Error(payload.error ?? "Unable to load model configuration.");
    chatModels = payload.models ?? [];
    selectedChatModel = payload.defaultModel ?? chatModels[0]?.id ?? "";
  } catch (error) {
    chatError = error instanceof Error ? error.message : "Unable to load model configuration.";
  }
  await loadConversations();
}

async function loadSubagentStatus(): Promise<void> {
  try {
    const response = await fetch("/api/subagent/status");
    const payload = (await response.json()) as { status?: typeof subagentStatus; ready?: boolean; model?: string; error?: string; agents?: SubagentDescriptor[] };
    if (!response.ok) throw new Error(payload.error ?? "Unable to read local subagent status.");
    const nextStatus = payload.status ?? (payload.ready ? "ready" : "starting");
    const nextAgents = payload.agents ?? availableSubagents;
    const changed = nextStatus !== subagentStatus || (payload.model ?? "") !== subagentModel || (payload.error ?? "") !== subagentError || JSON.stringify(nextAgents) !== JSON.stringify(availableSubagents);
    subagentStatus = nextStatus;
    subagentModel = payload.model ?? "";
    subagentError = payload.error ?? "";
    availableSubagents = nextAgents;
    if (!availableSubagents.some((agent) => agent.id === selectedKnowledgeAgentId && agent.enabled)) selectedKnowledgeAgentId = availableSubagents.find((agent) => agent.enabled)?.id ?? "local-summarizer";
    if (changed && (activeTab === "conversation" || activeTab === "layers" || activeTab === "explore2")) renderApp();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to read local subagent status.";
    const changed = subagentStatus !== "error" || subagentError !== message;
    subagentStatus = "error";
    subagentError = message;
    if (changed && (activeTab === "conversation" || activeTab === "layers" || activeTab === "explore2")) renderApp();
  }
}

async function runKnowledgeAgent(): Promise<void> {
  if (!selectedConversationId || !activeKnowledgeProfile || isRunningKnowledgeAgent) return;
  const selectedAgent = availableSubagents.find((agent) => agent.id === selectedKnowledgeAgentId);
  const selection = selectedAgent?.requiresSelection === false ? undefined : knowledgeAgentSelectionMode === "manual"
    ? { mode: "manual", entities: manualAgentSelection }
    : { mode: "path", start: agentPathStart, end: agentPathEnd };
  const agentOptions = selectedAgent?.id === "conversation-context-importer" ? {
    pathSuffix: document.querySelector<HTMLInputElement>("#conversation-import-path")?.value.trim() || conversationImportPathSuffix,
    inferenceProvider: document.querySelector<HTMLSelectElement>("#conversation-import-provider")?.value || conversationImportProvider,
  } : undefined;
  if (agentOptions) {
    conversationImportPathSuffix = agentOptions.pathSuffix;
    conversationImportProvider = agentOptions.inferenceProvider as "local" | "default";
  }
  isRunningKnowledgeAgent = true;
  knowledgeAgentResult = selectedAgent?.id === "conversation-context-importer"
    ? "Import started. Source messages are saved before LLM extraction; batch progress is logged by the backend."
    : "";
  knowledgeError = "";
  renderApp();
  try {
    const response = await fetch(`/api/conversations/${encodeURIComponent(selectedConversationId)}/subagents/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: selectedKnowledgeAgentId, profileId: activeKnowledgeProfile.id, selection, options: agentOptions }),
    });
    const payload = (await response.json()) as {
      resolvedSelection?: KnowledgeReference[];
      producedEntities?: Array<{ kind: "message" | "note" | "connection"; entity: { id: string } }>;
      statistics?: { filesystemEntities?: number; codeStructureEntities?: number; behaviorEntities?: number; dataEntities?: number; assuranceEntities?: number; connections?: number; removedEntities?: number; missingImplementationBindings?: number; contextSources?: number; sourceFiles?: number; importedMessages?: number; extractedEntities?: number; inferenceProvider?: string };
      error?: string;
    };
    if (!response.ok) throw new Error(payload.error ?? "Unable to run the selected subagent.");
    resolvedAgentSelection = payload.resolvedSelection ?? [];
    const produced = payload.producedEntities ?? [];
    knowledgeAgentResult = payload.statistics
      ? payload.statistics.importedMessages !== undefined
        ? `${payload.statistics.sourceFiles ?? 0} conversations · ${payload.statistics.importedMessages} messages · ${payload.statistics.extractedEntities ?? 0} extracted entities · ${payload.statistics.connections ?? 0} connections via ${payload.statistics.inferenceProvider ?? "LLM"}.`
        : payload.statistics.behaviorEntities !== undefined
        ? `${payload.statistics.behaviorEntities} behavior · ${payload.statistics.dataEntities ?? 0} data · ${payload.statistics.assuranceEntities ?? 0} assurance · ${payload.statistics.connections ?? 0} connections · ${payload.statistics.missingImplementationBindings ?? 0} missing code bindings.`
        : `${payload.statistics.filesystemEntities ?? 0} filesystem · ${payload.statistics.codeStructureEntities ?? 0} code · ${payload.statistics.connections ?? 0} connections indexed.`
      : `${produced.length} new ${produced.length === 1 ? "entity" : "entities"} produced and saved.`;
    const producedMessage = produced.find((item) => item.kind === "message");
    await loadConversationGraph();
    await loadKnowledge();
    if (producedMessage) {
      selectedMessageId = producedMessage.entity.id;
      selectedLayerItem = { kind: "message", id: producedMessage.entity.id };
      persistConversationState();
    }
  } catch (error) {
    knowledgeError = error instanceof Error ? error.message : "Unable to run the selected subagent.";
    knowledgeAgentResult = `Import stopped: ${knowledgeError}`;
    if (selectedKnowledgeAgentId === "conversation-context-importer") {
      await loadConversationGraph();
      await loadKnowledge();
    }
  } finally {
    isRunningKnowledgeAgent = false;
    renderApp();
  }
}

async function runSummaryAgent(): Promise<void> {
  if (!selectedConversationId || !canRunSummary() || isSummarizing) return;
  const history = collectConversationHistory(selectedMessageId!);
  const startIndex = history.findIndex((message) => message.id === summarizeStartId);
  const endIndex = history.findIndex((message) => message.id === summarizeEndId);
  const selectedRange = history.slice(startIndex, endIndex + 1);
  const startMessage = selectedRange[0];
  const endMessage = selectedRange[selectedRange.length - 1];
  const continuation = history[endIndex + 1] ?? null;
  isSummarizing = true;
  chatError = "";
  renderApp();
  const startedAt = Date.now();

  try {
    const response = await fetch("/api/subagents/summarize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: selectedRange.map(({ role, content }) => ({ role, content })) }),
    });
    const payload = (await response.json()) as {
      summary?: string;
      model?: string;
      usage?: TokenUsage;
      statistics?: Record<string, number>;
      error?: string;
    };
    if (!response.ok || !payload.summary) throw new Error(payload.error ?? "The local subagent did not return a summary.");
    const summaryMessage: ConversationMessage = {
      id: createMessageId(),
      parentId: startMessage.parentId,
      role: "summary",
      content: payload.summary,
      createdAt: Date.now(),
      usage: payload.usage ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      model: payload.model,
      synthetic: true,
      summaryOf: {
        startMessageId: startMessage.id,
        endMessageId: endMessage.id,
        continuationMessageId: continuation?.id ?? null,
        relinked: !continuation,
      },
      statistics: { ...(payload.statistics ?? {}), requestDurationMs: Date.now() - startedAt },
    };
    await saveConversationMessage(summaryMessage);
    conversationMessages.push(summaryMessage);
    if (autoRelinkSummary && continuation) await relinkSummaryContinuation(summaryMessage, false);
    selectedMessageId = summaryMessage.id;
    summarizeStartId = null;
    summarizeEndId = null;
    await saveConversationState();
  } catch (error) {
    chatError = error instanceof Error ? error.message : "Unable to summarize the selected range.";
  } finally {
    isSummarizing = false;
    renderApp();
  }
}

async function relinkSummaryContinuation(summary: ConversationMessage, persistState = true): Promise<void> {
  const continuationId = summary.summaryOf?.continuationMessageId;
  if (!continuationId || !summary.summaryOf || summary.summaryOf.relinked) return;
  const response = await fetch(`/api/conversations/${encodeURIComponent(selectedConversationId)}/messages/${encodeURIComponent(continuationId)}/parent`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ parentMessageId: summary.id }),
  });
  const payload = (await response.json()) as { error?: string };
  if (!response.ok) throw new Error(payload.error ?? "Unable to link the remaining path to the summary.");
  const continuation = conversationMessages.find((message) => message.id === continuationId);
  if (continuation) continuation.parentId = summary.id;
  summary.summaryOf.relinked = true;
  await saveConversationMessage(summary);
  selectedMessageId = summary.id;
  if (persistState) await saveConversationState();
  renderApp();
}

async function changeMessageParent(messageId: string, parentMessageId: string): Promise<void> {
  if (!selectedConversationId || wouldCreateParentCycle(messageId, parentMessageId)) return;
  const message = conversationMessages.find((item) => item.id === messageId);
  if (!message) return;
  if (message.parentId === parentMessageId) {
    changingParentForId = null;
    selectedMessageId = messageId;
    renderApp();
    return;
  }
  const graphScroll = document.querySelector<HTMLElement>(".graph-scroll");
  try {
    const response = await fetch(`/api/conversations/${encodeURIComponent(selectedConversationId)}/messages/${encodeURIComponent(messageId)}/parent`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parentMessageId }),
    });
    const payload = (await response.json()) as { error?: string };
    if (!response.ok) throw new Error(payload.error ?? "Unable to change the message parent.");
    message.parentId = parentMessageId;
    if (graphScroll) {
      pendingMessageAnchor = {
        messageId,
        x: graphScroll.clientWidth / 2,
        y: graphScroll.clientHeight / 2,
      };
    }
    selectedMessageId = messageId;
    changingParentForId = null;
    branchFromMessageId = null;
    chatError = "";
    renderApp();
    await saveConversationState();
  } catch (error) {
    pendingMessageAnchor = null;
    chatError = error instanceof Error ? error.message : "Unable to change the message parent.";
    renderApp();
  }
}

function wouldCreateParentCycle(messageId: string, candidateParentId: string): boolean {
  if (messageId === candidateParentId) return true;
  const byId = new Map(conversationMessages.map((message) => [message.id, message]));
  let current = byId.get(candidateParentId);
  const visited = new Set<string>();
  while (current && !visited.has(current.id)) {
    if (current.id === messageId) return true;
    visited.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return false;
}

function captureMessageAnchor(messageId: string, graphScroll: HTMLElement | null): void {
  if (!graphScroll) return;
  const node = graphScroll.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
  if (!node) return;
  const nodeRect = node.getBoundingClientRect();
  const scrollRect = graphScroll.getBoundingClientRect();
  pendingMessageAnchor = {
    messageId,
    x: nodeRect.left + nodeRect.width / 2 - scrollRect.left,
    y: nodeRect.top + nodeRect.height / 2 - scrollRect.top,
  };
  conversationScroll = { left: graphScroll.scrollLeft, top: graphScroll.scrollTop };
}

function setConversationZoom(nextZoom: number, clientX?: number, clientY?: number): void {
  const clampedZoom = Math.min(2.5, Math.max(0.35, Math.round(nextZoom * 100) / 100));
  if (clampedZoom === conversationZoom) return;
  const graphScroll = document.querySelector<HTMLElement>(".graph-scroll");
  if (graphScroll) {
    const rect = graphScroll.getBoundingClientRect();
    const offsetX = clientX === undefined ? graphScroll.clientWidth / 2 : clientX - rect.left;
    const offsetY = clientY === undefined ? graphScroll.clientHeight / 2 : clientY - rect.top;
    const contentX = (graphScroll.scrollLeft + offsetX) / conversationZoom;
    const contentY = (graphScroll.scrollTop + offsetY) / conversationZoom;
    conversationScroll = {
      left: Math.max(0, contentX * clampedZoom - offsetX),
      top: Math.max(0, contentY * clampedZoom - offsetY),
    };
  }
  conversationZoom = clampedZoom;
  renderApp();
  persistConversationState();
}

function restorePendingMessageAnchor(graphScroll: HTMLElement): void {
  const anchor = pendingMessageAnchor;
  if (!anchor) return;
  pendingMessageAnchor = null;
  window.requestAnimationFrame(() => {
    const node = graphScroll.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchor.messageId)}"]`);
    if (!node) return;
    const nodeRect = node.getBoundingClientRect();
    const scrollRect = graphScroll.getBoundingClientRect();
    const currentX = nodeRect.left + nodeRect.width / 2 - scrollRect.left;
    const currentY = nodeRect.top + nodeRect.height / 2 - scrollRect.top;
    graphScroll.scrollLeft += currentX - anchor.x;
    graphScroll.scrollTop += currentY - anchor.y;
    conversationScroll = { left: graphScroll.scrollLeft, top: graphScroll.scrollTop };
    node.focus({ preventScroll: true });
  });
}

function canRunSummary(): boolean {
  if (!selectedMessageId || !summarizeStartId || !summarizeEndId) return false;
  const history = collectConversationHistory(selectedMessageId);
  const startIndex = history.findIndex((message) => message.id === summarizeStartId);
  const endIndex = history.findIndex((message) => message.id === summarizeEndId);
  return startIndex >= 0 && endIndex >= startIndex;
}

function rangeMessageLabel(messageId: string | null): string {
  const message = conversationMessages.find((item) => item.id === messageId);
  return message ? messagePreview(message.content, 28) : "Not selected";
}

function messageRoleLabel(message: ConversationMessage): string {
  return message.role === "user" ? "You" : message.role === "summary" ? "Local summary" : "Assistant";
}

async function sendChatMessage(): Promise<void> {
  const content = chatDraft.trim();
  if (!content || isSendingChat || !selectedConversationId) return;

  const parentId = branchFromMessageId ?? selectedMessageId;
  const userMessage: ConversationMessage = {
    id: createMessageId(),
    parentId,
    role: "user",
    content,
    createdAt: Date.now(),
  };
  conversationMessages.push(userMessage);
  selectedMessageId = userMessage.id;
  branchFromMessageId = null;
  chatDraft = "";
  chatError = "";
  isSendingChat = true;
  renderApp();

  const history = collectConversationHistory(userMessage.id).map(({ role, content: messageContent }) => ({
    role: role === "summary" ? "assistant" : role,
    content: messageContent,
  }));
  const requestStartedAt = Date.now();
  let userMessageSaved = false;

  try {
    await saveConversationMessage(userMessage);
    userMessageSaved = true;
    await saveConversationState();
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: selectedChatModel, history }),
    });
    const payload = (await response.json()) as { reply?: string; usage?: TokenUsage; error?: string };
    if (!response.ok || !payload.reply) throw new Error(payload.error ?? "The model did not return a reply.");

    const assistantMessage: ConversationMessage = {
      id: createMessageId(),
      parentId: userMessage.id,
      role: "assistant",
      content: payload.reply,
      createdAt: Date.now(),
      usage: payload.usage ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    };
    await saveConversationMessage(assistantMessage, { requestDurationMs: Date.now() - requestStartedAt });
    conversationMessages.push(assistantMessage);
    selectedMessageId = assistantMessage.id;
    await saveConversationState();
    const summary = conversations.find((conversation) => conversation.id === selectedConversationId);
    if (summary) summary.messageCount = conversationMessages.length;
  } catch (error) {
    if (!userMessageSaved) {
      conversationMessages = conversationMessages.filter((message) => message.id !== userMessage.id);
      selectedMessageId = parentId;
    }
    chatError = error instanceof Error ? error.message : "Could not send the conversation.";
  } finally {
    isSendingChat = false;
    renderApp();
  }
}

async function saveConversationMessage(
  message: ConversationMessage,
  extraStatistics: Record<string, number> = {},
): Promise<void> {
  const response = await fetch(`/api/conversations/${encodeURIComponent(selectedConversationId)}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: message.id,
      parentMessageId: message.parentId,
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
      model: message.model ?? selectedChatModel,
      usage: message.usage,
      statistics: {
        ...(message.statistics ?? {}),
        characterCount: message.content.length,
        wordCount: message.content.trim().split(/\s+/).filter(Boolean).length,
        ...extraStatistics,
      },
      synthetic: message.synthetic,
      summaryOf: message.summaryOf,
    }),
  });
  const payload = (await response.json()) as { error?: string };
  if (!response.ok) throw new Error(payload.error ?? "Unable to save the message.");
}

async function saveConversationState(): Promise<void> {
  if (!selectedConversationId) return;
  const path = selectedMessageId ? collectConversationHistory(selectedMessageId) : [];
  const usage = totalTokenUsage(conversationMessages);
  const childCounts = new Map<string, number>();
  conversationMessages.forEach((message) => {
    if (message.parentId) childCounts.set(message.parentId, (childCounts.get(message.parentId) ?? 0) + 1);
  });
  const branchCount = Array.from(childCounts.values()).reduce((count, children) => count + Math.max(0, children - 1), 0);
  const response = await fetch(`/api/conversations/${encodeURIComponent(selectedConversationId)}/state`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      focusedMessageId: selectedMessageId,
      currentPath: path.map((message) => message.id),
      model: selectedChatModel,
      flow: conversationFlow,
      scrollPosition: conversationScroll,
      zoom: conversationZoom,
      statistics: { ...usage, messageCount: conversationMessages.length, branchCount },
    }),
  });
  const payload = (await response.json()) as { error?: string };
  if (!response.ok) throw new Error(payload.error ?? "Unable to save conversation state.");
}

function persistConversationState(): void {
  void saveConversationState().catch((error) => {
    chatError = error instanceof Error ? error.message : "Unable to save conversation state.";
    if (activeTab === "conversation") renderApp();
  });
}

function collectConversationHistory(messageId: string): ConversationMessage[] {
  const byId = new Map(conversationMessages.map((message) => [message.id, message]));
  const history: ConversationMessage[] = [];
  let current = byId.get(messageId);
  const visited = new Set<string>();
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    history.unshift(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return history;
}

function layoutConversationGraph(): Map<string, { x: number; y: number; width: number; height: number }> {
  const children = new Map<string | null, ConversationMessage[]>();
  conversationMessages.forEach((message) => {
    const siblings = children.get(message.parentId) ?? [];
    siblings.push(message);
    children.set(message.parentId, siblings);
  });

  const positions = new Map<string, { x: number; y: number; width: number; height: number }>();
  const maxExpansionLevel = Math.max(0, ...messageExpansionLevels.values());
  const maxScale = 2 ** maxExpansionLevel;
  const rowGap = conversationFlow === "horizontal"
    ? 94 * maxScale + 48
    : 170 * maxScale + 82;
  const depthGap = conversationFlow === "horizontal"
    ? 170 * maxScale + 82
    : 94 * maxScale + 66;
  let nextLeaf = 0;
  const place = (message: ConversationMessage, depth: number): number => {
    const descendants = children.get(message.id) ?? [];
    let row: number;
    if (!descendants.length) {
      row = nextLeaf++;
    } else {
      const rows = descendants.map((child) => place(child, depth + 1));
      row = (rows[0] + rows[rows.length - 1]) / 2;
    }
    const scale = 2 ** (messageExpansionLevels.get(message.id) ?? 0);
    const width = 170 * scale;
    const height = 94 * scale;
    positions.set(message.id, conversationFlow === "horizontal"
      ? { x: 46 + depth * depthGap, y: 36 + row * rowGap, width, height }
      : { x: 46 + row * rowGap, y: 36 + depth * depthGap, width, height });
    return row;
  };
  (children.get(null) ?? []).forEach((root) => place(root, 0));
  return positions;
}

function totalTokenUsage(messages: ConversationMessage[]): TokenUsage {
  return messages.reduce<TokenUsage>((total, message) => ({
    inputTokens: total.inputTokens + (message.usage?.inputTokens ?? 0),
    cachedInputTokens: total.cachedInputTokens + (message.usage?.cachedInputTokens ?? 0),
    outputTokens: total.outputTokens + (message.usage?.outputTokens ?? 0),
  }), { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
}

function createMessageId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `message-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function messagePreview(content: string, length: number): string {
  const compact = content.replace(/\s+/g, " ").trim();
  return compact.length > length ? `${compact.slice(0, length - 1)}…` : compact;
}

function openContextMenu(x: number, y: number): void {
  const menuWidth = 180;
  const menuHeight = 92;
  contextMenu = {
    x: Math.min(x, window.innerWidth - menuWidth - 8),
    y: Math.min(y, window.innerHeight - menuHeight - 8),
  };
  renderContextMenu();
}

function closeContextMenu(): void {
  contextMenu = null;
  renderContextMenu();
}

function renderContextMenu(): void {
  const root = document.querySelector<HTMLDivElement>("#context-menu-root");
  if (!root) {
    return;
  }

  if (!contextMenu) {
    root.innerHTML = "";
    return;
  }

  const selectedNodeId = selectedGraphItem?.kind === "node" ? selectedGraphItem.id : null;
  root.innerHTML = `
    <div
      class="graph-context-menu"
      style="left: ${contextMenu.x}px; top: ${contextMenu.y}px;"
      role="menu"
      aria-label="Graph actions"
    >
      ${
        selectedNodeId
          ? `
              <button type="button" data-action="create-link" role="menuitem">Create new link</button>
              <button type="button" data-action="focus" role="menuitem">Focus</button>
            `
          : `<button type="button" data-action="create-node" role="menuitem">Create new node</button>`
      }
    </div>
  `;

  root.querySelectorAll<HTMLButtonElement>("button").forEach((button) => {
    button.addEventListener("click", () => {
      handleContextMenuAction(button.dataset.action ?? "");
    });
  });
}

function handleContextMenuAction(action: string): void {
  if (action === "create-node") {
    editor = {
      kind: "node",
      mode: "create",
      text: prettyJson({
        id: "",
        type: "default",
        metadata: {},
        information: {
          label: "New node",
        },
      }),
      error: "",
    };
  } else if (action === "create-link" && selectedGraphItem?.kind === "node") {
    editor = {
      kind: "link",
      mode: "create",
      text: prettyJson({
        id: "",
        relation: "related_to",
        source: selectedGraphItem.id,
        target: selectedGraphItem.id,
        metadata: {},
        information: {},
      }),
      error: "",
    };
  } else if (action === "focus" && selectedGraphItem) {
    projectMessage = `Focus requested for ${selectedGraphItem.id}.`;
  }

  closeContextMenu();
  renderApp();
}

function openEditorForSelection(selection: GraphSelection): void {
  const item =
    selection.kind === "node"
      ? graphNodes.find((node) => node.id === selection.id)
      : graphLinks.find((link) => link.id === selection.id);

  if (!item) {
    return;
  }

  editor = {
    kind: selection.kind,
    mode: "edit",
    text: prettyJson(item),
    error: "",
  };
  renderApp();
}

async function saveEditor(): Promise<void> {
  if (!editor || !selectedProjectId) {
    return;
  }

  const currentEditor = editor;

  try {
    const payload = JSON.parse(currentEditor.text) as Record<string, unknown>;
    const id = typeof payload.id === "string" ? payload.id.trim() : "";
    const collection = currentEditor.kind === "node" ? "nodes" : "links";
    const isCreateWithoutId = currentEditor.mode === "create" && !id;

    if (isCreateWithoutId) {
      delete payload.id;
    }

    const endpoint =
      currentEditor.mode === "edit" && id
        ? `/api/projects/${encodeURIComponent(selectedProjectId)}/${collection}/${encodeURIComponent(id)}`
        : `/api/projects/${encodeURIComponent(selectedProjectId)}/${collection}`;

    const response = await fetch(endpoint, {
      method: currentEditor.mode === "edit" && id ? "PUT" : "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const data = (await response.json()) as {
      node?: GraphNode;
      link?: GraphLink;
      project?: Project;
      error?: string;
    };

    if (!response.ok) {
      throw new Error(data.error ?? `Backend returned ${response.status}`);
    }

    const savedId = currentEditor.kind === "node" ? data.node!.id : data.link!.id;
    selectedGraphItem = {
      kind: currentEditor.kind,
      id: savedId,
    };
    projectMessage = `Saved ${currentEditor.kind} ${savedId}.`;
    editor = null;

    if (data.project) {
      updateProjectCounts(data.project);
    }
    await loadGraph();
  } catch (error) {
    editor = {
      ...currentEditor,
      error: error instanceof Error ? error.message : "Could not save item.",
    };
    renderApp();
  }
}

function parseEditorJson(): Record<string, unknown> | null {
  if (!editor) {
    return null;
  }

  try {
    const value = JSON.parse(editor.text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function updateLinkEditorEndpoint(field: "source" | "target", nodeId: string): void {
  if (!editor || editor.kind !== "link") {
    return;
  }

  const value = parseEditorJson() ?? {};
  value[field] = nodeId;
  editor = {
    ...editor,
    text: prettyJson(value),
    error: "",
  };
  renderApp();
}

async function createProject(name: string): Promise<void> {
  isCreatingProject = true;
  projectMessage = "Creating project folder...";
  renderApp();

  try {
    const response = await fetch("/api/projects", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name }),
    });
    const data = (await response.json()) as { project?: Project; error?: string };

    if (!response.ok || !data.project) {
      throw new Error(data.error ?? `Backend returned ${response.status}`);
    }

    selectedProjectId = data.project.id;
    selectedGraphItem = null;
    editor = null;
    projectMessage = `Created ${data.project.name}.`;
    await loadProjects();
  } catch (error) {
    projectMessage = error instanceof Error ? error.message : "Could not create project.";
    renderApp();
  } finally {
    isCreatingProject = false;
  }
}

async function runDesignAgent(): Promise<void> {
  if (!selectedProjectId) {
    return;
  }

  isRunningAgent = true;
  projectMessage = "Running design-summary agent...";
  renderApp();

  try {
    const response = await fetch(
      `/api/projects/${encodeURIComponent(selectedProjectId)}/agents/design-summary`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          file: "design-conversation-summary.md",
        }),
      },
    );
    const data = (await response.json()) as {
      result?: {
        import: {
          nodeCount: number;
          linkCount: number;
        };
      };
      project?: Project;
      error?: string;
    };

    if (!response.ok || !data.result) {
      throw new Error(data.error ?? `Backend returned ${response.status}`);
    }

    if (data.project) {
      updateProjectCounts(data.project);
    }

    isRunningAgent = false;
    projectMessage = `Agent imported ${data.result.import.nodeCount} nodes and ${data.result.import.linkCount} links.`;
    await loadGraph();
  } catch (error) {
    projectMessage = error instanceof Error ? error.message : "Could not run design agent.";
    renderApp();
  } finally {
    if (isRunningAgent) {
      isRunningAgent = false;
      renderApp();
    }
  }
}

function updateProjectCounts(project: Project): void {
  projects = projects.map((item) => (item.id === project.id ? project : item));
}

function nodeTypeOptions(): string[] {
  return ["all", ...Array.from(new Set(graphNodes.map((node) => node.type || "default"))).sort()];
}

function visibleNodes(): GraphNode[] {
  return nodeTypeFilter === "all"
    ? graphNodes
    : graphNodes.filter((node) => (node.type || "default") === nodeTypeFilter);
}

function visibleLinks(): GraphLink[] {
  const visibleNodeIds = new Set(visibleNodes().map((node) => node.id));
  return graphLinks.filter((link) => visibleNodeIds.has(link.source) && visibleNodeIds.has(link.target));
}

function nodeLabel(node: GraphNode): string {
  const label =
    node.information?.label ??
    node.information?.name ??
    node.information?.title ??
    node.id;

  return String(label);
}

function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const replacements: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };

    return replacements[character];
  });
}

renderApp();
void loadProjects();
void loadChatConfiguration();
void loadSubagentStatus();
window.setInterval(() => void loadSubagentStatus(), 2500);

document.addEventListener("pointerdown", (event) => {
  const target = event.target as Element | null;
  if (!target?.closest(".graph-context-menu")) {
    closeContextMenu();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeContextMenu();
  }
});
