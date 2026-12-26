import { approvalLabels, approvalHelp } from "./approval-modes.js";
import { avatarShade, avatarShades, avatarThemes } from "./avatar-themes.js";
const viewIcon = '<svg class="mode-icon icon-view" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
const modeCheck = '<svg class="mode-icon mode-check" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4.5 4.5L19 7"/></svg>';
const operatorIcon = '<svg class="mode-icon icon-operator" viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16-1 5 5-1L21 7l-4-4L4 16Zm10-10 4 4"/></svg>';

const sidebarIcon = '<svg class="rail-icon" viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="3" width="16" height="14" rx="3"/><path d="M8 3v14"/></svg>';

export const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OpenWorker Agent Teams CLI</title>
  <link rel="stylesheet" href="app.css">
  <script type="module" src="app.js"></script>
</head>
<body>
  <div id="screen-banner" role="alert" hidden></div>
  <div class="shell">
    <aside class="sidebar" id="sidebar">
      <div class="sidebar-heading">
      <div class="brand" role="img" aria-label="OpenWorker Agent Teams CLI">
        <span>OpenWorker</span>
        <span class="brand-product">
          <svg class="brand-icon rail-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2v2M2 8H1m14 0h-1"/>
            <rect x="2.5" y="4.5" width="11" height="8.5" rx="2.4"/>
            <path d="M5.7 8v1m4.6-1v1"/>
          </svg>
          <span>Teams CLI</span>
        </span>
      </div>
      <button class="sidebar-toggle" id="hide-sidebar" type="button" aria-controls="sidebar" aria-label="Hide sidebar" title="Hide sidebar">${sidebarIcon}</button>
      </div>
      <nav aria-label="Workspace">
        <div class="nav-group">
          <button type="button" class="nav-item" id="work-link" data-view="work" aria-pressed="false" hidden>
            <svg class="rail-icon" viewBox="0 0 20 20" aria-hidden="true">
              <rect x="1.5" y="3" width="17" height="14" rx="2"/>
              <path d="M7.2 3v14M12.8 3v14M3.6 7h1.5m-1.5 3h1.5M9.2 7h1.6m4.1 0h1.5"/>
            </svg>Work board
          </button>
          <button type="button" class="nav-item" id="team-link" data-view="team" aria-pressed="false" hidden>
            <svg class="rail-icon" viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="2" width="6" height="4" rx="1"/><path d="M10 6v4M4 14v-4h12v4"/><rect x="1" y="14" width="6" height="4" rx="1"/><rect x="13" y="14" width="6" height="4" rx="1"/></svg>Team
          </button>
          <button type="button" class="nav-item" id="approvals-link" data-view="approvals" aria-pressed="false" hidden>
            <svg class="rail-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M2 11l3-7h10l3 7v5H2zM2 11h5l1.5 2h3L13 11h5"/></svg>Approvals <span id="approval-count" hidden></span><span id="screen-badge" hidden></span>
          </button>
        </div>
        <div class="nav-group">
          <h2>Agents</h2>
          <input type="search" id="agent-search" aria-label="Search agents by name or role" placeholder="Search agents…" hidden>
          <div class="nav-scroll" id="agent-scroll">
            <button type="button" class="nav-item" data-view="lead" aria-pressed="false">
              <span class="avatar agent-portrait lead" data-portrait="0" data-avatar-role="lead" data-shade="${avatarShade("lead")}" aria-hidden="true"></span>Lead
            </button>
            <div id="worker-views"></div><small id="agent-no-matches" hidden>No matching agents</small>
          </div>
        </div>
        <div id="room-navigation" hidden></div>
      </nav>
      <a href="#settings" id="settings-link" class="nav-item">
        <svg class="rail-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h7m4 0h3M3 10h3m4 0h7M3 15h9m4 0h1"/><circle cx="12" cy="5" r="2"/><circle cx="8" cy="10" r="2"/><circle cx="14" cy="15" r="2"/></svg>
        Settings
      </a>
    </aside>
    <main class="workspace">
      <header class="toolbar">
        <div class="header-content">
          <button class="sidebar-toggle" id="show-sidebar" type="button" aria-controls="sidebar" aria-label="Show sidebar" title="Show sidebar" hidden>${sidebarIcon}</button>
          <a id="back-board" href="#work" hidden aria-label="Back to board">← Work board</a>
          <h1><span id="thread-icon" aria-hidden="true"></span><span id="thread-title">Work board</span></h1>
          <span id="agent-subtitle" hidden></span>
        </div>
        <div class="toolbar-actions board-actions">
          <span id="connection" role="status" class="connection">Connecting</span>
          <button disabled id="new-work" class="work-primary" type="button" hidden>＋ New task</button>
          <details id="board-mode">
            <summary>${viewIcon}${operatorIcon}<span id="mode-label">View mode</span>
              <svg class="mode-icon mode-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
            </summary>
            <div class="mode-menu">
              <button type="button" id="mode-write" aria-pressed="false" aria-labelledby="operator-label" aria-describedby="mode-help" disabled>
                ${operatorIcon}<span id="operator-label">Operator mode</span>${modeCheck}
                <small id="mode-help">Run /board in the CLI to get the operator URL.</small>
              </button>
              <button type="button" id="mode-viewer" aria-pressed="true" aria-labelledby="view-label" aria-describedby="view-help">
                ${viewIcon}<span id="view-label">View mode</span>${modeCheck}
                <small id="view-help">Read tasks and follow activity.</small>
              </button>
            </div>
          </details>
        </div>
      </header>
      <div class="workspace-grid">
        <section id="room-page" hidden aria-label="Conversation transcript">
          <header class="room-heading"><span id="room-kind"></span><span id="room-members"></span></header>
          <div id="room-scroll"><button type="button" id="room-older" hidden>Earlier messages</button><div id="room-messages"></div></div>
          <footer class="room-observer">Read-only · Only participating agents can post or react.</footer>
        </section>
        <section id="team-page" aria-label="Team" hidden>
          <div class="team-controls"><div class="team-modes" aria-label="Team layout">
            <button type="button" id="team-directory" aria-pressed="false">Tiles</button>
            <button type="button" id="team-list" aria-pressed="false">List</button>
            <button type="button" id="team-hierarchy" aria-pressed="true">Canvas</button>
          </div><span id="team-count"></span>
            <button type="button" id="add-agent-open" class="work-primary" hidden>＋ Add agent</button>
            <button type="button" id="invite-open" hidden>Invite agent</button>
            <button type="button" id="backlog-toggle" aria-controls="team-backlog" aria-expanded="false">
              <svg class="rail-icon" viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="3" width="16" height="14" rx="2"/><path d="M12 3v14"/></svg>
              Backlog <span id="backlog-count">0</span></button></div>

          <dialog id="add-agent-dialog" aria-labelledby="add-agent-title">
            <form id="add-agent-form">
              <header class="inspector-title"><h2 id="add-agent-title">Add agent</h2><button type="button" id="add-agent-close" aria-label="Close">×</button></header>
              <section id="role-library" aria-label="Role library">
                <input id="role-search" type="search" placeholder="Search roles or capabilities" aria-label="Search roles or capabilities">
                <div id="role-categories" aria-label="Filter roles"></div>
                <div id="role-results"></div>
                <footer><button type="button" id="add-external">Invite external agent</button><button type="button" id="blank-role">Create custom role</button></footer>
              </section>
              <section id="agent-configure" hidden>
                <button type="button" id="back-to-roles">‹ All roles</button>
                <h3 id="selected-role-name"></h3><p id="selected-role-purpose"></p>
                <input name="role" type="hidden">
                <button type="button" id="customize-role">Customize role and skills</button>
                <fieldset id="custom-role-fields" hidden disabled><legend>Reusable custom role</legend>
                  <label>Role name<input name="typeName" required maxlength="40" placeholder="Mobile interaction designer"></label>
                  <fieldset id="role-skills"><legend>Skills</legend><div id="role-skill-options"></div></fieldset>
                  <label>What should the Lead assign here?<textarea name="summary" rows="2" maxlength="360" required></textarea></label>
                  <label>System prompt<textarea name="system_prompt" rows="4" required></textarea></label>
                  <div id="role-tags" aria-label="Capabilities"></div>
                </fieldset>
                <label>Agent name<input name="name" required pattern="[a-z]([a-z0-9]|-){0,39}" maxlength="40"></label>
                <label id="configured-runtime">Runtime<select name="runtime"></select></label>
                <fieldset id="local-runtime-picker" hidden>
                  <legend>Runtime</legend>
                  <p>Detected on the machine running the Board.</p>
                  <div id="local-runtime-choices"></div>
                </fieldset>
                <label>Model<input name="model" placeholder="Use runtime default" maxlength="200"></label>
                <fieldset id="agent-connector-tools" class="connector-tools" hidden disabled><legend>Tools</legend><div id="agent-connector-options"></div></fieldset>
                <fieldset id="agent-computer-use" hidden disabled><legend>Computer use</legend>
                  <label><input name="computerUse" type="checkbox"><span>May be given this computer's screen</span></label>
                  <small>It still gets the screen only when you agree at the terminal: /computer-use view or control, with its name.</small>
                </fieldset>
                <footer><button type="button" id="cancel-agent">Cancel</button><button type="submit" class="work-primary">Add agent</button></footer>
              </section>
              <p id="add-agent-error" role="alert"></p>
            </form>
                    <section id="invite-dialog" aria-labelledby="invite-title" hidden><header class="inspector-title"><button id="invite-back" type="button">‹ All roles</button>
            <h2 id="invite-title">Invite an agent</h2><button id="invite-close" aria-label="Close invitation" type="button">×</button></header>
            <label>Method<select id="invite-method"><option value="pair">Pair with a code</option><option value="token">Invite token</option></select></label>
            <section id="invite-pair"><p>Open a five-minute window for agents to request access.</p>
              <button id="invite-listen" type="button">Start listening</button>
              <div id="invite-address-row" hidden><label>Run in the joining worker’s terminal<input id="invite-address" readonly></label>
                <label>Code from worker<input id="invite-code" inputmode="numeric" maxlength="6" autocomplete="off"></label>
                <button id="invite-inspect" type="button">Check code</button>
                <div id="invite-candidate" hidden><p id="invite-identity"></p>
                  <label>Granted role<input id="pair-role" value="verifier" maxlength="40"></label>
                  <button id="invite-accept" type="button">Accept worker</button>
                  <button id="invite-decline" type="button">Decline</button></div></div></section>
            <section id="invite-token-panel" hidden><label>Worker name<input id="invite-name" maxlength="40"></label>
              <label>Granted role<input id="invite-role" value="implementer" maxlength="40"></label>
              <button id="invite-issue" type="button">Create one-hour invitation</button>
              <div id="invite-credential" hidden><label>MCP address<input id="invite-mcp" readonly></label>
                <label>Bearer for the client’s credential settings<input id="invite-bearer" readonly type="password"></label>
                <button type="button" id="invite-copy">Copy bearer</button></div></section>
            <details id="invite-remote" hidden><summary>Connect from another machine</summary><label>On the team host, replace WORKER_HOST with your SSH destination<input id="invite-tunnel" readonly></label><p>Keep the tunnel open. Use the same loopback address on the worker machine. For code handoff, use GitHub branches.</p></details><p id="invite-feedback" role="status"></p></section></dialog>
          <div id="team-peek" role="tooltip" hidden></div>

          <div class="team-split"><div class="team-canvas"><div id="team-roster"></div></div>
            <aside id="team-inspector" aria-label="Agent details" hidden></aside>
            <aside id="team-backlog" aria-label="Team backlog" hidden>
              <header class="inspector-title"><h2>Backlog</h2><a href="#team" class="team-icon-button" aria-label="Close backlog">×</a></header>
              <button disabled id="backlog-create" class="work-primary" type="button" hidden>＋ New task</button>
              <p id="backlog-hint" class="team-empty"></p>
              <p id="backlog-status" role="status" hidden></p>
              <div id="backlog-items"></div><div id="backlog-editor"></div>
            </aside></div>
        </section>
        <section class="thread" id="approvals-page" aria-label="Pending approvals" hidden>
          <div class="approvals-inner"><h2>Pending requests</h2><div id="approval-inbox"></div><section id="active-grants" hidden><h2>Active permissions</h2><div id="grant-list"></div></section></div>
        </section>
        <section id="settings-page" aria-label="Settings" hidden>
          <nav class="settings-nav" aria-label="Settings sections">
            <a href="#settings/procedure" data-settings-link="procedure">Operating procedure</a>
            <a href="#settings/lead" data-settings-link="lead">Lead preferences</a>
            <a href="#settings/memory" data-settings-link="memory">Lead memory</a>
            <a href="#settings/models" data-settings-link="models">Models &amp; keys</a>
            <a href="#settings/connections" data-settings-link="connections">MCP connections</a>
            <a href="#settings/approvals" data-settings-link="approvals">Approvals</a>
            <a href="#settings/appearance" data-settings-link="appearance">Appearance</a>
          </nav>
          <div class="settings-panel">
            <section id="procedure-editor" data-settings-pane="procedure" aria-label="Operating procedure" hidden></section>
            <section data-settings-pane="memory" id="lead-memory" aria-labelledby="memory-title" hidden>
              <header><h2 id="memory-title">Lead memory</h2>
                <button type="button" id="memory-add" class="settings-button primary">＋ Add memory</button>
              </header>
              <p>Only in this workspace. The Lead uses included memories every turn and can search the rest. To save a preference from chat, say “Remember this for future tasks.”</p>
              <div id="memory-list"></div>
              <p role="status" id="memory-status"></p>
              <dialog id="memory-dialog" aria-labelledby="memory-editor-title">
                <form id="memory-form">
                  <h2 id="memory-editor-title"></h2>
                  <label id="memory-examples">Start from an example<select id="memory-example"></select></label>
                  <label id="memory-label">Title<input id="memory-summary" maxlength="240" required></label>
                  <label>What should the Lead remember?<textarea id="memory-content" rows="5" required></textarea></label>
                  <label class="memory-include"><input type="checkbox" id="memory-include"> Always include in the Lead’s context</label>
                  <p role="status" id="memory-feedback"></p>
                  <footer>
                    <button type="button" class="settings-button" id="memory-remove"></button>
                    <button type="button" class="settings-button" id="memory-reload" hidden>Reload saved version</button>
                    <button type="button" class="settings-button" id="memory-cancel">Cancel</button>
                    <button type="submit" class="settings-button primary" id="memory-save">Save memory</button>
                  </footer>
                </form>
              </dialog>
            </section>
            <section data-settings-pane="lead" aria-labelledby="lead-preferences-title" hidden>
              <h2 id="lead-preferences-title">Lead preferences</h2>
              <p class="lead-preferences-intro">Choose which preferences to include in the Lead’s workspace instructions.</p>
              <form id="lead-preferences-form" hidden>
                <fieldset id="lead-preferences-fields">
                  <legend class="lead-preference-legend">Lead preferences</legend>
                  <div id="lead-preference-options"></div>
                </fieldset>
                <section class="lead-preferences-preview" aria-labelledby="lead-preferences-preview-title">
                  <h3 id="lead-preferences-preview-title">What the Lead sees</h3>
                  <div id="lead-preferences-preview" aria-live="polite"></div>
                </section>
                <button class="settings-button primary" type="submit">Save preferences</button>
              </form>
              <p id="lead-preferences-status" role="status"></p>
              <button id="lead-preferences-reload" class="settings-button" type="button" hidden>Reload saved preferences</button>
            </section>
            <section id="aesthetics" data-settings-pane="appearance" aria-labelledby="aesthetics-title" hidden><h2 id="aesthetics-title">Appearance</h2>
            <div class="setting-row">
              <label for="appearance">Theme</label>
              <select id="appearance">
                <option value="system">System</option>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </select>
            </div>
            <fieldset id="avatar-collections">
              <legend>Avatar collection</legend>
              <div id="avatar-options"></div>
            </fieldset>
            <div id="avatar-roster"><h3>Roster preview</h3><p id="avatar-roster-note"></p><div id="avatar-roster-grid"></div><div id="avatar-variants" aria-label="Implementer background shades"></div></div></section>
            <section id="provider-settings" data-settings-pane="models" hidden><h2>Models &amp; keys</h2>
              <nav class="model-tabs" aria-label="Model settings"><button id="connections-tab" aria-pressed="true">Connections</button><button id="defaults-tab" aria-pressed="false">Agent defaults</button></nav>
              <div id="connections-pane"><div class="provider-toolbar"><input type="search" id="provider-search" placeholder="Search providers…" aria-label="Search providers"><button id="provider-add">＋ Add provider</button></div><div id="provider-connections"></div></div>
              <div id="defaults-pane" hidden><h3>Model for new assignments</h3><div class="provider-toolbar"><label>Role <select id="default-role"></select></label><label>Runtime <select id="default-runtime"></select></label></div>
              <div class="provider-toolbar"><strong id="role-model-current"></strong><button id="choose-role-model">Change model</button><button id="choose-role-skills">Manage skills</button><button id="choose-role-tools" hidden>Manage tools</button></div><small id="default-feedback" role="status"></small>
              <form id="output-limits" hidden>
                <h3>Output tokens per call</h3>
                <p>Applies to native agents using this model in this project, starting next turn. Context size stays the same.</p>
                <div class="provider-toolbar">
                  <label>Model <input id="output-model" list="output-models" placeholder="provider/model" required autocomplete="off"></label>
                  <datalist id="output-models"></datalist>
                  <label>Max tokens <input type="number" min="1" required id="output-tokens"></label>
                  <button id="output-save">Save</button><button type="button" id="output-reset">Reset</button>
                </div>
                <small id="output-status" role="status"></small>
              </form></div>
              </section>
            <section id="connector-settings" data-settings-pane="connections" hidden aria-labelledby="connector-settings-title">
              <h2 id="connector-settings-title">MCP connections</h2>
              <div class="provider-toolbar"><button id="add-connector" type="button">＋ Add connection</button><button id="refresh-connectors" type="button">Refresh</button></div>
              <div id="connector-list"></div><small id="connector-settings-status" role="status"></small>
            </section>
            <section data-settings-pane="approvals" aria-labelledby="approval-settings-title" hidden>
            <h2 id="approval-settings-title">Approvals</h2>
            <form id="lead-approval-settings" class="setting-row" hidden>
              <div><label for="lead-approval-mode">Lead approval mode</label><small id="lead-approval-help"></small></div>
              <div class="setting-control"><select id="lead-approval-mode">
                <option value="ask">${approvalLabels.ask}</option><option value="auto-approve">${approvalLabels["auto-approve"]}</option>
                <option value="bypass-approvals">${approvalLabels["bypass-approvals"]}</option>
              </select><button type="submit">Save</button></div>
              <p id="lead-approval-status" role="status" class="setting-status"></p>
            </form>
            <section id="worker-approval-settings" aria-labelledby="worker-approval-title" hidden>
              <form id="worker-default-form" class="setting-row">
                <div><label for="worker-default-mode">Default worker approval mode</label>
                  <small>Applies to new and duplicated native workers on this Board.</small></div>
                <div class="setting-control">
                  <select id="worker-default-mode"><option value="ask">${approvalLabels.ask}</option><option value="auto-approve">${approvalLabels["auto-approve"]}</option></select>
                  <button type="submit" class="settings-button">Save</button>
                </div>
              </form>
              <div class="worker-approval-heading">
                <h3 id="worker-approval-title">Worker approval modes</h3>
                <button type="button" class="settings-button" id="apply-worker-default">Apply default to all</button>
              </div>
              <p class="worker-approval-note">With “${approvalLabels["auto-approve"]}”, ${approvalHelp["auto-approve"]} Mode changes apply to future actions. Pending requests still need a decision.</p>
              <div id="confirm-worker-default" hidden>
                <span></span>
                <button type="button" class="settings-button" id="cancel-worker-default">Cancel</button>
                <button type="button" class="settings-button primary" id="confirm-worker-apply">Apply</button>
              </div>
              <div id="worker-approval-list"></div>
              <p id="worker-approval-status" class="setting-status" role="status"></p>
            </section>
            <form id="board-update-settings" class="setting-row" hidden>
              <div>
                <label for="board-update-window">Board update window</label>
                <small>Seconds to collect routine updates for Lead. Set to 0 to deliver immediately.</small>
              </div>
              <div class="setting-control">
                <input id="board-update-window" type="number" min="0" max="60" step="1" value="5" required>
                <button type="submit" class="toggle">Save</button>
              </div>
              <p id="board-update-status" class="setting-status" role="status" hidden></p>
            </form>
            </section>
          </div>
        </section>
        <section class="thread agent-overview" id="agent-view" aria-label="Agent overview" hidden>
          <div class="agent-controls">
            <nav aria-label="Agent views"><a id="agent-chat-link">Chat</a><a id="agent-history-link">History</a></nav>
            <button id="agent-inspect" type="button" aria-label="Inspect session" title="Inspect session" aria-expanded="false" aria-controls="agent-tasks">
              <svg class="rail-icon" viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="3" width="16" height="14" rx="2"/><path d="M12 3v14"/></svg>
            </button>
          </div>
          <div class="agent-main">
            <p id="storage-notice" class="storage-notice" role="alert" hidden></p>
            <section id="agent-history" aria-label="Run history" hidden></section>
            <section id="agent-feed" class="chat-log" aria-label="Conversation"></section>
            <section id="procedure-question" hidden></section>
            <section id="agent-approvals" aria-label="Pending decisions" hidden></section>
            <form id="board-question" class="approval-callout" hidden><label for="board-answer" id="board-question-label"></label>
              <div id="board-answer-options"></div><input id="board-answer" maxlength="4000"><button type="submit">Answer</button><small role="status"></small></form>
            <section id="ticket-reply" aria-label="Ticket question" hidden></section>
            <form id="agent-compose" class="chat-compose">
              <textarea id="agent-text" rows="1" maxlength="4000" aria-label="Message to agent"></textarea>
              <div id="compose-attachment" hidden></div>
              <footer><input type="file" id="agent-file" hidden><button id="agent-attach" class="compose-add" type="button" aria-label="Attach a file or image"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M10 4v12M4 10h12"/></svg></button><span id="compose-auth" class="auth-wrap" hidden><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2 17 5v4c0 4-3 7-7 9-4-2-7-5-7-9V5z"/><path d="m7 9 2 2 4-4"/></svg><select id="compose-mode" aria-label="Lead approval mode in chat" aria-describedby="auth-tooltip"><option value="ask">${approvalLabels.ask}</option><option value="auto-approve">${approvalLabels["auto-approve"]}</option><option value="bypass-approvals">${approvalLabels["bypass-approvals"]}</option><option disabled hidden value="runtime">Managed by runtime</option></select><span id="auth-tooltip" role="tooltip"></span></span><span class="compose-space"></span><button id="compose-model" type="button"></button><button id="agent-send" type="submit" aria-label="Send message"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M10 15V5m-5 5 5-5 5 5"/></svg></button></footer>
              <small id="agent-delivery"></small><small id="agent-send-status" role="status"></small>
            </form>
          </div>
          <aside id="agent-tasks" class="agent-facts" aria-label="Agent inspector" hidden>
            <header><h2>Session details</h2></header>
            <div id="inspect-status"></div>
            <div id="inspect-model"></div>
            <details id="agent-current" open><summary><span id="ongoing-heading">Current</span><small id="current-count"></small></summary>
              <div id="agent-ongoing"></div>
            </details>
            <details id="agent-context" open><summary>Context &amp; usage <small id="context-percent"></small></summary>
              <div id="agent-context-body"></div>
            </details>
            <details id="queued-heading"><summary>Queued <small id="queue-count"></small></summary><div id="agent-queued"></div></details>
            <details id="agent-completions"><summary>Recently completed <small id="recent-count"></small></summary>
              <label class="recent-heading">Completed within <select id="recent-window">
                <option value="1">24 hours</option><option value="2" selected>48 hours</option>
                <option value="7">7 days</option><option value="30">30 days</option></select></label>
              <div id="agent-recent"></div></details>
            <details id="agent-messages"><summary>Agent messages <small id="agent-message-count"></small></summary>
              <div id="agent-mail"></div><div id="agent-rooms"></div>
            </details>
            <details id="agent-skills"><summary>Skills <small id="skill-count"></small></summary><div id="agent-skill-list"></div></details>
            <details id="agent-tools"><summary>Tools &amp; MCP <small id="tool-count"></small></summary>
              <div id="inspect-connections"></div><div id="inspect-tools"></div>
            </details>
            <details id="agent-permissions"><summary>Approvals &amp; permissions <small id="pending-count"></small></summary>
              <div id="inspect-permissions"></div>
            </details>
          </aside>
        </section>
        <section class="thread work-board" id="work-board" aria-label="Work board" hidden>
          <p id="work-notice" class="storage-notice" role="alert" hidden></p>
          <div class="work-tools">
            <fieldset class="view-switch" aria-label="Task layout">
              <label><input type="radio" name="layout" value="board" checked><span><i class="icon-board" aria-hidden="true"></i> Board</span></label>
              <label><input type="radio" name="layout" value="list"><span><i class="icon-list" aria-hidden="true"></i> List</span></label>
            </fieldset>
            <span id="work-count"></span>
            <button type="button" id="for-operator" class="work-primary" aria-pressed="false" hidden></button>
            <details id="display-options"><summary><i class="icon-display" aria-hidden="true"></i> Display</summary>
              <fieldset><legend>Visible fields</legend>
                <label><input type="checkbox" value="id" checked> Task ID</label>
                <label><input type="checkbox" value="owner" checked> Assignee</label>
                <label><input type="checkbox" value="role" checked> Role</label>
                <label><input type="checkbox" value="usage" checked> Token usage</label>
              </fieldset>
            </details>
          </div>
          <p id="work-receipt" role="status" hidden></p>
          <div class="work-split">
          <div id="work-columns" class="work-columns"></div>
          <section id="work-detail" class="work-detail" aria-label="Selected work card" hidden></section>
          <form id="work-editor" aria-labelledby="editor-title" hidden>
            <h2 id="editor-title">New task</h2>
            <div id="create-fields">
              <label>Title<input id="work-title" maxlength="200" required></label>
              <label>Description <small>optional</small><textarea id="work-description" rows="5"></textarea></label>
              <label>Acceptance criteria <small>defaults to the title</small><textarea id="work-criteria" rows="2"></textarea></label>
              <label>Parent task <small>optional</small><select id="work-parent"></select></label>
              <label><input type="checkbox" id="work-auto-complete"> Mark Done once all subtasks are Done</label>
            </div>
            <fieldset class="route-choices"><legend>Assign to</legend>
              <label><input type="radio" name="route" value="none" checked> Unassigned</label>
              <label><input type="radio" name="route" value="lead"> Let Lead assign</label>
              <label><input type="radio" name="route" value="human"> You</label>
              <label><input type="radio" name="route" value="role"> Role</label>
              <label><input type="radio" name="route" value="person"> Named worker</label>
            </fieldset>
            <label>Execution strategy<select id="work-strategy"></select></label>
            <label id="target-field" hidden>Assignment target<select id="work-target"></select></label>
            <label id="note-field" hidden>Handoff note <small>optional</small><textarea id="work-note" rows="2"></textarea></label>
            <p id="routing-preview" aria-live="polite"></p>
            <p id="editor-error" role="alert" hidden></p>
            <label><input type="checkbox" id="mute-channels"> Mute channel updates during this task</label>
            <div class="editor-actions"><button type="button" id="cancel-edit" class="toggle">Cancel</button>
            <button type="submit" id="save-work" class="work-primary">Create task</button></div>
          </form></div>
        </section>

      </div>
    </main>
    <aside id="reference-preview" role="tooltip" hidden></aside>
    <dialog id="plan-dialog" aria-labelledby="plan-title">
      <h2 id="plan-title">Attach plan to ticket</h2>
      <label>Ticket <select id="plan-ticket"></select></label>
      <div id="plan-preview"></div>
      <p id="plan-result" role="status"></p>
      <footer><button id="plan-cancel" type="button">Cancel</button><button id="plan-save" type="button" class="work-primary primary">Attach plan</button></footer>
    </dialog>
    <dialog id="ticket-gallery" aria-labelledby="ticket-gallery-title">
      <header class="ticket-gallery-toolbar">
        <h2 id="ticket-gallery-title">Ticket images</h2>
        <span id="ticket-gallery-count" aria-live="polite"></span>
        <a id="ticket-gallery-open" target="_blank" rel="noopener" aria-label="Open original in a new tab" title="Open original in a new tab">↗</a>
        <button id="ticket-gallery-close" type="button" autofocus aria-label="Close image gallery" title="Close image gallery">×</button>
      </header>
      <div class="ticket-gallery-stage">
        <button id="ticket-gallery-prev" type="button" aria-label="Previous image" title="Previous image">‹</button>
        <img id="ticket-gallery-image" alt="">
        <button id="ticket-gallery-next" type="button" aria-label="Next image" title="Next image">›</button>
      </div>
      <p id="ticket-gallery-caption" aria-live="polite"></p>
    </dialog>
  </div>
<dialog id="provider-dialog" aria-labelledby="provider-dialog-title"><div class="provider-sheet"><header><div><small id="provider-breadcrumb"></small><h2 id="provider-dialog-title"></h2></div><button id="provider-close" aria-label="Close">×</button></header>
              <div id="provider-body"></div><div id="provider-message" role="status"></div><footer id="provider-actions"></footer></div></dialog>
</body>
</html>`;

// The legacy portrait sprite has opaque tiles. Trace their silhouettes in tile
// coordinates (152 × 162.5) so chat and sidebar avatars work on either theme.
const chatOutlines = {
  robots: [
    "20,154 25,141 34,132 46,131 44,122 53,117 40,111 33,101 24,100 17,94 16,79 21,70 29,68 38,54 49,46 63,42 64,39 75,37 73,29 56,26 49,22 51,17 68,13 94,14 106,18 109,22 101,26 84,29 84,37 93,40 94,43 109,49 122,67 131,70 137,77 136,92 130,100 121,101 111,112 100,117 110,121 109,131 124,138 132,154",
    "20,154 24,142 33,133 47,128 42,120 47,114 29,104 27,96 14,95 12,62 25,58 32,58 40,40 53,34 59,27 92,26 101,31 116,42 123,57 134,58 142,64 142,94 124,97 112,110 102,114 113,126 128,134 136,154",
    "19,154 25,139 39,131 46,127 45,115 30,101 20,97 15,86 15,75 23,65 30,63 44,42 62,30 84,26 104,31 111,23 123,22 131,30 131,42 121,51 126,64 136,71 136,91 126,100 118,99 111,110 123,115 129,125 112,128 126,132 134,140 137,154",
    "22,154 29,139 43,131 48,116 34,108 28,98 17,95 11,84 13,68 21,59 31,57 40,42 53,34 74,30 98,34 105,20 102,11 110,7 115,12 111,21 105,38 118,55 132,58 140,69 140,87 134,96 125,99 114,111 102,116 109,127 125,135 132,154",
    "16,154 20,136 30,129 47,127 41,113 32,102 28,95 19,92 14,85 15,71 22,64 31,62 40,49 41,36 46,26 60,22 72,29 72,36 82,36 86,26 96,23 111,29 115,43 124,62 135,69 138,80 134,91 125,94 113,110 100,116 108,127 124,133 135,154",
  ],
  animals: [
    "14,155 18,141 27,128 26,109 33,103 21,96 17,77 23,66 31,53 20,40 21,20 50,34 74,30 94,35 134,21 133,40 123,53 134,72 140,86 132,100 125,105 129,116 125,129 140,155",
    "17,155 24,138 37,129 32,116 37,110 17,96 9,84 21,68 19,50 22,26 32,17 45,20 59,31 87,30 110,17 124,21 132,37 130,64 143,84 134,99 112,112 114,128 127,136 132,155",
    "25,155 28,139 41,130 42,115 48,110 29,100 11,85 25,70 20,44 25,19 32,11 47,17 64,37 91,37 111,14 124,13 131,24 132,48 126,72 141,85 128,99 111,110 119,126 132,137 138,155",
    "29,155 37,137 50,131 47,115 29,103 23,85 32,65 43,54 30,35 31,15 39,7 51,8 65,23 71,44 80,44 92,20 108,8 121,9 126,20 125,37 111,57 120,69 125,89 119,103 103,114 111,128 125,138 131,155",
    "20,155 25,137 41,126 40,114 22,102 14,90 24,67 19,43 23,27 38,22 58,34 90,33 109,23 126,27 134,42 130,68 141,91 130,104 111,115 111,126 129,135 134,155",
  ],
};
const portraitCrops=Object.entries(chatOutlines).flatMap(([theme,tiles])=>tiles.map((outline,i)=>{
  const points=outline.split(" ").map(point=>{
    const [x,y]=point.split(",").map(Number);
    return (x!/1.52).toFixed(1)+"% "+(y!/1.625).toFixed(1)+"%";
  });
  return 'html[data-avatars="'+theme+'"] :is(#agent-feed,#agent-scroll) .agent-portrait[data-portrait="'+i+'"]::after { clip-path:polygon('+points.join(",")+') }';
})).join("\n");

export const css = `
.muted-channel { color:var(--muted); width:14px; height:14px; flex:none } .journal-row {padding:6px 0; border-bottom:1px solid var(--line)} .journal-row summary {cursor:pointer} #channel-posts {max-height:14em;overflow:auto}

:root {
  color-scheme: light dark;
  font: 14px/1.5 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: var(--ink);
  background: var(--sidebar);
  --content-gutter: clamp(14px, 4vw, 48px);
  --content-top: 24px;
  --body-size: 14px;
  --section-size: 13px;
  --metadata-size: 12px;
  --body-line: 20px;
  /* Keep the chrome neutral. Reserve color for state, diffs and artwork. */
  --surface: light-dark(#fff, #171717);
  --surface-raised: light-dark(#fff, #242424);
  --sidebar: light-dark(#f9f9f9, #202020);
  --surface-subtle: light-dark(#fafafa, #1c1c1c);
  --surface-muted: light-dark(#f3f3f3, #262626);
  --surface-hover: light-dark(#ededed, #333);
  --ink: light-dark(#202020, #f2f2f2);
  --text: light-dark(#424242, #dedede);
  --muted: light-dark(#707070, #a0a0a0);
  --quiet: light-dark(#737373, #a6a6a6);
  --line: light-dark(#e8e8e8, #353535);
  --control-border: light-dark(#d9d9d9, #494949);
  --rail-line: light-dark(#bcbcbc, #666);
  --canvas-dot: light-dark(#d6d6d6, #414141);
  --accent: light-dark(#262626, #fff);
  --accent-ink: var(--ink);
  --accent-soft: light-dark(#eaeaea, #303030);
  --accent-hover: light-dark(#f4f4f4, #2b2b2b);
  --accent-line: light-dark(#d2d2d2, #555);
  --accent-edge: light-dark(#808080, #999);
  --link: light-dark(#245a91, #9bc8fa);
  --focus: var(--ink);
  --primary: light-dark(#111, #f5f5f5);
  --on-primary: var(--surface);
  --success: light-dark(#255e46, #a0d6be);
  --success-soft: light-dark(#e5f5eb, #24382f);
  --success-tint: light-dark(#f1f9f5, #232f2a);
  --success-mark: light-dark(#32936b, #72c5a2);
  --warning: light-dark(#805213, #f2cd85);
  --warning-soft: light-dark(#fff0d6, #3c3025);
  --warning-line: light-dark(#e7d0a6, #695333);
  --warning-mark: light-dark(#ad7b24, #e0b057);
  --error: light-dark(#913628, #f0abae);
  --error-soft: light-dark(#fbeaf0, #442933);
  --error-mark: light-dark(#c77b70, #dc9298);
  --neutral-mark: light-dark(#929292, #999);
  --worker-ink: var(--text);
  --worker-soft: var(--surface-muted);
  --neutral-ink: var(--text);
  --neutral-soft: var(--surface-muted);
  --shadow: light-dark(#00000012, #00000060);
  --selection-ring: light-dark(#00000012, #ffffff20);
}
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; min-width: 0; }
button { font: inherit; cursor: pointer; }
a { color: var(--link); }
input, select, textarea { accent-color: var(--accent); }
:where(a, button, input, select, summary, textarea):focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.shell { display: grid; grid-template-columns: clamp(200px, 21vw, 260px) minmax(0, 1fr); min-height: 100dvh; padding: 8px 8px 8px 0; }
.sidebar {
  background: var(--sidebar); color: light-dark(#303030, var(--text)); padding: 17px 12px;
  font: 500 13.4px/1.3 -apple-system, BlinkMacSystemFont, Inter, "Helvetica Neue", Arial, sans-serif;
  letter-spacing: -.018em; -webkit-font-smoothing: antialiased;
}
.agent-overview h2 { font-size: 16px; }
.agent-overview article { padding: 12px 0; border-bottom: 1px solid var(--line); }
.agent-overview p { color: var(--muted); }

.nav-group { margin-top: 20px; }
.nav-group h2 { font-size: 12px; color: var(--muted); font-weight: 600; margin: 0 8px 6px; }
.nav-item {
  width: 100%; display: flex; align-items: center; gap: 9px; text-align: left; min-height: 36px;
  border: 0; border-radius: 7px; padding: 6px 8px; margin: 2px 0;
  color: inherit; background: transparent; font-size: 13px; font-weight: 550;
}
.nav-item:focus-visible { outline-color: var(--focus); }
.hash { width: 21px; text-align: center; font-size: 17px; color: var(--accent-ink); line-height: 1; }
.nav-agent { min-width: 0; }
.sandbox-name { display: block; overflow: hidden; text-overflow: ellipsis; font-size: 11px; font-weight: 450; color: var(--muted); }
.avatar {
  display: grid; place-items: center; flex-shrink: 0; width: 34px; height: 34px; border-radius: 9px;
  font-size: 14px; font-weight: 720; line-height: 1;
}
.avatar.lead { background: var(--success-soft); color: var(--success); }
.avatar.worker { background: var(--worker-soft); color: var(--worker-ink); }
.nav-item .avatar { width: 21px; height: 21px; border-radius: 5px; font-size: 10px; }
.workspace { min-width: 0; height: 100dvh; display: grid; grid-template-rows: auto minmax(0, 1fr); }
.toolbar {
  display: flex; justify-content: space-between; align-items: center; gap: 14px;
  min-height: 62px; padding: 9px 25px; border-bottom: 1px solid var(--line); background: var(--surface);
}
.toolbar h1 { margin: 0; display: flex; align-items: center; gap: 10px; font-size: 19px; line-height: 1.15; letter-spacing: -.025em; }
.header-hash { color: var(--accent-ink); font-size: 19px; font-weight: 590; }
.toolbar-actions { display: flex; align-items: center; gap: 14px; }
.connection { color: var(--muted); font-size: 12px; white-space: nowrap; display: flex; align-items: center; gap: 6px; }
.connection::before { content: ""; width: 7px; height: 7px; background: var(--neutral-mark); border-radius: 50%; }
.connection[data-state=live] { color: var(--success); }
.connection[data-state=live]::before { background: var(--success-mark); }
.toggle {
  border: 1px solid var(--line); border-radius: 7px; padding: 5px 9px; display: flex; align-items: center;
  gap: 7px; color: var(--text); background: var(--surface); font-size: 12px; font-weight: 600;
}
.toggle:hover { background: var(--surface-hover); }
.toggle[aria-expanded=true] { color: var(--accent-ink); border-color: var(--accent-line); background: var(--accent-soft); }
.panel-icon { width: 13px; height: 11px; border: 1px solid currentColor; border-radius: 2px; position: relative; }
.panel-icon::after { content: ""; position: absolute; top: 0; bottom: 0; right: 3px; border-left: 1px solid currentColor; }
.workspace-grid { display: grid; grid-template-columns: minmax(0, 1fr) auto; min-height: 0; overflow: hidden; }
.thread { min-width: 0; overflow: auto; padding: 16px clamp(18px, 2.5vw, 36px) 26px; }
.tag, .status, .count {
  border-radius: 5px; background: var(--accent-soft); color: var(--accent-ink); font-size: 11px;
  font-weight: 620; padding: 1px 6px; white-space: nowrap;
}
.tag.result { background: var(--success-soft); color: var(--success); }
.task p { margin: 3px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.board-header { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; }
.board-header h2 { font-size: 14px; margin: 0; font-weight: 690; }
.count { color: var(--muted); background: var(--neutral-soft); min-width: 19px; text-align: center; }
.task { min-width: 0; padding: 12px; margin-bottom: 9px; background: var(--surface); border: 1px solid var(--line); border-radius: 9px; }
.task-meta { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px; align-items: center; }
.task-id { color: var(--muted); font: 11px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
.task p.task-text { margin-top: 8px; font-weight: 550; }
.task .detail { margin-top: 8px; color: var(--warning); font-size: 12px; }
.task .result { margin-top: 9px; padding-top: 8px; border-top: 1px solid var(--line); font-size: 12px; color: var(--muted); }
.task[data-status=waiting], .task[data-status=needs_check] { border-color: var(--warning-line); }
.status.waiting, .status.needs_check { color: var(--warning); background: var(--warning-soft); }
.status.completed { color: var(--success); background: var(--success-soft); }
.status.failed { color: var(--error); background: var(--error-soft); }
.status.cancelled { color: var(--muted); background: var(--surface-muted); }
.empty { color: var(--muted); font-size: 13px; margin: 12px 0; }
.task .task-worker { color: var(--muted); font-size: 11px; }
.task-action {
  border: 0; border-radius: 5px; padding: 3px 7px; background: var(--accent-soft); color: var(--accent-ink);
  font-size: 12px; font-weight: 650;
}
.task-action:hover { background: var(--accent-soft); }
.task > .task-action { margin-top: 10px; }
.trace { list-style: none; padding: 0 0 0 12px; margin: 13px 0 0; border-left: 1px solid var(--line); }
.trace-event { margin: 0 0 12px; position: relative; font-size: 12px; overflow-wrap: anywhere; }
.trace-event::before { content: ""; position: absolute; top: 5px; left: -16px; width: 7px; height: 7px; background: var(--accent); border-radius: 50%; }
.trace-event[data-kind=approval]::before { background: var(--warning-mark); }
.trace-event[data-kind=tool]::before { background: var(--success-mark); }
.trace-event strong { display: block; }
.trace-meta { color: var(--muted); }
.session-event p { margin:5px 0 0; white-space:pre-wrap; overflow-wrap:anywhere }
.session-timeline { margin: 21px 0 0 5px; padding-left: 18px; }
.session-event { margin-bottom: 15px; }
.session-event::before { left: -22px; top: 8px; }
.session-event[data-kind=handoff]::before { background: var(--accent); }
.session-event[data-kind=result]::before { background: var(--success-mark); }
.session-event .event-heading { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 8px; }
.session-event strong { display: inline; color: var(--ink); font-size: 13px; }
.session-event .task-action { margin-top: 6px; }
.event-agent { color: var(--success); background: var(--success-soft); }
.event-agent.worker { color: var(--accent-ink); background: var(--accent-soft); }
.status.interrupted { color: var(--warning); background: var(--warning-soft); }
.storage-notice { color: var(--warning); padding: 8px 10px; border: 1px solid var(--warning-line); background: var(--warning-soft); border-radius: 6px; }
@media (max-width: 860px) {
  .workspace-grid { display: flex; flex-direction: column; }
  .thread { flex: 1; }
}
@media (max-width: 590px) {
  .shell { display: block; }
  .sidebar { padding: 9px 13px; }
  .sidebar nav, .nav-group { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
  #worker-views { display: flex; flex-wrap: wrap; gap: 4px; }
  .nav-group, #work-link { margin: 0; }
  .nav-group h2 { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden; white-space: nowrap; }
  .nav-item { width: auto; min-height: 32px; margin: 0; padding: 4px 6px; gap: 5px; }
  .sandbox-name { display: none; }
  .workspace { height: auto; }
  .toolbar { min-height: 51px; padding: 7px 13px; }
  .toolbar h1 { font-size: 17px; gap: 6px; }
  .toolbar-actions { gap: 9px; }
  .workspace-grid { overflow: visible; }
  .thread { min-height: 68dvh; overflow: visible; padding: 8px 14px 20px; }
  .work-columns { grid-template-columns: repeat(2, minmax(0, 1fr)); overflow: visible; }
  .work-column { min-height: 72px; }
}

#work-editor h2 { margin:0 0 12px;font-size:19px }
#work-editor label { display:block;font-size:13px;font-weight:600;margin:0 0 10px }
#work-editor small { color:var(--muted);font-weight:400 }
#work-editor input:not([type=radio]):not([type=checkbox]),#work-editor textarea,#work-editor select { display:block;font:inherit;font-weight:400;color:inherit;margin-top:4px;width:100%;padding:7px;border:1px solid var(--control-border);border-radius:6px;background:var(--surface) }
#work-editor textarea { resize:vertical }
#work-editor label:has(input[type=checkbox]),#work-editor .route-choices label { font-weight:400 }
.route-choices { border:0;margin:0 0 12px;padding:0 }
.route-choices legend { font-weight:650;margin-bottom:5px }
#work-editor .route-choices label { border:1px solid var(--line);margin:0;padding:6px 8px;cursor:pointer }
.route-choices label:has(:checked) { background:var(--success-soft) }
#routing-preview,#work-receipt { background:var(--success-soft);border-left:3px solid var(--success-mark);padding:8px 10px;font-size:12px }
#editor-error { color:var(--error) }
.editor-actions { justify-content:flex-end }
.agent-overview { display:grid; grid-template-columns:minmax(0,1fr) minmax(195px,24%); padding:0; overflow:hidden; background:var(--surface); min-height:0 }
.agent-main {
 min-height:0; min-width:0; display:flex; flex-direction:column;
 --session-width:816px;
 --session-gutter:clamp(12px,3vw,28px);
 --agent-avatar:30px;
 --agent-message-gap:11px;
}
#agent-feed,#agent-history,#room-scroll {
 min-height:0; overflow:auto; scrollbar-gutter:stable;
 padding:var(--content-top) var(--content-gutter) 24px;
}
#agent-history { flex:1 1 0 }
#agent-feed > .chat-day { justify-content:flex-start; margin:18px 0 14px; }
#agent-feed > .chat-day:first-child,#agent-feed > .empty:first-child,#agent-history .board-activity > .empty:first-child { margin-block-start:0; }
#agent-feed > .chat-day::before,#agent-feed > .chat-day::after { content:none; }
#agent-feed {
 overflow-anchor:none; scrollbar-gutter:auto;
 padding-inline:max(var(--session-gutter), (100% - var(--session-width))/2);
}
#agent-feed > .chat-message { max-width:100% }
#agent-feed .lead-thread-message.agent .chat-body { max-width:73ch }
#agent-feed .user { justify-content:flex-end; margin-inline-start:auto; width:fit-content; max-width:min(86%,70ch) }
#agent-feed .user .chat-avatar { display:none }
#agent-feed .user .chat-body { display:grid; grid-template-columns:minmax(0,1fr); justify-items:end; max-width:100% }
#agent-feed .user header { justify-content:flex-end; flex-wrap:wrap; gap:2px 8px; text-align:end; color:var(--muted); font-size:12px }
#agent-feed .user header strong { font-weight:500 }
#agent-feed .user header .chat-note { margin:0; font-size:12px }
#agent-feed .user:not(.delivery-pending):not(:hover):not(:focus-within) header { opacity:0 }
#agent-feed .user .chat-content {
 width:fit-content; max-width:100%; padding:9px 15px;
 border-radius:18px; background:light-dark(#f4f4f4,#303030);
}
#agent-feed .user .chat-content:has(.lead-message-text:empty) {display:none}
#agent-feed .user .sent-file {max-width:100%}
#agent-feed .user:focus-visible { outline:2px solid var(--focus); outline-offset:3px; border-radius:12px }
#agent-feed .chat-message-window { line-height:var(--body-line); }
#agent-feed .chat-body time { font-size:12px; }
.approval-callout { margin:8px 16px; padding:10px 14px; border-radius:7px; background:var(--warning-soft); color:var(--warning)!important; font-size:13px }
.chat-log { min-height:0; overflow:auto; flex:1; scrollbar-gutter:stable; padding:16px clamp(14px,4vw,48px) 20px }
.chat-day { display:flex; gap:12px; align-items:center; justify-content:center; color:var(--muted); font-size:11px; font-weight:650; margin:7px 0 18px }
.chat-day::before,.chat-day::after { content:""; height:1px; flex:1; background:var(--line) }
.agent-overview .chat-message,#room-messages .chat-message { display:flex; align-items:flex-start; gap:var(--agent-message-gap,11px); max-width:78ch; border:none; padding:0; margin:0 0 21px }
.chat-avatar { flex:none; display:grid; place-items:center; width:var(--agent-avatar,30px); height:var(--agent-avatar,30px); border-radius:9px; font-size:13px; font-weight:700; color:var(--worker-ink); background:var(--worker-soft) }
.chat-message.user .chat-avatar { color:var(--success); background:var(--success-soft) }
.chat-message.system .chat-avatar { color:var(--neutral-ink); background:var(--neutral-soft) }
.chat-body { min-width:0 }
.chat-body header { display:flex; align-items:baseline; gap:9px; font-size:13px }
.chat-body time,.chat-note { color:var(--muted); font-size:11px; font-weight:450 }
.agent-overview .chat-body p,.chat-message summary { color:var(--text); font-size:14px; line-height:1.55; white-space:pre-wrap; overflow-wrap:anywhere; margin:4px 0 }
.chat-message summary,.event-log summary { cursor:pointer }
.chat-note { display:block; margin:4px 0 }
.event-log { margin:0 0 18px 41px; padding:10px 13px; border:1px solid var(--line); border-radius:7px; font-size:12px; color:var(--muted) }
#ticket-reply { width:min(var(--session-width),100% - 2 * var(--session-gutter)); margin:8px auto 0; padding:12px 16px; border:1px solid var(--line); border-radius:12px; max-height:52vh; overflow:auto; font-size:14px; overflow-wrap:anywhere }
#ticket-reply header { display:flex; align-items:center; flex-wrap:wrap; gap:10px; color:var(--muted); margin-bottom:6px }
#ticket-reply select { color:inherit; background:var(--surface); border:0; border-radius:5px; margin-left:-5px; font:inherit; font-size:13px; padding:3px; cursor:pointer; max-width:100% }
#ticket-reply select:hover {background:var(--surface-muted)}
#ticket-reply [role="status"] {color:var(--muted)}
#ticket-reply header button { margin-left:auto; padding:4px 8px; font-size:13px }
#ticket-reply header a {font-size:12px}
#ticket-reply.deferred {border:0;padding:0 10px}
#ticket-reply.deferred header {margin:0}
.question-prompt {line-height:1.45}
.question-choices {display:grid;gap:3px;margin-block:8px 2px}
.question-choices button {display:flex;align-items:baseline;gap:4px 10px;flex-wrap:wrap;font:inherit;font-size:14px;padding:7px 10px;text-align:left;border:1px solid transparent;border-radius:8px;background:var(--surface);color:var(--ink);cursor:pointer}
.question-choices button::before {content:"";border:1px solid var(--muted);border-radius:50%;width:12px;height:12px;box-sizing:border-box;flex:none}
.question-choices button[aria-pressed=true]::before {border:4px solid var(--accent)}
.question-choices button:hover,.question-choices button[aria-pressed=true] {background:var(--surface-muted)}
.question-choices button small {font-size:12px;color:var(--muted);margin:0}
.question-choices button .recommended {font-weight:550}
.question-choices .choice-detail {flex-basis:100%;padding-left:22px}
.chat-compose { flex:none; margin:8px clamp(12px,3vw,38px) 18px; padding:10px 12px; background:var(--surface); border:1px solid var(--control-border); border-radius:12px; box-shadow:0 3px 12px var(--shadow) }
.chat-compose:focus-within { border-color:var(--accent-edge) }
.chat-compose textarea { box-sizing:border-box; width:100%; border:0; outline:0; resize:vertical; min-height:44px; max-height:20vh; font:inherit; font-size:14px; background:transparent; color:inherit }
.chat-compose footer { display:flex; align-items:center; gap:12px; justify-content:space-between }
.chat-compose small { font-size:11px; color:var(--muted) }
.chat-compose button { border:0; border-radius:7px; background:var(--primary); color:var(--on-primary); font-size:12px; font-weight:600; padding:6px 12px; white-space:nowrap }

.chat-compose textarea {resize:none;min-height:30px;max-height:140px;line-height:1.5;overflow:auto}
.chat-compose footer {justify-content:flex-start}
#agent-delivery {flex:1}
#agent-send {display:grid;place-items:center;border-radius:50%;width:30px;height:30px;padding:0;flex:none}
.chat-compose svg {width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.chat-compose button:disabled { opacity:.45 }
.chat-compose[data-access="viewer"] {box-shadow:none;border-color:var(--line);background:transparent}
#agent-delivery:empty,#agent-send-status:empty {display:none}
.chat-compose .compose-add,.chat-compose .remove-file {background:transparent;color:var(--muted);padding:5px}
.chat-compose .compose-add:hover {background:var(--accent-hover)}
#compose-attachment:not([hidden]),.sent-file {display:flex;width:fit-content;align-items:center;gap:8px;border:1px solid var(--line);border-radius:8px;padding:5px 8px;margin:4px 0;color:var(--ink);font-size:12px;overflow-wrap:anywhere}
#compose-attachment img,.sent-file img {width:46px;height:36px;object-fit:contain;border-radius:4px}
.agent-facts { min-width:0; overflow:auto; padding:20px 16px; background:var(--surface-subtle); border-left:1px solid var(--line) }
.agent-facts h2 { margin:0 0 18px; letter-spacing:-.02em }
.agent-facts h3,.agent-facts dt { color:var(--muted); font-size:11px; font-weight:650 }
.agent-facts dd { margin:3px 0 13px; font-size:13px; font-variant-numeric:tabular-nums }
.assignment-link { display:block; padding:8px 0; border-top:1px solid var(--line); overflow-wrap:anywhere }
@media(max-width:860px) {
  .agent-overview { grid-template-columns:minmax(0,1fr) }
  .agent-facts { display:none }
}
@media(max-width:590px) {
  .workspace { height:83dvh; min-height:450px }
  .workspace-grid { overflow:hidden }
  .thread.work-board,.thread.agent-overview { min-height:0; overflow:hidden }
  .work-columns { overflow:auto }
  .chat-compose { margin-bottom:6px }
}

/* Match the message line limits in mailroom-client.ts. */
.chat-content { margin:4px 0; }
.chat-message-window { line-height:1.55; font-size:14px; max-block-size:4lh; overflow:clip; transition:max-block-size .2s ease; }
.chat-content.expanded .chat-message-window { max-block-size:18lh; overflow:auto; overscroll-behavior:contain; }
.chat-content.restored .chat-message-window { transition:none }
.chat-message .chat-message-window .chat-text,
.chat-message .chat-message-window .lead-message-text { line-height:inherit; font-size:inherit; margin:0; white-space:pre-wrap; overflow-wrap:anywhere; }
.chat-more { padding:3px 0; background:none; border:none; color:var(--accent-ink); font:inherit; font-size:12px; cursor:pointer; }
.chat-more:hover { text-decoration:underline; }
@media (prefers-reduced-motion:reduce) { .chat-message-window { transition:none; } }
.sidebar { padding:14px 9px }
.nav-item { font-weight:500; min-height:32px; border-radius:6px }
.nav-item .hash { color:var(--muted); font-size:16px }
.workspace { height:calc(100dvh - 16px); overflow:hidden; background:var(--surface); border:1px solid var(--control-border); border-radius:13px; box-shadow:0 1px 3px var(--shadow) }
.workspace-grid { grid-template-columns:minmax(0,1fr); grid-template-rows:minmax(0,1fr) }
.toolbar { min-height:48px; padding:8px 20px; gap:12px; background:var(--surface) }
.header-content { display:flex; align-items:center; flex-wrap:wrap; gap:8px; min-width:0 }
.toolbar h1 { font-size:15px; font-weight:600; letter-spacing:-.02em }
.toolbar:has(#agent-subtitle:not([hidden])) h1 { font-weight:500 }
#connection[data-state=live] { display:none }
#connection { margin-left:auto }
#back-board { font-size:13px; color:var(--muted); text-decoration:none }
#back-board:hover { color:var(--link) }
#back-board:not([hidden])::after { content:"›"; margin-left:9px; color:var(--quiet) }
#agent-subtitle { display:inline-flex; align-items:center; gap:8px; font-size:12px; color:var(--muted) }
#agent-subtitle>span+span::before { content:"·"; margin-right:8px }
.agent-dot { display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--neutral-mark) }
.agent-dot[data-status=Working] { background:var(--success-mark) }
.agent-dot[data-status="Awaiting approval"] { background:var(--warning-mark) }
.agent-facts { background:var(--surface-subtle) }
.agent-facts h2 { font-size:12px; font-weight:600; margin:0 0 7px }
.recent-heading { display:flex; align-items:baseline; gap:6px; flex-wrap:wrap; justify-content:space-between; margin-bottom:8px }
#recent-window { font:inherit; font-size:11px; color:var(--muted); border:1px solid var(--line); border-radius:5px; background:var(--surface); padding:3px }
.assignment-link { display:grid; gap:1px; padding:9px 0; color:var(--text); text-decoration:none; font-size:12px; font-weight:500 }
.assignment-link small { color:var(--muted); font-size:10px; font-weight:500 }
.rail-empty { font-size:12px; margin:4px 0 }
.page-link { color:var(--link); font-size:12px; text-decoration:none; font-weight:550 }
.page-link:hover,.assignment-link:hover { text-decoration:underline }
.work-board { display:flex; flex-direction:column; min-height:0; overflow:hidden; padding:0 9px 10px; background:var(--surface) }
.work-tools { flex:none; display:flex; align-items:center; gap:10px; padding:11px 6px; position:relative; z-index:3 }
.work-tools fieldset { min-width:0 }
.view-switch { position:relative; isolation:isolate; display:grid; grid-template-columns:1fr 1fr; gap:0; padding:3px; margin:0; background:var(--surface-muted); border:1px solid var(--line); border-radius:10px }
.view-switch::before { content:""; position:absolute; z-index:-1; pointer-events:none; top:3px; bottom:3px; left:3px; width:calc(50% - 3px); border-radius:7px; background:var(--surface-hover); box-shadow:0 1px 4px var(--shadow); transition:transform 150ms ease-out }
.view-switch:has([value=list]:checked)::before { transform:translateX(100%) }
@media(prefers-reduced-motion:reduce) { .view-switch::before { transition:none } }
.view-switch label { position:relative; cursor:pointer }
.view-switch input { position:absolute; opacity:0; width:1px; height:1px }
.view-switch span { display:flex; align-items:center; justify-content:center; gap:6px; padding:4px 10px; border-radius:7px; font-size:12px; font-weight:550; color:var(--muted); user-select:none }
.view-switch input:checked+span { color:var(--ink) }
.view-switch input:focus-visible+span { outline:2px solid var(--focus); outline-offset:1px }
.icon-board,.icon-list,.icon-display { display:inline-block; position:relative; width:13px; height:11px; flex:none }
.icon-board { border:1.3px solid currentColor; border-radius:2px; background:linear-gradient(90deg,transparent 42%,currentColor 42% 54%,transparent 54%) }
.icon-list { height:9px; border-block:1.3px solid currentColor; background:linear-gradient(transparent 43%,currentColor 43% 57%,transparent 57%) }
.icon-display { height:8px; border-block:1.3px solid currentColor }
.icon-display::before,.icon-display::after { content:""; position:absolute; border:1px solid currentColor; border-radius:50%; background:var(--surface); width:3px; height:3px }
.icon-display::before { top:-3px; left:2px }.icon-display::after { bottom:-3px; right:2px }
#work-count { color:var(--muted); font-size:12px }
#display-options { position:relative; margin-left:auto }
#display-options summary { display:flex; align-items:center; gap:7px; padding:4px 10px; background:var(--surface); color:var(--muted); font-size:12px; border:1px solid var(--line); cursor:pointer; list-style:none; border-radius:6px }
#display-options summary::-webkit-details-marker { display:none }
#display-options[open] summary { background:var(--surface-muted) }
#display-options fieldset { position:absolute; right:0; top:calc(100% + 5px); width:175px; padding:9px; margin:0; background:var(--surface-raised); border:1px solid var(--line); box-shadow:0 5px 20px var(--shadow); border-radius:9px }
#display-options legend { float:left; width:100%; color:var(--muted); font-size:11px; padding:3px 6px }
#display-options label { clear:both; display:flex; align-items:center; gap:8px; padding:5px; font-size:13px; border-radius:4px; cursor:pointer }
#display-options label:hover { background:var(--surface-muted) } #display-options input { accent-color:var(--accent) }
.work-primary { background:var(--surface-muted); color:var(--ink); font-size:12px; font-weight:550; padding:5px 10px; border:1px solid var(--control-border); border-radius:6px }
.toolbar:has(.board-actions) {flex-wrap:wrap}
.board-actions {margin-inline-start:auto;justify-content:flex-end;flex-wrap:wrap;gap:8px;max-width:100%}
.board-actions button {white-space:nowrap}
#board-mode {position:relative;font-size:13px;font-weight:500;line-height:18px;color:var(--text)}
#board-mode summary {display:flex;align-items:center;gap:6px;padding:6px 8px;border-radius:6px;list-style:none;cursor:pointer;white-space:nowrap}
#board-mode summary:hover {background:var(--surface-hover)}
#board-mode summary::-webkit-details-marker {display:none}
.mode-icon {width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
#board-mode:not([data-operator]) summary .icon-operator,#board-mode[data-operator] summary .icon-view {display:none}
.mode-chevron {width:14px;height:14px;color:var(--muted);stroke-width:2}
#board-mode[open] .mode-chevron {transform:rotate(180deg)}
.mode-menu {position:absolute;right:0;top:calc(100% + 5px);z-index:12;width:max-content;max-width:calc(100vw - 32px);background:var(--surface-raised);border:1px solid var(--control-border);border-radius:8px;padding:5px;box-shadow:0 5px 20px var(--shadow)}
.mode-menu button {display:grid;grid-template-columns:16px minmax(0,1fr) 16px;align-items:center;gap:2px 9px;width:100%;border:0;border-radius:4px;background:transparent;color:var(--ink);font:inherit;text-align:left;white-space:normal;padding:8px}
.mode-menu button:enabled:hover {background:var(--surface-muted)}
.mode-menu button[aria-pressed="false"] .mode-check {visibility:hidden}
.mode-menu button:disabled {opacity:.6}
.mode-menu small {grid-column:2;color:var(--muted);font-size:12px;font-weight:400;line-height:17px}
.work-primary:disabled {opacity:.48;cursor:default}
.work-primary:hover { background:var(--surface-muted) }
.work-split { flex:1; min-height:0; min-width:0; display:flex; flex-direction:column }
.work-columns { height:100%; display:grid; align-items:start; grid-template-columns:repeat(5,minmax(min(340px,86%),1fr)); gap:8px; overflow:auto; overscroll-behavior-x:contain; scrollbar-width:thin; padding-bottom:5px }
.work-column { min-width:0; border-radius:7px; padding:8px; background:linear-gradient(var(--surface-muted),var(--surface-subtle)); min-height:92px }
.work-column h2 { display:flex; align-items:center; gap:7px; min-height:24px; margin:0 2px 8px; font-size:12px; font-weight:580; color:var(--text) }
.work-column .count { background:transparent; color:var(--muted); padding:0; font-weight:480 }
.work-dot { display:inline-grid; place-items:center; width:12px; height:12px; border:1.5px dotted var(--neutral-mark); border-radius:50%; flex:none }
[data-stage=active] .work-dot { border:1.5px solid var(--warning-mark); background:linear-gradient(90deg,var(--warning-mark) 50%,transparent 50%) }
[data-stage=blocked] .work-dot { border:1.5px solid var(--error-mark) }
[data-stage=review] .work-dot { border:1.5px solid var(--accent-edge); background:var(--worker-soft) }
[data-stage=done] .work-dot { border:0; color:var(--on-primary); background:var(--accent) }
[data-stage=done] .work-dot::before { content:"✓"; font:700 9px/1 system-ui }
.work-card { display:flex; flex-direction:column; align-items:start; width:100%; min-width:0; gap:6px; text-align:left; font:inherit; background:var(--surface-raised); color:var(--ink); padding:11px 12px; margin:0 0 6px; border:1px solid var(--control-border); border-radius:8px; box-shadow:0 1px 2px var(--shadow) }
.work-card:hover { border-color:var(--accent-edge); box-shadow:0 2px 5px var(--shadow) }
.work-card strong { font-size:14px; font-weight:450; line-height:1.45; overflow-wrap:anywhere; letter-spacing:-.01em }
.work-card .task-id,.usage-cell { font-size:11px; color:var(--muted); font-variant-numeric:tabular-nums }
.card-meta { display:flex; flex-wrap:wrap; align-items:center; gap:5px; margin-top:2px }
.agent-pill { display:inline-flex; align-items:center; gap:5px; min-width:0; max-width:100%; padding:2px 7px; border:1px solid var(--control-border); border-radius:999px; font-size:11px; line-height:1.45; color:var(--text) }
.agent-pill .agent-role { color:var(--muted) }
.agent-pill .agent-role,.agent-pill .agent-name { min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis }
.agent-pill .robot-icon { display:inline-flex; flex:none; color:var(--muted) }
.robot-icon svg { width:14px; height:14px }
.work-board[data-layout=board] .card-meta { max-width:100% }
.owner-pill,.role-pill { display:inline-flex; gap:4px; align-items:center; border:1px solid var(--line); border-radius:12px; color:var(--muted); font-size:10px; line-height:1.5; padding:1px 6px }
.owner-pill::before { content:""; width:6px; height:6px; border-radius:50%; background:var(--accent-edge) }
.usage-cell { white-space:nowrap }
.short-usage,.work-board[data-layout=list] .exact-usage { display:none }
.work-board[data-layout=list] .short-usage { display:inline }
.work-board[data-layout=list] .work-columns { display:block; padding:0 6px; container-type:inline-size }
.work-board[data-layout=list] .work-column { padding:0; margin:0 0 8px; min-height:0; background:transparent }
.work-column summary { display:flex; align-items:center; gap:8px; min-height:36px; padding:6px 14px; border-radius:8px; color:var(--text); background:var(--surface-muted); font-size:13px; font-weight:550; cursor:pointer; list-style:none }
.work-column summary::-webkit-details-marker { display:none }
.work-column summary::before { content:""; width:0; height:0; border-left:5px solid var(--neutral-mark); border-top:3px solid transparent; border-bottom:3px solid transparent; margin-right:6px }
.work-column[open] summary::before { transform:rotate(90deg) }
.work-column summary:hover { background:var(--surface-hover) }
.work-column summary:focus-visible { outline:2px solid var(--focus); outline-offset:-2px }
.work-board[data-layout=list] .work-card { flex-direction:row; align-items:center; margin:0; border:0; border-radius:5px; background:transparent; box-shadow:none; gap:10px; min-height:44px; padding:6px 16px 6px 35px; position:relative }
.work-board[data-layout=list] .work-card:hover { background:var(--surface-muted) }
.work-board[data-layout=list] .work-card strong { flex:1; min-width:0; font-size:14px; font-weight:500; white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
.work-board[data-layout=list] .task-id { flex:0 0 8ch; font-family:inherit; font-size:var(--metadata-size); text-transform:uppercase; white-space:nowrap; color:var(--muted) }
.work-board[data-layout=list] .card-meta { flex-wrap:nowrap; margin:0; gap:12px; overflow:hidden }
.work-board[data-layout=list] .role-pill,.work-board[data-layout=list] .owner-pill { border:0; padding:0; border-radius:0; font-size:12px; color:var(--muted) }
.work-board[data-layout=list] .role-pill { order:-1 }
.work-board[data-layout=list] .owner-pill::before { content:attr(data-initial); width:18px; height:18px; border-radius:50%; display:grid; place-items:center; background:var(--accent-soft); color:var(--accent-ink); font-size:10px; font-weight:650 }
.work-board[data-layout=list] .usage-cell { flex:0 0 9ch; text-align:right; color:var(--muted); font-size:12px }
.work-column[data-status=cancelled] .work-dot { background:var(--neutral-mark) }
.work-column[data-status=cancelled] .work-dot::before { content:"−" }
@container(max-width:680px) {
  .work-board[data-layout=list] .work-card { padding-inline:10px; gap:7px }
  .work-board[data-layout=list] .owner-pill { font-size:0; gap:0 }
  .work-board[data-layout=list] .card-meta { gap:6px }
  .work-board[data-layout=list] .usage-cell { flex-basis:8ch; font-size:11px }
}
.work-board[data-layout=list] .work-card[data-usage]:focus-visible::after { content:attr(data-usage); position:absolute; right:6px; bottom:90%; padding:3px 6px; background:var(--ink); color:var(--surface); border-radius:4px; font-size:11px }
.full-task .work-tools,.full-task #work-columns,.work-split:has(#work-editor:not([hidden])) #work-columns { display:none }
.work-board.full-task { padding:0; background:var(--surface) }
.work-detail { flex:1; min-width:0; min-height:0; overflow:hidden }
.inspect-body { overflow:auto; height:100%; display:grid; grid-template-columns:minmax(0,720px) minmax(145px,220px); justify-content:start; align-content:start; align-items:start; gap:clamp(24px,5vw,90px); padding:var(--content-top) var(--content-gutter) 36px; scrollbar-gutter:stable; overflow-wrap:anywhere }
.issue-content { min-width:0; }
#for-operator[aria-pressed=true],.operator-panel .primary { color:var(--accent-ink);background:var(--accent-soft);border-color:var(--accent) }
.operator-panel { margin:16px 0;padding:14px;border:1px solid var(--line);border-radius:12px;background:var(--surface);overflow-wrap:anywhere }
.issue-content .operator-panel h3 { margin:0 0 6px }
.operator-panel textarea { display:block;width:100%;min-height:68px;resize:vertical;margin:10px 0;padding:9px;border:1px solid var(--control-border);border-radius:8px;background:var(--surface);color:var(--ink);font:inherit }
.operator-actions { display:flex;flex-wrap:wrap;gap:8px;align-items:center }
.operator-panel small { color:var(--muted);display:block;margin-top:8px }
.work-card .operator-label { display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--ink);font-weight:500 }
.work-card .operator-label::before { content:"";width:7px;height:7px;border-radius:50%;background:var(--warning-mark);flex:none }
@container(max-width:680px) {
  .work-board[data-layout=list] .work-card:has(.operator-label) { flex-wrap:wrap }
  .work-board[data-layout=list] .operator-label { order:1;flex-basis:100%;padding-left:19px }
}
@media(max-width:650px){.work-tools:has(#for-operator:not([hidden])) #work-count {display:none}}
.subtasks { margin:20px 0; font-size:var(--section-size); }
.subtasks header { display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:8px }
.issue-content .subtasks header h3 { margin:0 }
.subtasks header > button { margin-left:auto }
.subtask-toggle,.subtask-more { padding:3px 0; border:0; background:transparent; color:inherit }
.subtask-toggle { display:flex; align-items:center; gap:9px }
.subtask-toggle::before { content:""; width:6px; height:6px; margin-inline:1px 2px; border:solid var(--muted); border-width:0 1px 1px 0; transform:rotate(-45deg) }
.subtask-toggle[aria-expanded=true]::before { transform:rotate(45deg) }
.subtask-more { margin:3px 0 8px; color:var(--accent-ink); font-size:var(--metadata-size) }
.subtask-more:hover { text-decoration:underline }
.subtask-toggle:hover { color:var(--accent-ink) }
.subtask-progress { display:inline-flex; align-items:center; gap:6px; color:var(--muted); font-size:12px; font-weight:400; font-variant-numeric:tabular-nums; white-space:nowrap }
.subtask-progress progress { accent-color:var(--accent); width:56px; height:6px }
.subtask-row { display:grid; grid-template-columns:auto minmax(0,1fr) auto; align-items:baseline; gap:10px; border-top:1px solid var(--line); padding:10px 0; color:var(--ink); text-decoration:none; overflow-wrap:anywhere }
.subtask-row:hover { color:var(--accent-ink); background:var(--surface-muted) }
.subtask-row small,.subtasks small { color:var(--muted); font-size:var(--metadata-size) }
.subtasks label { border-top:1px solid var(--line); display:block; padding:12px 0 4px }
.subtasks input,#work-auto-complete { accent-color:var(--accent); vertical-align:middle; margin:0 5px 1px 0 }
.subtasks label + small { display:block; margin-left:22px }
.issue-content h2 { font-size:21px; font-weight:600; line-height:1.28; letter-spacing:-.02em; margin:0 0 22px; }
.issue-content h3,.task-properties h3 { font-size:var(--section-size); line-height:var(--body-line); font-weight:600; margin:22px 0 6px; }
.issue-content p,.issue-content li { font-size:var(--body-size); line-height:1.6; color:var(--text); }
.issue-content p { white-space:pre-wrap; margin:0 0 8px; }
.milestone-options { display:grid; gap:10px; font-size:13px; margin-block:14px }
.milestone-options input { accent-color:var(--accent); margin:0 9px 0 0 }
.milestone-list { list-style:none; padding:0 }
.milestone-list li { padding-block:14px; border-top:1px solid var(--line); overflow-wrap:anywhere }
.milestone-list small { margin-inline-start:12px; color:var(--muted) }
.milestone-list code { display:block; font-size:12px }
.ticket-tabs { margin-top:24px; }
.ticket-tab-list { display:flex; flex-wrap:wrap; gap:4px clamp(10px,3vw,22px); border-bottom:1px solid var(--line); }
.ticket-tab { display:inline-flex; align-items:center; gap:6px; padding:8px 2px 9px; margin-bottom:-1px; border:0; border-bottom:2px solid transparent; border-radius:0; background:transparent; color:var(--muted); font:inherit; cursor:pointer; }
.ticket-tab:hover,.ticket-tab[aria-selected="true"] { color:var(--ink); }
.ticket-tab[aria-selected="true"] { border-bottom-color:var(--accent); font-weight:600; }
.ticket-tab-count { padding:0 5px; border-radius:5px; background:var(--surface-muted); color:var(--muted); font-size:var(--metadata-size); }
.ticket-tab-panel { padding-top:16px; }
.issue-content .ticket-tab-panel > h3:first-child { margin-top:0; }
.issue-content .ticket-empty { color:var(--muted); }
.ticket-handoff { margin:10px 0 0; }
.ticket-handoff > summary,.ticket-usage > summary { cursor:pointer; width:fit-content; }
.ticket-handoff > summary { color:var(--link); font-size:var(--metadata-size); font-weight:600; }
.ticket-handoff[open] > summary,.ticket-usage[open] > summary { margin-bottom:6px; }
.ticket-usage > div { color:var(--muted); }
.ticket-delivery { margin:0; container-type:inline-size; }
.ticket-delivery > div { display:grid; grid-template-columns:152px minmax(0,1fr); align-items:baseline; gap:16px; padding:10px 0; border-bottom:1px solid var(--line); }
.ticket-delivery dt { color:var(--muted); }
.ticket-delivery dd { display:flex; align-items:center; flex-wrap:wrap; gap:6px 10px; margin:0; min-height:24px; overflow-wrap:anywhere; }
.ticket-delivery .ticket-report { flex-basis:100%; min-width:0; margin:6px 0; }
.delivery-ref { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:6px; min-width:0; max-width:100%; }
.issue-content .delivery-ref code { font-size:var(--section-size); user-select:all; padding:0; background:transparent; min-width:0; max-width:100%; }
.delivery-copy,.delivery-toggle { display:inline-flex; align-items:center; justify-content:center; cursor:pointer; border:0; border-radius:5px; height:24px; }
.delivery-copy { width:24px; color:var(--muted); background:transparent; padding:0; }
.delivery-copy:hover,.delivery-toggle { color:var(--accent-ink); background:var(--accent-soft); }
.delivery-toggle { margin-left:auto; padding:0 8px; font-size:var(--metadata-size); font-weight:600; }
.delivery-toggle:hover { background:var(--accent-hover); }
.delivery-copy.copied g,.delivery-copy:not(.copied) svg > path { display:none; }
.delivery-feedback { grid-column:1 / -1; font-size:var(--metadata-size); }
.delivery-copy.copied + .delivery-feedback,.delivery-feedback:empty { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }
@container (max-width:510px) {
  .ticket-delivery > div { grid-template-columns:minmax(0,1fr); gap:4px; }
  .delivery-copy { width:32px; height:32px; }
}
.ticket-timeline { list-style:none; margin:0 0 18px; padding:0; }
.ticket-timeline li { position:relative; margin:0 0 0 5px; padding:4px 0 4px 15px; border-left:1px solid var(--line); }
.ticket-timeline li::before { position:absolute; top:12px; left:-4px; width:7px; height:7px; border-radius:50%; background:var(--accent); content:""; }
.ticket-event-line { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 12px; }
.ticket-event-line > :first-child { flex:1 1 180px; min-width:0; }
.ticket-event-content > code { margin-inline-start:6px }
.ticket-event-line > time { margin-left:auto; }
.ticket-event-line > a { font-size:var(--metadata-size); }
.ticket-activity-thumbnail { display:block; width:fit-content; max-width:100%; margin:5px 0 3px; border-radius:4px; }
.ticket-activity-thumbnail img { display:block; width:80px; max-width:100%; height:48px; object-fit:contain; border-radius:4px; background:var(--surface-muted); }
.ticket-disclosure { display:grid; grid-template-columns:minmax(0,max-content) 14px minmax(0,1fr); align-items:start; column-gap:6px; list-style:none; cursor:pointer; }
.ticket-disclosure::-webkit-details-marker { display:none; }
.ticket-disclosure::after { content:""; grid-area:1 / 2; justify-self:center; width:7px; height:7px; margin-top:calc((1lh - 7px) / 2); border:solid var(--muted); border-width:0 1.5px 1.5px 0; transform:rotate(-45deg); }
.ticket-disclosure:hover::after,.ticket-disclosure:focus-visible::after { border-color:var(--ink); }
details[open] > .ticket-disclosure::after { transform:rotate(45deg); }
.ticket-decision > .ticket-markdown { margin-top:6px; }
.ticket-attempt-summary { grid-column:1 / -1; margin-top:4px; color:var(--muted); font-weight:normal; white-space:pre-line; }
.ticket-report { margin:10px 0 6px 12px; }
.ticket-report strong { white-space:pre-line; }
.ticket-markdown { display:flow-root; line-height:1.6; overflow-wrap:anywhere; }
.issue-content .ticket-markdown :is(p,ul,ol,pre) { margin:0 0 12px; }
.issue-content .ticket-markdown > :last-child { margin-bottom:0; }
.ticket-markdown h4 { margin:16px 0 4px; font-size:var(--body-size); }
.ticket-markdown h4:first-child { margin-top:0; }
.ticket-markdown :is(ul,ol) { padding-inline-start:22px; }
.ticket-markdown pre { padding:10px 12px; border-radius:6px; background:var(--surface-muted); white-space:pre-wrap; }
.ticket-markdown pre code { padding:0; }
.ticket-inline-image { display:block; width:fit-content; max-width:100%; margin:8px 0; color:var(--muted); font-size:var(--metadata-size); }
.ticket-inline-image a { display:block; }
.ticket-inline-image img { display:block; max-width:100%; max-height:220px; border-radius:8px; }
.ticket-missing-artifact { color:var(--muted); }
.ticket-description .description-preview { max-block-size:6lh; overflow:hidden; }
.ticket-description-toggle { margin-top:7px; padding:2px 0; border:0; background:transparent; color:var(--accent-text,var(--accent)); font:inherit; cursor:pointer; }
.ticket-description-toggle:hover { text-decoration:underline; }

.ticket-attempt p,.ticket-attempt a { margin:4px 0 0 12px; }
.ticket-attempt .ticket-markdown a { margin:0; }
.issue-content .ticket-attempt p { color:var(--muted); font-size:var(--metadata-size); }
.ticket-report > .ticket-markdown { margin:5px 0 8px; }
.ticket-timeline time { color:var(--muted); font-size:var(--metadata-size); }
.ticket-resource-gallery { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr)); gap:14px; }
.ticket-resource-gallery .evidence-figure { min-width:0; margin:6px 0 12px; }
.ticket-resource-gallery .evidence-figure img { width:100%; height:auto; max-height:245px; object-fit:contain; background:var(--surface-muted); }
#ticket-gallery { width:min(960px,calc(100vw - 24px)); max-width:none; padding:14px; box-sizing:border-box; border:1px solid var(--line); border-radius:12px; background:var(--surface); color:var(--text); }
#ticket-gallery::backdrop { background:#111016bb; }
.ticket-gallery-toolbar { display:flex; align-items:center; gap:8px; margin-bottom:10px; }
.ticket-gallery-toolbar h2 { flex:1; margin:0; font-size:var(--section-size); }
#ticket-gallery-count,#ticket-gallery-caption { color:var(--muted); font-size:var(--metadata-size); }
.ticket-gallery-toolbar :is(a,button),.ticket-gallery-stage button { display:grid; place-items:center; min-width:34px; height:34px; padding:0 6px; border:0; border-radius:6px; background:var(--surface-muted); color:var(--text); text-decoration:none; font-size:20px; cursor:pointer; }
.ticket-gallery-stage { display:grid; grid-template-columns:auto minmax(0,1fr) auto; gap:6px; align-items:center; }
#ticket-gallery-image { grid-column:2; width:100%; max-height:68vh; object-fit:contain; }
#ticket-gallery-next { grid-column:3; }
.ticket-gallery-stage button:disabled { opacity:.35; cursor:default; }
.ticket-gallery-stage button[hidden] { display:none; }
#ticket-gallery-caption { margin:8px 0 0; text-align:center; overflow-wrap:anywhere; }
.denial-watch {border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin:18px 0;min-width:0}
.denial-heading,.denial-events li {display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}
.issue-content .denial-heading h3 {margin:0}
.denial-watch .denial-meta,.denial-events time {color:var(--muted);font-size:var(--metadata-size)}
.denial-watch p {margin:7px 0 0}
.denial-watch .denial-events {list-style:none;margin:0;padding:0;max-height:20em;overflow:auto}
.denial-events li {padding:10px 0 2px;margin-top:8px;border-top:1px solid var(--line)}
.denial-events code,.denial-events small,.denial-events span {flex-basis:100%;overflow-wrap:anywhere}
.task-properties { min-width:0; }
.task-properties h3 { margin:2px 0 14px; }
.task-properties dl { display:grid; gap:12px; margin:0 0 14px; }
.task-properties dt { color:var(--muted); font-size:var(--metadata-size); }
.task-properties dd { margin:1px 0 0; font-size:var(--section-size); }
.task-properties .page-link { font-size:var(--metadata-size); }
#work-editor { align-self:center; width:min(100%,640px); padding:20px; overflow:auto; background:var(--surface-raised); border:1px solid var(--line); border-radius:8px }
.editor-actions { display:flex; gap:8px }
@media(max-width:860px) {
 .inspect-body { grid-template-columns:minmax(0,1fr) minmax(120px,25%) }
}
@media(max-width:590px) {
 .shell { display:block; padding:0 }
 /* Reserve only the space the mobile navigation actually uses. */
 .shell:has(#agent-view:not([hidden])) { display:flex; flex-direction:column; height:100dvh }
 .shell:has(#agent-view:not([hidden])) .sidebar { flex:none; max-height:32dvh }
 .shell:has(#agent-view:not([hidden])) .workspace { flex:1; min-height:0; height:auto }
 .sidebar { padding:7px 10px }
 .workspace { border-radius:9px 9px 0 0; height:83dvh }
 .inspect-body { grid-template-columns:minmax(0,1fr); gap:20px; }
 .task-properties { border-top:1px solid var(--line); padding-top:12px; }
 .task-properties dl { grid-template-columns:repeat(2,minmax(0,1fr)); }
 .toolbar { padding:7px 12px }.work-tools { gap:7px }

}

.work-board[data-layout=board] .work-column { min-height:100%; background:linear-gradient(var(--surface-muted) 0%,var(--surface-subtle) 65%,var(--surface) 100%) }
.issue-content ul { padding-left:21px; margin:0 0 14px; color:var(--text) }
.issue-content li+li { margin-top:3px }
.issue-content code { font: .86em ui-monospace,monospace; background:var(--surface-muted); border-radius:3px; padding:1px 4px }

.agent-facts>summary { display:none }
@media(max-width:860px) {
 .agent-overview { grid-template-rows:minmax(0,1fr) auto }
 .agent-facts { display:block; border:0; border-top:1px solid var(--line); padding:7px 14px; max-height:28dvh }
 .agent-facts>summary { display:list-item; font-size:12px; color:var(--text); cursor:pointer }
 .agent-facts[open]>summary { margin-bottom:8px }
}
/* Workspace navigation and team inspector */
.sidebar { display:flex; flex-direction:column; max-height:100dvh; padding:12px; overflow:auto }
.sidebar nav { min-height:0; overflow:auto; }
.sidebar .brand,#settings-link { flex:none }
.sidebar .nav-scroll {
 max-height:194px; overflow-y:auto; overflow-x:hidden;
 scrollbar-width:thin; padding:2px;
}
#agent-scroll {max-height:clamp(145px,24vh,260px); scrollbar-gutter:stable; overscroll-behavior:contain}
@media(min-width:591px){#agent-scroll:not(:has(#worker-views > :nth-child(6))) {max-height:none}}
#agent-scroll.long-roster {overflow-y:scroll;scrollbar-color:var(--control-border) var(--surface-subtle)}
#agent-scroll .agent-portrait {width:28px;height:28px;flex:none;border:0;background:transparent}
#agent-scroll .agent-portrait::after {inset:0;border-radius:0}
#agent-scroll .nav-item[hidden],#agent-search[hidden] {display:none}
#agent-search {box-sizing:border-box;width:100%;margin-bottom:5px;border-radius:6px;padding:6px 8px;background:var(--surface-muted);color:var(--ink);border:1px solid var(--line)}
#agent-no-matches {color:var(--muted);padding:8px}
.team-controls-worker {border-top:1px solid var(--line);padding:10px 0;margin-top:10px}
.team-controls-worker button,#worker-model-form button {cursor:pointer;margin:3px 5px 3px 0}
.team-controls-worker p,#worker-model-form p {color:var(--muted);font-size:12px;line-height:1.5}
.team-state[data-state=Draining] {background:var(--warning-mark)}
.team-state[data-state=Paused] {background:transparent;border:1px solid var(--muted)}
#worker-model-dialog {color:var(--ink);background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:18px;width:min(365px,92vw)}
#worker-model-dialog::backdrop {background:#16131d80}
#worker-model-form h2 {font-size:17px;margin:0 0 16px}
#worker-model-form input {display:block;width:100%;margin:6px 0;padding:8px;color:var(--ink);background:var(--surface-muted);border:1px solid var(--line);border-radius:6px}
#room-navigation { margin-top:16px }
#settings-link { margin-top:auto; text-decoration:none }
#settings-page { display:grid; grid-template-columns:174px minmax(0,800px); align-items:start; gap:clamp(16px,3vw,44px); overflow:auto; padding:var(--content-top) var(--content-gutter); background:var(--surface) }
.settings-nav { position:sticky; top:0; display:grid; gap:4px; padding-block:2px 8px }
.settings-nav a { padding:8px 10px; border-radius:7px; color:var(--muted); font-size:13px; text-decoration:none; white-space:nowrap }
.settings-nav a:hover { background:var(--surface-muted); color:var(--ink) }
.settings-nav a[aria-current=page] { background:var(--accent-soft); color:var(--accent-ink); font-weight:650 }
.settings-panel { min-width:0; padding-bottom:24px }
.settings-panel>section>h2,#procedure-question h2 { font-size:22px; letter-spacing:-.025em; margin:0 0 12px }
.procedure-intro,.procedure-actions p,.procedure-note small { color:var(--muted); font-size:13px; line-height:1.45 }
.procedure-intro { margin:0 0 16px }
.procedure-current { display:flex; align-items:baseline; flex-wrap:wrap; gap:4px 12px; border:1px solid var(--line); background:var(--surface-subtle); border-radius:8px; padding:11px 13px; margin-bottom:16px }
.procedure-current>small { color:var(--muted) }
.procedure-current details { flex-basis:100%; font-size:13px; margin-top:2px }
.procedure-current summary { width:fit-content; cursor:pointer; color:var(--accent-ink) }
.procedure-current p { margin:8px 0; white-space:pre-wrap; overflow-wrap:anywhere }
.procedure-templates-title { margin:0 0 8px; font-size:13px }
.procedure-modes { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; margin:0 0 18px }
.procedure-modes button { display:flex; flex-direction:column; align-items:flex-start; gap:4px; text-align:left; min-width:0; padding:10px; color:var(--ink); background:var(--surface); border:1px solid var(--control-border); border-radius:8px; font:inherit; cursor:pointer }
.procedure-modes button[aria-pressed=true] { border-color:var(--accent-edge); background:var(--accent-soft) }
.procedure-modes strong,.procedure-step strong { font-size:13px }
.procedure-modes small,.procedure-step small { color:var(--muted); font-size:12px; line-height:1.4 }
.procedure-modes .procedure-default { margin-top:auto; color:var(--accent-ink); font-weight:620 }
.procedure-form fieldset { margin:0; padding:0; border:0; min-inline-size:0 }
.procedure-steps { list-style:none; padding:0; margin:0 0 14px; border:1px solid var(--line); border-radius:9px; overflow:hidden }
.procedure-step { display:grid; grid-template-columns:auto minmax(0,1fr) minmax(118px,205px); align-items:center; gap:9px; padding:10px; background:var(--surface-subtle) }
.procedure-step+.procedure-step { border-top:1px solid var(--line) }
.procedure-step .step-label { display:grid; gap:2px }
.procedure-step .step-number { display:grid; place-items:center; min-width:21px; min-height:21px; border-radius:50%; color:var(--muted); background:var(--surface-muted); font-size:11px; font-weight:600 }
.procedure-step .step-owner { font-size:12px; font-weight:600; color:var(--text); padding-left:8px }
#output-limits { margin-top:24px; border-top:1px solid var(--control-border); }
#output-limits p { color:var(--muted); font-size:14px; }
#output-limits .provider-toolbar { flex-wrap:wrap; align-items:end; }
#output-limits label { display:grid; gap:6px; min-width:0; }
#output-limits label:first-child { flex:1 1 240px; }
#output-tokens { width:115px; }
.procedure-form :is(select,textarea),.settings-panel .provider-toolbar :is(input,select) { min-width:0; max-width:100%; color:var(--ink); background:var(--surface); border:1px solid var(--control-border); border-radius:6px; font:inherit; font-size:13px; padding:6px 8px }
.procedure-form select,.procedure-form textarea { width:100%; box-sizing:border-box }
.procedure-form textarea { min-height:66px; resize:vertical }
.procedure-field { display:grid; align-items:center; grid-template-columns:minmax(0,1fr) minmax(118px,205px); gap:8px; margin:10px 0; font-size:13px; font-weight:550 }
.procedure-note { display:grid; gap:5px; margin:10px 0; font-size:13px; font-weight:550 }
.procedure-actions { display:flex; align-items:center; flex-wrap:wrap; gap:8px; padding-top:12px; margin-top:16px; border-top:1px solid var(--line) }
.procedure-actions p { flex-basis:100%; margin:2px 0 0 }
.procedure-feedback { min-height:20px; margin:5px 0 0; color:var(--muted); font-size:12px }
#settings-page .settings-button,#settings-page .provider-toolbar button,#procedure-question .settings-button { border:1px solid var(--control-border); border-radius:7px; background:var(--surface-subtle); color:var(--ink); padding:6px 10px; font:inherit; font-size:12px; font-weight:550; cursor:pointer }
#settings-page .settings-button:hover,#settings-page .provider-toolbar button:hover,#procedure-question .settings-button:hover { background:var(--surface-hover) }
#settings-page .settings-button.primary,#procedure-question .settings-button.primary { border-color:var(--accent-edge); background:var(--accent-soft); color:var(--accent-ink) }
#settings-page button:disabled,#procedure-question button:disabled { opacity:.55; cursor:default }
.lead-preferences-intro,#lead-preferences-status { color:var(--muted); font-size:13px; margin:0 0 12px }
#lead-memory { font-size:13px }
#lead-memory header,#memory-form footer { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap }
#lead-memory h2 { font-size:22px; margin:0; letter-spacing:-.025em }
#lead-memory p { margin:8px 0; color:var(--muted); line-height:1.55; overflow-wrap:anywhere }
.role-skill-option {display:grid;grid-template-columns:auto 1fr;align-items:center;gap:4px 10px;padding:10px 0;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
.role-skill-option small {grid-column:2;color:var(--muted)}
.agent-configuration {display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:10px 0}
#memory-list section { margin-top:25px }
#memory-list h3 { margin:0; font-size:15px }
#memory-list header { padding-bottom:9px; border-bottom:1px solid var(--line) }
#memory-list header span { color:var(--muted); font-size:12px; margin-right:45px }
.memory-row { display:grid; grid-template-columns:minmax(0,1fr) 88px 45px; align-items:center; padding:13px 0; gap:6px; border-bottom:1px solid var(--line) }
.memory-row strong { display:block; overflow-wrap:anywhere; font-weight:600 }
#memory-list .memory-row p { margin:3px 0 0; white-space:pre-wrap }
.memory-row button { justify-self:end; border:0; padding:5px; border-radius:5px; background:transparent; color:var(--accent-ink); cursor:pointer; font:inherit; font-weight:550 }
.memory-row button:hover { background:var(--accent-soft) }
.memory-row input { appearance:none; margin:0; justify-self:center; width:32px; height:18px; border-radius:12px; background:var(--control-border); cursor:pointer; padding:3px }
.memory-row input::before { content:""; display:block; width:12px; height:12px; border-radius:50%; background:white }
.memory-row input:checked { background:var(--accent) }
.memory-row input:checked::before { transform:translateX(14px) }
.memory-row input:disabled { opacity:.45; cursor:default }
#plan-dialog {width:min(600px,92vw); background:var(--surface); color:var(--ink); border:1px solid var(--line); border-radius:14px; padding:22px}
#plan-dialog::backdrop {background:#15151555}
#plan-dialog select {width:100%;padding:8px;font:inherit}
#plan-preview {margin:16px 0;max-height:42vh;overflow:auto}
#plan-dialog footer {display:flex;justify-content:flex-end;gap:10px}
.chat-plan {background:transparent; color:var(--muted); font:inherit;font-size:12px;padding:4px 0; border:0;cursor:pointer}
@media (hover:hover) { .chat-body:not(:hover):not(:focus-within) button.chat-plan { opacity:0 } }
.chat-plan:hover {color:var(--ink);text-decoration:underline}
#memory-dialog { box-sizing:border-box; width:min(490px,94vw); padding:22px; border:1px solid var(--line); border-radius:14px; background:var(--surface); color:var(--ink) }
#memory-dialog::backdrop { background:#17132066 }
#memory-dialog h2 { font-size:19px; margin-bottom:18px }
#memory-form label { display:grid; gap:6px; margin-bottom:15px; font-weight:550 }
#memory-form .memory-include { display:flex; align-items:center; accent-color:var(--accent); font-weight:450 }
#memory-form :is(input:not([type=checkbox]),textarea,select) { box-sizing:border-box; width:100%; min-width:0; font:inherit; font-weight:400; line-height:1.5; border:1px solid var(--control-border); border-radius:7px; color:var(--ink); background:var(--surface-subtle); padding:8px 10px }
#memory-form textarea { resize:vertical }
#memory-form footer { margin-top:18px; justify-content:flex-end }
#settings-page #memory-remove { margin-right:auto; color:var(--danger,light-dark(#a23232,#ff9999)) }
@media(max-width:600px) {
  #memory-list header span { margin:0 }
  .memory-row { grid-template-columns:minmax(0,1fr) 40px 40px }
  #memory-list header { gap:4px }
}
#lead-preferences-status { margin:8px 0 }
#lead-preferences-status:empty { display:none }
#lead-preferences-fields,.lead-preference-row fieldset { border:0; padding:0; margin:0; min-inline-size:0 }
.lead-preference-legend { position:absolute; width:1px; height:1px; padding:0; overflow:hidden; clip-path:inset(50%); white-space:nowrap }
#lead-preference-options { border-top:1px solid var(--line) }
.lead-preference-row { display:grid; grid-template-columns:minmax(130px,1fr) minmax(0,3fr); gap:6px 14px; padding:10px 0; border-bottom:1px solid var(--line) }
.lead-preference-row fieldset { display:grid; gap:3px }
.lead-preference-row fieldset:disabled { color:var(--muted) }
.lead-preference-choice,.lead-preference-include { display:grid; grid-template-columns:auto minmax(0,1fr); align-items:start; gap:7px; padding:3px 5px; border-radius:5px; font-size:13px }
.lead-preference-include { align-self:start; font-weight:650; padding-inline:0 }
.lead-preference-choice:has(input:checked:enabled) { background:var(--accent-soft) }
.lead-preference-row input { margin:3px 0 0; accent-color:var(--accent) }
.lead-preference-custom { margin:4px 0 0 24px }
.lead-preference-custom textarea { width:100%; min-height:64px; padding:7px 9px; resize:vertical; border:1px solid var(--control-border); border-radius:6px; background:var(--surface); color:var(--ink); font:inherit; font-size:13px }
.lead-preferences-preview { margin:16px 0 12px; padding:12px 14px; border:1px solid var(--line); border-left:3px solid var(--accent-edge); border-radius:8px; background:var(--surface-subtle) }
.lead-preferences-preview h3 { margin:0 0 8px; font-size:14px }
#lead-preferences-preview { display:grid; gap:9px; font-size:13px; overflow-wrap:anywhere }
#lead-preferences-preview h4 { margin:0 0 2px; font-size:12px }
#lead-preferences-preview p { margin:0; white-space:pre-wrap }
#lead-preferences-preview > p { color:var(--muted) }
#procedure-question:not([hidden]) {margin:10px 20px;padding:12px;border:1px solid var(--line);overflow:auto;max-height:40vh}
@media(max-width:950px) {
 #settings-page { grid-template-columns:minmax(0,1fr); gap:14px }
 .settings-nav { position:static; display:flex; flex-wrap:wrap; border-bottom:1px solid var(--line) }
}
@media(max-width:490px) {
 .procedure-modes { grid-template-columns:minmax(0,1fr) }
 .procedure-step { grid-template-columns:auto minmax(0,1fr) }
 .procedure-step :is(select,.step-owner) { grid-column:2 }
 .lead-preference-row { grid-template-columns:minmax(0,1fr) }
 .lead-preference-row fieldset { margin-left:16px }
}
.setting-row { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; padding:14px 0; border-block-end:1px solid var(--line) }
.setting-row label { font-size:13px; font-weight:550 }
.setting-row small { display:block; color:var(--muted); font-size:12px; margin-top:3px }
.setting-row select { min-width:108px; font:inherit; font-size:12px; color:var(--ink); background:var(--surface-subtle); border:1px solid var(--control-border); border-radius:6px; padding:5px 7px }
.setting-control { display:flex; align-items:center; gap:8px }
#lead-approval-settings>div:first-child,#worker-default-form>div:first-child {flex:1 1 235px}
[data-settings-pane="approvals"] .setting-row select {min-width:145px;max-width:100%}
.worker-approval-heading,#confirm-worker-default:not([hidden]) {display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:24px}
.worker-approval-heading h3 {margin:0 auto 0 0;font-size:15px}
.worker-approval-note {margin:6px 0 8px;font-size:12px;color:var(--muted);line-height:1.5}
#confirm-worker-default:not([hidden]) {margin:10px 0;padding:10px;border-radius:8px;background:var(--surface-subtle);font-size:13px}
#confirm-worker-default span {margin-right:auto}
#worker-approval-list .setting-row {padding:10px 0}
#worker-approval-list label {display:flex;align-items:center;gap:10px;overflow-wrap:anywhere}
#worker-approval-list .avatar {flex:none;width:28px;height:28px;border-radius:50%}
#worker-approval-status:not(:empty) {margin:10px 0;color:var(--accent-ink)}
#worker-approval-settings {margin-bottom:16px}
#lead-approval-settings .setting-control button {border:1px solid var(--control-border);background:var(--surface-subtle);color:var(--ink);border-radius:7px;padding:5px 12px;font:inherit;font-size:12px;cursor:pointer}
#lead-approval-settings .setting-control button:enabled {background:var(--accent);color:var(--surface)}
#lead-approval-settings .setting-control button:disabled {opacity:.6;cursor:default}
#lead-approval-status:empty {display:none}
.setting-control input { width:66px; font:inherit; color:var(--ink); background:var(--surface-subtle); border:1px solid var(--control-border); border-radius:6px; padding:5px 7px }
.setting-status { flex-basis:100%; color:var(--muted); margin:0; font-size:12px }
#avatar-collections { border:0; padding:0; margin:20px 0 6px; min-width:0 }
#avatar-collections legend { font-weight:600; padding:0 0 10px }
#avatar-options { display:grid; gap:7px; max-height:340px; overflow:auto; padding:2px }
#avatar-options label { display:flex; align-items:center; gap:12px; border:1px solid var(--line); border-radius:10px; padding:9px 14px; cursor:pointer }
#avatar-options label:hover { background:var(--surface-muted) }
#avatar-options label:has(:checked) { background:var(--accent-soft); border-color:var(--accent-edge) }
#avatar-options input { appearance:none; display:grid; place-items:center; margin:0; width:17px; height:17px; border-radius:50%; border:1px solid var(--control-border); cursor:pointer }
#avatar-options input:checked { background:var(--link); border-color:var(--link) }
#avatar-options input:checked::before { content:""; width:7px; height:4px; border:solid var(--surface); border-width:0 0 2px 2px; transform:translateY(-1px) rotate(-45deg) }
#avatar-options input:focus-visible { outline:2px solid var(--accent); outline-offset:2px }
.avatar-samples { display:flex; align-items:center; gap:8px; margin-left:auto }
.avatar-samples .agent-portrait { width:34px; height:34px; border-radius:50%; display:inline-flex }
.avatar-samples .agent-portrait:first-child { width:44px; height:44px; margin-right:5px }
@media(max-width:720px) {
  #avatar-options label { flex-wrap:wrap; gap:6px 10px }
  .avatar-samples { width:100%; justify-content:center; gap:5px }
  .avatar-samples .agent-portrait { width:27px; height:27px }
}
@media(max-width:590px) {
 .sidebar { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; }
 .sidebar nav { grid-column:1 / -1; max-height:32dvh; }
 .sidebar .nav-scroll { max-height:100px; }
 #room-navigation { margin-top:0; }
 #room-navigation .nav-group:has(.room-nav-empty) { display:none }
 #settings-link { grid-area:1 / 2; margin:0; }
}
.shell.sidebar-hidden {grid-template-columns:minmax(0,1fr);padding-left:8px}
.sidebar-heading {display:flex;justify-content:space-between;align-items:flex-start;gap:4px;margin-bottom:12px}
.sidebar-toggle {display:grid;place-items:center;background:none;border:0;border-radius:6px;color:var(--muted);width:28px;height:28px;flex:none}
.sidebar-toggle:hover {background:var(--accent-soft);color:var(--ink)}
#reference-preview {position:fixed;z-index:50;max-width:min(320px,90vw);padding:12px 15px;background:var(--surface);color:var(--ink);border:1px solid var(--line);box-shadow:0 5px 20px var(--shadow);border-radius:12px;pointer-events:none;font-size:13px;overflow-wrap:anywhere;line-height:1.5}
#reference-preview small {display:block;font-size:12px;color:var(--muted);margin-top:3px}
#agent-feed .local-ref {color:var(--link);text-decoration:underline;text-decoration-color:var(--control-border);text-underline-offset:3px}
.brand {
  display:flex; flex-direction:column; align-items:flex-start; gap:3px;
  padding:2px 0 0 8px; margin:0; color:var(--ink);
  font-size:18px; font-weight:700; letter-spacing:-.052em; white-space:nowrap;
}
.brand-product { display:flex; align-items:center; gap:5px; color:var(--muted); font-size:13px; font-weight:600; letter-spacing:-.018em }
.brand-product .brand-icon { width:14px; height:14px }
.nav-group { margin-top:21px }.nav-group:first-child { margin-top:0 }
.nav-group h2 { font-size:.9em; font-weight:450; color:var(--muted); margin:0 9px 7px }
.nav-item { min-height:36px; margin:1px 0; padding:8px 10px; gap:10px; color:inherit; font:inherit; letter-spacing:inherit }
.nav-item:hover { background:var(--surface-muted) }.nav-item[aria-pressed=true],.nav-item[aria-current=page] { background:var(--accent-soft); color:var(--accent-ink) }
.rail-icon { flex:none; width:17px; height:17px; fill:none; stroke:currentColor; stroke-width:1.4; stroke-linecap:round; stroke-linejoin:round }
.nav-item .hash { width:17px }
#approval-count { margin-left:auto; background:var(--surface-muted); color:var(--muted); padding:0 6px; font-size:11px; border-radius:5px }
#team-page { display:flex; flex-direction:column; min-height:0; min-width:0; flex:1 }
.team-controls { display:flex; align-items:center; justify-content:space-between; gap:15px; flex:none; padding:12px 24px; border-bottom:1px solid var(--line); background:var(--surface) }
.team-modes,.inspector-tabs { display:flex; align-items:center; gap:3px }
.team-modes { background:var(--surface-muted); border-radius:7px; padding:3px }
.team-modes button,.inspector-tabs button { font:inherit; font-size:12px; color:var(--muted); background:none; border:none; padding:5px 10px; border-radius:5px }
.team-modes [aria-pressed=true] { background:var(--surface-hover); color:var(--ink); box-shadow:0 1px 3px var(--shadow) }
#team-count,.team-empty { color:var(--muted); font-size:13px }
@media(max-width:650px){.team-controls {flex-wrap:wrap}}
.team-split { display:flex; min-height:0; flex:1; position:relative; overflow:hidden }
.team-canvas { min-width:0; overflow:auto; flex:1; background-color:var(--surface-subtle); background-image:radial-gradient(var(--canvas-dot) 1px,transparent 1px); background-size:17px 17px }
#team-roster { display:flex; align-items:center; flex-direction:column; width:max-content; min-width:100%; padding:clamp(44px,9vh,85px) 22px }
.team-card { display:block; color:var(--ink); width:174px; min-width:0; background:var(--surface-raised); border:1px solid var(--control-border); border-radius:10px; box-shadow:0 1px 2px var(--shadow); padding:13px; text-decoration:none }
#team-roster>.team-card { width:194px }
.team-card:hover { border-color:var(--accent-edge) }.team-card[aria-current=true] { border-color:var(--accent-edge); background:var(--accent-hover); box-shadow:0 0 0 1px var(--selection-ring) }
.team-identity { display:flex; align-items:center; gap:9px; min-width:0 }
.team-identity strong,.team-identity small { display:block; overflow-wrap:anywhere }
.team-identity strong { font-size:15px; letter-spacing:-.035em }.team-identity small { font-size:11px; color:var(--muted) }
.team-presence,.team-card-foot { display:flex; align-items:center; gap:6px; color:var(--muted); font-size:11px }
.team-presence { margin:13px 0 }.team-presence small { margin-left:auto }
.team-card-foot { justify-content:space-between; border-top:1px solid var(--line); padding-top:9px }
.avatar.agent-portrait { position:relative; background:light-dark(#fff,#ededed) }
.team-identity .agent-portrait { width:52px; height:52px; border:0; border-radius:50%; box-shadow:none; }
.team-identity .agent-portrait[data-portrait] { background:transparent; }
.team-identity .agent-portrait[data-portrait]::after { inset:0; }
.agent-portrait[data-portrait]::after {
  content:""; position:absolute; inset:9%; border-radius:inherit;
  background-image:url("agent-portraits.webp"); background-size:500% 200%;
  background-position:var(--portrait-x,0%) 0;
}
:is(html[data-avatars=animals] .agent-portrait:not(.avatar-samples *),.avatar-samples[data-avatars=animals] .agent-portrait)[data-portrait]::after { background-position-y:100% }
#avatar-roster {padding:14px 0 20px;border-block-end:1px solid var(--line)}
#avatar-roster h3 {font-size:15px;margin:0}#avatar-roster-note {color:var(--muted);font-size:13px;margin:4px 0 12px}
#avatar-roster-grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(94px,100%),1fr));gap:12px 6px}
#avatar-roster-grid figure {margin:0;text-align:center}#avatar-roster-grid figcaption {margin-top:6px;font-size:12px;color:var(--ink)}
#avatar-roster-grid .agent-portrait {width:62px;height:62px;display:inline-flex;border-radius:50%}
#avatar-variants {display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:14px;color:var(--muted);font-size:12px}
#avatar-variants:empty {display:none}#avatar-variants .agent-portrait {width:28px;height:28px;border-radius:50%}
${avatarShades.map((shade,i)=>`[data-shade="${i}"]{--agent-shade:${shade}}`).join("\n")}
${Object.entries(avatarThemes).flatMap(([theme,roles])=>roles.map(([role])=>`
:is(html[data-avatars="${theme}"] .agent-portrait:not(.avatar-samples *),.avatar-samples[data-avatars="${theme}"] .agent-portrait)[data-avatar-role="${role}"][data-portrait] {background-color:var(--agent-shade,#405469);color:transparent}
:is(html[data-avatars="${theme}"] .agent-portrait:not(.avatar-samples *),.avatar-samples[data-avatars="${theme}"] .agent-portrait)[data-avatar-role="${role}"][data-portrait]::after {background-image:url("avatars/${theme}/${role}.webp");background-size:contain;background-repeat:no-repeat;background-position:center;inset:7%;border-radius:0}
`)).join("\n")}
.agent-portrait[data-portrait="1"] { --portrait-x:25% }
.agent-portrait[data-portrait="2"] { --portrait-x:50% }
.agent-portrait[data-portrait="3"] { --portrait-x:75% }
.agent-portrait[data-portrait="4"] { --portrait-x:100% }
#team-roster:not(.directory) .team-card { position:relative; padding-top:44px; text-align:center }
#team-roster:not(.directory) .team-identity,
#team-roster:not(.directory) .team-presence { justify-content:center }
#team-roster:not(.directory) .team-identity .agent-portrait {
  position:absolute; inset-block-start:-32px; inset-inline-start:50%; transform:translateX(-50%);
  width:68px; height:68px;
}
.team-state { display:inline-block; box-sizing:border-box; flex:none; width:9px; height:9px; border-radius:100%; background:var(--neutral-mark) }
.team-state[data-state=Working] { width:13px; height:13px; background:none; border:2px solid var(--accent-line); border-top-color:var(--accent); animation:team-spin .9s linear infinite }
.team-state[data-state="Awaiting approval"] { background:var(--warning-mark) }
.team-state[data-state=Offline] { background:transparent; border:1px solid var(--neutral-mark) }
@keyframes team-spin { to { transform:rotate(360deg) } }
@media(prefers-reduced-motion:reduce) { .team-state[data-state=Working] { animation:none } }
.team-reports { display:flex; position:relative; padding-top:27px }
.team-reports::before,.team-branch::before { content:""; position:absolute; top:0; left:50%; height:27px; border-left:1px solid var(--rail-line) }
.team-branch { position:relative; padding:27px 6px 0 }
.team-branch::after { content:""; position:absolute; inset:0 0 auto; border-top:1px solid var(--rail-line) }
.team-branch:first-child::after { left:50% }.team-branch:last-child::after { right:50% }
#team-roster.directory { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(180px,100%),1fr)); width:100%; gap:12px; align-items:start; padding:22px }
.directory .team-reports,.directory .team-branch { display:contents }
.directory .team-reports::before,.directory .team-branch::before,.directory .team-branch::after { display:none }
#team-roster.directory .team-card { width:100% }

.team-controls { flex-wrap:wrap; justify-content:flex-start; gap:8px }
#team-count { margin-right:auto }
.team-controls button,.team-lane-toggle { cursor:pointer }
#team-roster[data-mode=canvas]>.team-card { box-shadow:0 0 0 5px var(--accent-soft),0 4px 20px var(--shadow) }
.team-queue { font-variant-numeric:tabular-nums;color:var(--accent-ink) }
#team-roster .team-list-current { display:none }
#team-roster[data-mode=list] { display:flex; align-items:stretch; gap:0; padding:12px; }
#team-roster[data-mode=list] .team-card,.team-list-head { display:grid; grid-template-columns:minmax(120px,1.2fr) minmax(95px,1fr) minmax(76px,.7fr) minmax(90px,1fr) minmax(61px,.45fr); align-items:center; gap:12px; }
#team-roster[data-mode=list] .team-card { border-radius:0; border-width:0 0 1px; box-shadow:none; padding:8px 12px }
.team-list-head { padding:8px 12px; font-size:12px; color:var(--muted) }
#team-roster[data-mode=list] .team-identity .agent-portrait { width:36px; height:36px }
#team-roster[data-mode=list] .team-card-foot { border:0; padding:0 }
#team-roster[data-mode=list] .team-card-foot>span:first-child { display:none }
#team-roster[data-mode=list] .team-list-current { display:block; font-size:12px; overflow-wrap:anywhere }
#team-roster .team-config { display:none; font-size:12px; min-width:0; overflow-wrap:anywhere }
#team-roster[data-mode=list] .team-config,#team-roster[data-mode=tiles] .team-config { display:grid; gap:3px }
#team-roster[data-mode=tiles] .team-config { margin:9px 0 5px }
#team-roster[data-mode=tiles] .team-card-foot>span:first-child { display:none }
.team-config small { color:var(--muted); font-size:12px }
.team-presence .team-warning { color:light-dark(#925213,#fac384) }
.team-presence { flex-wrap:wrap }
#team-roster[data-mode=list] {container-type:inline-size}
@container(max-width:600px){
  #team-roster[data-mode=list] .team-list-head { display:none }
  #team-roster[data-mode=list] .team-card { grid-template-columns:minmax(0,1fr) auto; gap:7px 10px; }
  #team-roster[data-mode=list] .team-config { grid-area:2/1; }
  #team-roster[data-mode=list] .team-list-current { grid-area:3/1/4/3; }
  #team-roster[data-mode=list] .team-presence { max-width:98px; }
}
.team-lane { width:clamp(176px,17vw,230px) }
.team-lane-toggle { border:0; background:var(--accent-soft); color:var(--ink); padding:8px 12px; border-radius:8px; width:100%; text-align:left }
#team-roster .team-lane .team-card { width:100%; margin-top:8px; padding:10px; text-align:left }
#team-roster .team-lane .team-identity,#team-roster .team-lane .team-presence { justify-content:flex-start }
#team-roster .team-lane .team-identity .agent-portrait { position:relative; inset:auto; transform:none; width:40px; height:40px }
#team-roster .team-lane .team-presence { margin:6px 0 }
.team-lane { width:clamp(195px,18vw,270px) }
.lane-members { --lane-tone:var(--accent-ink); background:var(--surface-raised); padding:9px; border-radius:12px; border:1px solid color-mix(in srgb,var(--lane-tone) 35%,var(--line)); }
.lane-members[data-lane=Reviewers] { --lane-tone:light-dark(#99472e,#e9ad91) }
.lane-members[data-lane=Specialists] { --lane-tone:light-dark(#286d67,#92cfc1) }
.team-lane-toggle { background:transparent; border-bottom:1px solid var(--line); border-radius:0; padding:5px 3px 10px; font-weight:650 }
.team-lane-toggle::before { content:""; display:inline-block; width:7px; height:7px; margin-right:7px; border-radius:50%; background:var(--lane-tone) }
#team-roster .team-lane .team-card { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; padding:6px 2px; border:0; border-radius:6px; box-shadow:none; background:transparent; margin-top:2px }
#team-roster .team-lane .team-card:hover,#team-roster .team-lane .team-card:focus-visible,#team-roster .team-lane .team-card[aria-current=true] { background:var(--surface-hover) }
.team-lane .team-identity {gap:5px}
#team-roster .team-lane .team-identity .agent-portrait {flex:none;width:32px;height:32px}
.team-lane .team-identity strong {font-size:13px}
#team-roster .team-lane .team-presence,.team-lane .team-card-foot>span:first-child {display:none}
.team-lane .team-card-foot {border:0;padding:0;font-size:10px}
.team-lane .team-queue {color:var(--lane-tone)}
.team-lane-more { display:block; margin:6px auto 0; background:none; border:0; color:var(--lane-tone); font:inherit; font-size:12px; cursor:pointer }
.team-branch:has(.team-card:hover)::after,.team-branch:has(.team-card:hover)::before,.team-branch:focus-within::before,.team-branch:focus-within::after { border-color:var(--accent-edge) }
#team-peek { position:fixed; z-index:20; pointer-events:none; width:min(260px,90vw); background:var(--surface-raised); border:1px solid var(--accent-edge); padding:12px 14px; border-radius:10px; box-shadow:0 8px 24px var(--shadow); font-size:12px; overflow-wrap:anywhere }
#team-peek strong,#team-peek span { display:block }
#team-peek span { margin-top:4px; color:var(--muted) }
#add-agent-dialog { width:min(420px,94vw); max-height:88vh; overflow:auto; padding:22px; background:var(--surface); color:var(--ink); border:1px solid var(--control-border); border-radius:12px }
#add-agent-dialog::backdrop { background:#16131d80 }
#add-agent-dialog {width:min(630px,94vw)}
#local-runtime-picker > legend { padding:0 }
#add-agent-form #local-runtime-picker { min-width:0; margin:10px 0; padding:0; border:0 }
#local-runtime-picker > p { margin:2px 0 8px; color:var(--muted); font-size:12px }
#local-runtime-choices { display:grid; gap:5px }
#local-runtime-choices .runtime-choice { display:flex; align-items:center; flex-wrap:wrap; gap:5px 10px; padding:5px 10px; border:1px solid var(--control-border); border-radius:7px; min-height:39px }
#local-runtime-choices .runtime-choice:has(input:checked) { background:var(--accent-soft); border-color:var(--accent-ink) }
#local-runtime-choices .runtime-choice label { flex:1; display:flex; align-items:center; gap:8px; padding:0; margin:0; min-width:max-content }
#local-runtime-choices .runtime-choice input { width:auto; margin:0; accent-color:var(--accent-ink) }
#local-runtime-choices .runtime-status { color:var(--muted); font-size:12px }
#local-runtime-choices a { color:var(--accent-ink); font-size:12px }
#role-categories {display:flex;flex-wrap:wrap;gap:5px;margin:10px 0}
#role-categories button,#back-to-roles,#customize-role {background:transparent;color:var(--muted);border:1px solid var(--line);border-radius:7px;padding:5px 9px;cursor:pointer}
#role-categories button[aria-pressed=true] {color:var(--accent-ink);background:var(--accent-soft)}
#role-results {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(210px,100%),1fr));gap:8px;max-height:47vh;overflow:auto;padding:3px}
#role-results button {display:grid;text-align:left;gap:5px;padding:12px;align-content:start;background:var(--surface-muted);border:1px solid var(--line);border-radius:8px;color:var(--ink);cursor:pointer}
#role-results small,#selected-role-purpose {color:var(--muted);line-height:1.4}
#role-results button:hover,#role-results button:focus-visible {border-color:var(--accent-edge);background:var(--accent-soft)}
#add-agent-form #role-skill-options label {display:flex;align-items:center;gap:8px;margin:5px 0;padding:4px 2px}
#role-skill-options small {margin-left:auto;color:var(--muted)}
#add-agent-form #role-skill-options input[type=checkbox] {width:auto;margin:0}
#agent-configure h3 {margin:12px 0 3px}
#selected-role-purpose {margin:4px 0 12px}
#add-agent-form label { display:grid; gap:5px; margin:12px 0; font-size:13px; }
#add-agent-form input,#add-agent-form select,#add-agent-form textarea { width:100%; font:inherit; padding:8px; border-radius:6px; border:1px solid var(--control-border); color:var(--ink);background:var(--surface-muted);box-sizing:border-box }
#add-agent-form fieldset { border:1px solid var(--line); border-radius:8px }
.connector-tools details { margin:8px 0; padding:8px 10px; border:1px solid var(--line); border-radius:7px }
.connector-tools summary { cursor:pointer; font-weight:550; overflow-wrap:anywhere }
.connector-tools small { color:var(--muted); overflow-wrap:anywhere }
.connector-tools details label,#add-agent-form .connector-tools details label { display:grid; grid-template-columns:auto minmax(0,1fr); align-items:start; gap:3px 8px; margin:9px 0; font-size:13px; overflow-wrap:anywhere }
.connector-tools details label small { grid-column:2 }
.connector-tools input[type=checkbox],#add-agent-form .connector-tools input[type=checkbox] { width:auto; margin:2px 0 0 }
.connector-setup { margin:10px 0 }
.connector-setup label { display:grid; gap:5px; margin:8px 0 }
.connector-setup button + button { margin-left:8px }
.connector-setup a { color:var(--accent-ink) }
.connector-address { overflow-wrap:anywhere }
#agent-computer-use label { display:flex; align-items:center; gap:8px; margin:0 }
#agent-computer-use input { width:auto; margin:0 }
#agent-computer-use small { display:block; margin-top:4px; color:var(--muted) }
#role-tags { display:flex; flex-wrap:wrap; gap:8px }
#role-tags label { display:flex; align-items:center; margin:0 }
#role-tags input { width:auto }
#add-agent-close { border:0; color:var(--muted); background:transparent; font-size:20px; padding:2px 6px; cursor:pointer }
#add-agent-form footer { position:sticky; bottom:-22px; padding:10px 0; background:var(--surface); border-top:1px solid var(--line); display:flex; align-items:center; justify-content:space-between; gap:10px; margin-top:16px }
#add-agent-error { color:var(--ink) }
@media(max-width:760px){
 .team-controls { padding:8px }
 #team-roster[data-mode=list] .team-card,.team-list-head {grid-template-columns:minmax(98px,1fr) minmax(58px,.6fr) minmax(54px,.5fr); gap:6px }
 #team-roster[data-mode=list] .team-list-current,.team-list-head span:nth-child(3) { display:none }
 #team-roster[data-mode=list] .team-identity .agent-portrait { width:24px; height:24px }
}
#team-inspector { flex:0 0 clamp(288px,27vw,355px); padding:20px; overflow:auto; border-left:1px solid var(--line); background:var(--surface) }
.inspector-title,.profile-actions { display:flex; align-items:center; justify-content:space-between; gap:10px }
.inspector-title { margin-bottom:18px }.inspector-title h2,.approvals-inner h2 { font-size:17px; letter-spacing:-.04em; margin:0 }
.profile-actions { margin-left:auto }
.team-icon-button { display:inline-grid; place-items:center; flex:none; width:29px; height:29px; color:var(--text); font-size:18px; text-decoration:none; border-radius:6px }
.team-icon-button:hover { background:var(--surface-muted) }
.team-facts { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:7px 15px; margin:18px 0; font-size:12px }
.team-facts dt { color:var(--muted) }.team-facts dd { margin:0 }
.inspector-tabs { border-bottom:1px solid var(--line); gap:10px }
.inspector-tabs button { padding:7px 1px; border-radius:0; margin-bottom:-1px; border-bottom:2px solid transparent }
.inspector-tabs [aria-selected=true] { border-color:var(--accent); color:var(--accent-ink); font-weight:600 }
.inspector-panel { padding:14px 0 }
.inspector-panel>small,.inspector-panel>strong { display:block }
.inspector-panel>small { color:var(--muted); font-size:12px; margin:7px 0 2px }
.inspector-panel>strong { font-size:15px; font-weight:570; margin-bottom:12px }
.inspector-panel meter { width:100%; height:7px }
.approvals-inner { max-width:760px; margin:18px auto }.approvals-inner h2 { margin-bottom:18px }
#agent-approvals {
 flex:none; min-height:0; max-height:min(48%,18rem); overflow:auto;
 overscroll-behavior:contain; margin:4px auto 12px;
 width:min(var(--session-width),100% - 2 * var(--session-gutter));
}
.approval-request,.agent-overview .approval-request {
 display:grid; grid-template-columns:minmax(0,1fr); gap:7px; padding:12px 16px; border:0; border-radius:9px;
 background:var(--surface-muted); overflow-wrap:anywhere;
}
.approval-command {
 margin:0; padding:9px 11px; background:var(--surface); border-radius:7px;
 overflow:auto; max-height:calc(6lh + 18px); white-space:pre; overflow-wrap:normal;
 font:13px/1.5 ui-monospace,Menlo,Consolas,monospace; color:var(--ink);
}
.approval-command code { font:inherit; white-space:pre }
.approval-command code::before { content:"$ "; color:var(--muted) }
.approval-purpose { white-space:pre-wrap; font-size:13px; color:var(--text) }
.approval-request .activity-patch { max-height:10rem; overflow:auto }
.approval-actions .toggle { font-weight:500; min-width:0; max-width:100%; white-space:normal }
.approval-request + .approval-request { margin-top:8px }
.approval-request small { color:var(--muted) }
.approval-request strong { font-size:14px; font-weight:600 }
.approval-request summary {
 display:flex; align-items:center; gap:7px; width:fit-content; list-style:none;
 cursor:pointer; color:var(--muted); font-size:12px;
}
.approval-request summary::-webkit-details-marker { display:none }
.approval-request summary::before {
 content:""; width:5px; height:5px; border:solid currentColor;
 border-width:0 1.5px 1.5px 0; transform:rotate(-45deg);
}
.approval-request details[open] > summary::before { transform:translateY(-1px) rotate(45deg) }
#invite-dialog { width:min(28rem,90vw); box-sizing:border-box; padding:20px; background:var(--surface); color:var(--ink); border:1px solid var(--control-border); border-radius:12px }
#invite-dialog {width:100%;padding:0;border:0}
#add-agent-dialog {min-height:min(520px,80dvh)}
#add-agent-dialog button:not(#role-results button),#provider-settings button,#provider-dialog button {background:var(--surface-subtle);color:var(--ink);padding:6px 10px;border:1px solid var(--control-border);border-radius:7px;font:inherit;font-size:13px;cursor:pointer}
#add-agent-dialog button.work-primary,#invite-dialog #invite-listen,#provider-settings button.work-primary {background:var(--accent-soft);color:var(--accent-ink)}
#role-results button .agent-portrait {grid-row:span 2;align-self:center;width:36px;height:36px;border-radius:50%}
#role-results button {grid-template-columns:36px 1fr;column-gap:10px}

#provider-settings .model-tabs{display:flex;gap:22px;border-bottom:1px solid var(--line);margin-bottom:18px}
#provider-settings .model-tabs button{border:0;background:transparent;border-radius:0;padding:9px 0;border-bottom:2px solid transparent}
#provider-settings .model-tabs button[aria-pressed=true]{border-color:var(--accent);font-weight:650}
.provider-toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:14px 0}.provider-toolbar input{flex:1}
.provider-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(200px,100%),1fr));gap:8px;margin:8px 0 24px}
#provider-settings .provider-card,#provider-dialog .picker-choice{display:flex;align-items:center;gap:10px;text-align:left;padding:12px;border-radius:10px}
#provider-settings .provider-card { position:relative; min-width:0; overflow-wrap:anywhere }
#provider-settings div.provider-card { border:1px solid var(--control-border); color:var(--ink); background:var(--surface); font-size:14px }
#provider-settings .provider-card:has(.account-check) { padding-right:26px }
.account-check { position:absolute; top:8px; right:8px; width:16px; height:16px; border-radius:50%; background:light-dark(#ddf4e7,#163f33); color:light-dark(#196940,#81e9b5); font:bold 12px/16px system-ui; text-align:center }
.provider-card:disabled{opacity:.52}.provider-mark{display:grid;place-items:center;border-radius:7px;background:#f5f5f5;width:34px;height:34px;flex:none}.provider-mark img{width:23px;height:23px}
#provider-dialog{box-sizing:border-box;width:min(480px,calc(100vw - 24px));height:min(510px,calc(100dvh - 32px));max-height:none;padding:0;border:1px solid var(--line);border-radius:14px;color:var(--ink);background:var(--surface)}
#provider-dialog::backdrop{background:#100d1780}.provider-sheet{display:flex;flex-direction:column;height:100%;box-sizing:border-box;padding:20px}
.provider-sheet header,.provider-sheet footer{display:flex;justify-content:space-between;gap:10px;align-items:center;flex:none}
#provider-dialog h2{margin:5px 0 12px}.provider-sheet footer{justify-content:flex-end;border-top:1px solid var(--line);padding-top:12px}
#provider-body{min-height:0;overflow-y:auto;flex:1;padding:2px 3px 12px}.provider-sheet label{display:grid;gap:4px;margin:10px 0}
.picker-choice{width:100%;margin:5px 0}.picker-choice[aria-pressed=true]{outline:1px solid var(--accent)}
#provider-message{color:var(--muted);margin:5px 0;font-size:13px}
#provider-settings .connection,#role-model-settings {border-bottom:1px solid var(--line);padding-block:16px}
#provider-settings .connection header {display:flex;align-items:center;gap:9px;flex-wrap:wrap}
#provider-settings .connection header small {margin-left:auto}
#provider-settings small,#role-model-settings label {display:block;color:var(--muted);font-size:12px}
#provider-dialog input,#provider-dialog select,#provider-settings input,#provider-settings select,.model-list select,.model-list input {box-sizing:border-box;padding:7px 9px;border:1px solid var(--control-border);border-radius:7px;color:var(--ink);background:var(--surface-subtle);max-width:100%}
#role-model-settings label {margin:8px 0}
.model-list {display:grid;gap:5px;margin-block:4px;min-width:0}
.model-list small:empty {display:none}
#add-agent-dialog button.refresh-models { justify-self:start; font-size:12px; color:var(--link); border:none; padding:3px 0; background:transparent }
#provider-settings .connection form {display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
#invite-dialog::backdrop { background:#17132066 }
#invite-dialog label { display:grid; gap:5px; margin:12px 0; color:var(--muted); font-size:13px }
#invite-dialog input,#invite-dialog select { width:100%; box-sizing:border-box; padding:7px; border:1px solid var(--control-border); border-radius:6px; background:var(--surface-muted); color:var(--ink) }
#invite-dialog p { line-height:1.5 }
#invite-feedback:empty { display:none }
.approval-fields {
 display:grid; grid-template-columns:max-content minmax(0,1fr); gap:4px 14px;
 margin:2px 0; font-size:13px; line-height:1.5;
}
.approval-fields dt { color:var(--muted) }
.approval-fields dd { margin:0; white-space:pre-wrap; overflow-wrap:anywhere }
.approval-fields code { font-size:.94em }
.approval-fields ul { margin:0; padding-inline-start:1.2em }
.approval-request details > .approval-fields { margin-top:8px; max-height:14em; overflow:auto }
.approval-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; align-items:center; gap:8px }
.approval-actions select { color:var(--text);background:var(--surface-subtle);border:1px solid var(--control-border);border-radius:7px;padding:6px 8px;font:inherit }
#agent-compose {
 width:min(var(--session-width),100% - 2 * var(--session-gutter)); align-self:center;
 margin:8px auto clamp(10px,2.5vh,22px); border-radius:22px; padding:12px 13px 10px;
 border:1px solid light-dark(#e2e2e2,#434343); background:var(--surface);
 box-shadow:0 2px 5px #00000009,0 4px 24px var(--shadow);
}
#agent-compose:focus-within {
 border-color:var(--accent-edge);
 box-shadow:0 0 0 2px var(--selection-ring),0 3px 20px var(--shadow);
}
#agent-compose[data-access="viewer"] {box-shadow:none;border-color:var(--line)}
#agent-compose textarea { display:block; min-height:34px; padding:5px; font-size:15px; line-height:22px }
#agent-compose textarea::placeholder { color:var(--muted); opacity:1 }
#agent-compose footer {gap:8px}
#agent-compose.compact {
 display:grid; grid-template-columns:auto minmax(0,1fr) auto fit-content(32%) auto;
 gap:0 8px; padding:8px 10px; border-radius:26px; align-items:center;
}
#agent-compose.compact footer {display:contents}
#agent-compose.compact .auth-wrap #auth-tooltip {left:auto;right:0;max-width:min(300px,60vw)}
#agent-compose .compose-add {flex:none}
#agent-compose.compact .compose-space {display:none}
#agent-compose.compact #agent-attach {grid-area:1/1}
#agent-compose.compact textarea {grid-area:1/2; min-width:0; min-height:32px; padding-inline:0}
#agent-compose.compact #compose-auth {grid-area:1/3}
#agent-compose.compact #compose-model {grid-area:1/4;max-width:100%}
#agent-compose.compact #agent-send {grid-area:1/5}
#agent-compose.compact > small {grid-column:1/-1}
#compose-attachment:not([hidden]) { max-width:100%; margin:0 0 6px }
#agent-compose .remove-file {flex:none}
#agent-compose .auth-wrap svg {width:16px;height:16px}
#compose-mode {field-sizing:content; padding-right:5px}
.compose-space {flex:1}
#agent-compose .auth-wrap {position:relative;display:inline-flex;align-items:center;color:var(--muted);gap:4px}
#agent-compose .auth-wrap[hidden],#agent-compose[data-access="viewer"] footer {display:none}
.auth-wrap select {font:inherit;font-size:13px;max-width:150px;color:inherit;background:transparent;border:0;cursor:pointer}
.auth-wrap select option {background:var(--surface);color:var(--ink)}
#auth-tooltip {position:absolute;bottom:calc(100% + 8px);left:-8px;z-index:5;display:none;width:max-content;max-width:min(350px,70vw);padding:11px 14px;border-radius:10px;background:var(--surface-raised);color:var(--ink);border:1px solid var(--control-border);box-shadow:0 4px 18px var(--shadow);white-space:pre-line;font-size:12px;line-height:1.55;pointer-events:none}
.auth-wrap:hover #auth-tooltip,.auth-wrap:focus-within #auth-tooltip {display:block}
#compose-model {min-width:0;max-width:42%;overflow:hidden;text-overflow:ellipsis;background:transparent;color:var(--ink);font-weight:400;padding:5px}
#compose-model:disabled {opacity:1}
#compose-model[data-unset=true]:enabled { color:var(--link); white-space:normal; line-height:1.25 }
@media(max-width:590px){#agent-compose footer{flex-wrap:wrap;gap:5px} #compose-model[data-unset=true] {max-width:100%; margin-left:auto}}
#agent-delivery:not(:empty),#agent-send-status:not(:empty){display:block;margin:7px 4px 0}
#active-grants {margin-top:30px}
#screen-banner { position:fixed; z-index:900; top:10px; left:50%; transform:translateX(-50%); width:min(720px,calc(100vw - 24px)); box-sizing:border-box; display:flex; flex-wrap:wrap; gap:10px 14px; align-items:center; padding:12px 16px; border-radius:10px; font-size:13px; line-height:1.45; box-shadow:0 8px 30px rgba(0,0,0,.28) }
#screen-banner[hidden] { display:none }
#screen-banner > div { flex:1 1 260px; min-width:0 }
#screen-banner strong { display:block; font-size:14px }
#screen-banner small { display:block; overflow-wrap:anywhere }
#screen-banner.asking { background:var(--warning-soft); color:var(--warning); border:2px solid var(--warning) }
#screen-banner.back { background:var(--accent); color:var(--surface); border:2px solid var(--accent) }
#screen-banner .screen-answers { display:flex; flex-wrap:wrap; gap:6px }
#screen-badge.asking { background:var(--warning-soft); color:var(--warning); border-color:var(--warning) }
#screen-badge { margin-left:6px; white-space:nowrap; background:var(--surface-muted); color:var(--text); padding:0 6px; font-size:11px; border-radius:5px; border:1px solid var(--line) }
#approval-count[hidden] + #screen-badge { margin-left:auto }
.grant-row {display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 0;border-top:1px solid var(--line)}
.grant-row small {display:block;color:var(--muted);margin-top:4px}
.timed-options {display:flex;align-items:end;justify-content:flex-end;gap:10px;flex-wrap:wrap;padding-top:12px;border-top:1px solid var(--line);margin-top:10px}
.timed-options label {display:grid;gap:4px;color:var(--muted);font-size:12px}
.timed-options select {background:var(--surface);color:var(--ink);font:inherit;padding:6px;border:1px solid var(--control-border);border-radius:7px}
.timed-options button,.grant-row button {align-self:end}
#agent-approvals {max-height:47vh;overflow:auto}
.approval-actions small { flex-basis:100%; text-align:end }
@media(max-width:860px) { #team-inspector { position:absolute; right:0; top:0; bottom:0; width:min(80%,330px); box-shadow:-4px 0 14px var(--shadow) } }
@media(max-width:590px) {
 .sidebar { padding:6px 10px }.brand { margin:0; padding:0 0 5px; font-size:15px }
 .nav-group { margin:0 }.nav-item { min-height:30px; width:auto; gap:4px; padding:4px 6px }
 .team-controls { padding:8px 12px }.team-split { flex-direction:column }
 #team-inspector { position:static; width:100%; max-height:55%; padding:12px; border-left:0; border-top:1px solid var(--line); flex:0 1 auto }
}

#backlog-toggle { display:inline-flex; align-items:center; gap:7px; padding:5px 9px; border:1px solid var(--line); border-radius:7px; background:var(--surface); color:var(--text); font:inherit; font-size:12px }
#backlog-toggle[aria-expanded=true] { background:var(--surface-muted); border-color:var(--accent-line) }
#backlog-count { color:var(--muted); font-variant-numeric:tabular-nums }
#team-backlog { flex:0 0 clamp(288px,27vw,355px); padding:20px; overflow:auto; border-left:1px solid var(--line); background:var(--surface) }
#team-backlog:has(#work-editor:not([hidden])) :is(#backlog-create,#backlog-hint,#backlog-items) { display:none }
#backlog-editor #work-editor { border:0; padding:0; width:100% }
#backlog-status { font-size:12px; color:var(--accent-ink) }
.backlog-row { display:flex; align-items:center; gap:9px; border:1px solid var(--line); border-radius:7px; padding:9px 10px; margin:7px 0; background:var(--surface) }
.backlog-row[draggable=true] { cursor:grab }
.backlog-row[draggable=true]::before { content:"⠿"; color:var(--quiet) }
.backlog-row a { display:grid; gap:2px; min-width:0; color:inherit; text-decoration:none; overflow-wrap:anywhere; font-size:13px }
.backlog-row small { font-size:11px; color:var(--muted) }
.backlog-row button { margin-left:auto; flex:none }
.team-card.drop-target { outline:2px solid var(--focus); background:var(--accent-soft) }
@media(max-width:860px) { .team-split:has(#team-backlog:not([hidden])) { flex-direction:column } #team-backlog { width:100%; flex:0 1 auto; max-height:52%; padding:12px; border-left:0; border-top:1px solid var(--line) } }

#agent-view { position:relative; display:grid; grid-template-columns:minmax(0,1fr); grid-template-rows:auto minmax(0,1fr) }
#agent-view:has(#agent-tasks:not([hidden])) { grid-template-columns:minmax(0,1fr) clamp(280px,28%,355px) }
.agent-controls { grid-area:1/1; display:flex; align-items:center; padding:0 52px 0 18px; min-height:42px }
.agent-controls nav { display:flex; gap:16px; padding:0 }
.agent-controls a { color:var(--muted); padding:10px 2px; font-size:13px; text-decoration:none; border-bottom:2px solid transparent }
.agent-controls a[aria-current=page] { color:var(--accent-ink); border-color:var(--accent); font-weight:600 }
#agent-inspect {
 position:absolute; top:5px; right:14px; z-index:3; width:32px; height:32px; padding:0;
 display:grid; place-items:center; color:var(--muted); background:transparent; border:0; border-radius:7px;
}
#agent-inspect:hover { color:var(--ink); background:var(--surface-muted) }
#agent-inspect[aria-expanded=true] { background:var(--accent-soft); color:var(--accent-ink) }
#agent-tasks { grid-column:2; grid-row:1/-1; padding:0 16px 16px; overflow:auto; max-height:none; background:var(--surface-subtle); overflow-wrap:anywhere; font-size:12px }
#agent-tasks>header,#inspect-status,#agent-tasks>details>summary { display:flex; align-items:center; gap:7px }
#agent-tasks>header { position:sticky; top:0; z-index:1; min-height:42px; margin:0 -16px 8px; padding:0 54px 0 16px; background:inherit }
#agent-tasks h2 { font-size:14px; font-weight:550; margin:0 }
#inspect-status { font-size:13px; font-weight:500 }
#inspect-model { color:var(--muted); margin:2px 0 14px }
#agent-tasks h3 { margin:10px 0 4px }
#agent-tasks>details { border-top:1px solid var(--line); padding:0 0 1px }
#agent-tasks>details[open] { padding-bottom:12px }
#agent-tasks>details>summary { padding:11px 1px; list-style:none }
#agent-tasks>details>summary::-webkit-details-marker { display:none }
#agent-tasks>details>summary::before { content:""; width:6px; height:6px; flex:none; border:solid var(--muted); border-width:0 1.5px 1.5px 0; transform:rotate(-45deg); margin-right:3px }
#agent-tasks>details[open]>summary::before { transform:rotate(45deg) translateY(-2px) }
#agent-tasks>details>summary small { margin-left:auto; font-size:12px; font-variant-numeric:tabular-nums }
#agent-tasks .assignment-link:first-child { padding-top:0; border:0 }
#agent-tasks .assignment-link:last-child { padding-bottom:0 }
#agent-tasks .assignment-link small { font-size:11px }
#agent-tasks p { margin:5px 0; line-height:1.5 }
#agent-tasks ul { list-style:none; padding:0; margin:4px 0 }
#agent-tasks li { padding:3px 0 }
#agent-tasks details details { padding:4px 0 }
#agent-tasks .inspect-note { color:var(--muted); font-size:11px }
#agent-context-body meter { display:block; height:12px }
#agent-context-body { font-variant-numeric:tabular-nums }
#agent-tasks .page-link { font-size:12px }
#agent-tasks summary,#agent-history summary { cursor:pointer; font-size:13px; font-weight:550 }
#agent-tasks summary small { color:var(--muted); font-weight:400 }

#agent-context-body meter { width:100%; accent-color:var(--accent) }
.run-index,.run-record { max-width:860px; margin:0 auto }
.run-index a { color:inherit; text-decoration:none; display:grid; grid-template-columns: minmax(0,1fr) auto; align-items:center; gap:16px; padding:12px 4px; border-bottom:1px solid var(--line) }
.run-index a:hover { background:var(--accent-hover) }
.run-index strong { display:block; font-size:14px; font-weight:500 }
.run-index small,.run-record>.trace-meta { color:var(--muted); font-size:12px }
.board-activity { max-width:720px; }
.board-activity-date,#agent-feed > .chat-day { font-size:12px; font-weight:550; line-height:18px; color:var(--muted); }
.board-activity-date { margin:0 0 14px; }
.board-activity-rail {
 --activity-accent:var(--accent); --activity-hover:var(--accent-hover);
 --activity-gap:16px; --activity-row-padding:10px;
 --marker-center:18px; --rail-x:calc(var(--activity-row-padding) - var(--agent-avatar) / 2 - var(--agent-message-gap));
 list-style:none; display:grid; gap:var(--activity-gap);
 padding:0 0 0 calc(var(--agent-avatar) + var(--agent-message-gap) - var(--activity-row-padding)); margin:0 0 24px;
}
.board-activity-rail > li { position:relative; min-width:0; }
.board-activity-rail > li::before {
 content:""; position:absolute; z-index:1; box-sizing:border-box;
 top:var(--marker-center); left:var(--rail-x); transform:translate(-50%,-50%);
 width:12px; height:12px; border:1.5px solid var(--activity-accent); border-radius:50%; background:var(--surface);
 pointer-events:none;
}
.board-activity-rail > li:not(:last-child)::after {
 content:""; position:absolute; width:1px; background:var(--line); pointer-events:none;
 top:var(--marker-center); bottom:calc(-1 * (var(--activity-gap) + var(--marker-center)));
 left:var(--rail-x); transform:translateX(-50%);
}
.worker-assignment > summary,.lead-change { padding:8px var(--activity-row-padding); min-height:53px; }
.worker-assignment > summary { list-style:none; display:grid; align-items:start; grid-template-columns:minmax(0,1fr) auto auto; gap:12px; border-radius:9px; }
.lead-change,.worker-assignment-heading { display:grid; align-content:start; gap:4px; min-width:0; }
.board-activity-title { font-size:var(--body-size); line-height:var(--body-line); font-weight:400; overflow-wrap:anywhere; }
.board-activity-meta,.board-activity-meta a { font-size:var(--metadata-size); line-height:16px; font-weight:400; overflow-wrap:anywhere; }
.board-activity-meta { color:var(--muted); }
.board-activity-meta a:hover { text-decoration:underline; }
.lead-work .board-activity-rail { --activity-gap:10px; --rail-x:-8px; padding-inline-start:14px; margin-block-end:0; }
.worker-assignment > summary::-webkit-details-marker,.worker-report > summary::-webkit-details-marker { display:none; }
.worker-assignment > summary::marker,.worker-report > summary::marker { content:""; }
.worker-assignment > summary:hover { background:var(--activity-hover); }
.worker-assignment summary:focus-visible { outline:2px solid var(--activity-accent); outline-offset:2px; }
.worker-assignment-status { display:inline-flex; align-items:center; gap:4px; margin-top:2px; color:var(--muted); font-size:12px; font-weight:400; white-space:nowrap; }
.worker-assignment-status[data-status=accepted] { color:var(--success); }
.worker-assignment-check { font-size:12px; }
.worker-assignment-chevron { width:6px; height:6px; margin:6px 1px 0; border:solid var(--muted); border-width:0 1.5px 1.5px 0; transform:rotate(45deg); }
.worker-assignment[open] > summary .worker-assignment-chevron,
.worker-report[open] > summary .worker-assignment-chevron { transform:rotate(225deg); }
.worker-report > summary .worker-assignment-chevron { margin-top:-2px; }
.worker-ticket-updates { list-style:none; margin:0 0 4px var(--activity-row-padding); padding:0 10px 3px; border-left:1px solid var(--line); color:var(--muted); }
.worker-ticket-updates > li { display:grid; align-items:baseline; grid-template-columns:53px minmax(0,1fr); gap:8px; padding:3px 0; font-size:12px; }
.worker-ticket-updates time { font-size:12px; font-variant-numeric:tabular-nums; }
#agent-history .worker-report > summary { list-style:none; display:flex; align-items:center; gap:8px; width:fit-content; color:var(--ink); font-size:12px; font-weight:500; }
.worker-report-text { margin:4px 0; max-width:52ch; max-block-size:18lh; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; }
.worker-no-updates { margin:0 0 4px var(--activity-row-padding); padding:0 10px 3px; border-left:1px solid var(--line); color:var(--muted); font-size:12px; }
@media(max-width:620px) {
 .worker-assignment > summary { grid-template-columns:minmax(0,1fr) auto; gap:3px 9px; }
 .worker-assignment-status { grid-row:2; justify-self:start; }
 .worker-assignment > summary > .worker-assignment-chevron { grid-row:1; grid-column:2; }
}
.run-record .trace-meta { display:block; margin-top:5px; }
.run-record h2 { margin:14px 0 3px; font-weight:600 }
.run-record .chat-message,.run-record details { margin-top:18px }
.run-record details { padding:10px 0; border-block:1px solid var(--line) }
@media(max-width:860px){
 #agent-view:has(#agent-tasks:not([hidden])) { grid-template-columns:minmax(0,1fr) }
 #agent-tasks { grid-column:1; justify-self:end; align-self:stretch; z-index:2; background:var(--surface); width:min(340px,100%); max-height:100%; box-shadow:-4px 6px 20px var(--shadow); border:1px solid var(--line); border-top:0; border-radius:0 0 0 10px }
 #agent-view .agent-main { grid-area:2/1 }
}

#room-page { min-width:0; min-height:0; display:flex; flex-direction:column; background:var(--surface) }
.room-heading,.room-observer { padding:12px var(--content-gutter); color:var(--muted); font-size:12px }
.room-heading { border-bottom:1px solid var(--line); overflow-wrap:anywhere }
#room-members:not(:empty)::before { content:"·"; margin-inline:8px }
.room-observer { border-top:1px solid var(--line) }
#room-scroll { flex:1 }
#room-messages { max-width:78ch }
.room-day { display:flex; align-items:center; gap:12px; margin:20px 0 16px; color:var(--muted); font-size:var(--metadata-size); font-weight:550 }
.room-day:first-child { margin-block-start:0 }
.room-day::after { content:""; flex:1; border-block-start:1px solid var(--line) }
#room-messages .chat-body time { font-size:var(--metadata-size) }
#room-messages .chat-message-window { line-height:var(--body-line) }
#room-messages .chat-message:has(+ .room-follow-up) { margin-block-end:5px }
.room-follow-up { position:relative }
.room-follow-up .chat-avatar { visibility:hidden; height:0 }
.room-follow-up .chat-body header { position:absolute; inset-inline-start:0; inset-block-start:5px }
.room-follow-up .chat-body strong {
  position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap;
}
#room-messages .room-follow-up time { font-size:10px; font-variant-numeric:tabular-nums }
#room-older { display:block; margin:0 0 16px; background:var(--surface); border:1px solid var(--line); border-radius:7px; padding:5px 10px }
.room-empty { color:var(--muted); font-size:13px; margin:0 }
.room-nav-empty { margin:0 12px; color:var(--muted); font-size:.94em; font-weight:420 }
.room-reactions { display:inline-block; margin-block-start:7px; font-size:12px; color:var(--muted); padding:1px 7px; border:1px solid var(--line); border-radius:7px }
.evidence-figure { margin:12px 0 20px }.video-indicator {color:var(--muted);font-weight:400}.evidence-figure video {display:block;max-width:100%;width:auto;height:min(480px,58vh);aspect-ratio:390/750;border-radius:8px;background:#17171b}.evidence-figure img { display:block;max-height:320px;max-width:100%;border-radius:8px;border:1px solid var(--line) }.evidence-figure figcaption { font-size:12px;color:var(--muted);margin-top:5px }
#agent-mail details { padding:9px 0; overflow-wrap:anywhere }
#agent-mail summary { list-style:none }
#agent-mail summary::before { content:""; float:right; width:5px; height:5px; margin:4px; border:solid var(--muted); border-width:0 1px 1px 0; transform:rotate(-45deg) }
#agent-mail details[open] summary::before { transform:rotate(45deg) }
#agent-mail details+details { border-top:1px solid var(--line) }
#agent-mail summary::-webkit-details-marker { display:none }
#agent-mail summary small,#agent-mail summary span { display:block }
#agent-mail summary span { margin-top:4px; font-size:12px; font-weight:400; white-space:pre-wrap }
#agent-mail details:not([open]) summary span { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden }
#agent-mail details[open] summary span { max-height:16rem; overflow:auto }
#agent-mail a,#agent-rooms a { display:inline-block; font-size:12px; margin:4px 10px 0 0; overflow-wrap:anywhere }
#agent-rooms { display:grid; gap:4px; margin-top:8px }

.lead-work { margin:14px 0 7px 41px; max-width:74ch; color:var(--muted) }
.lead-work>summary { display:inline-flex; align-items:center; gap:7px; padding:2px 0; cursor:pointer; font-size:13px; list-style:none; font-variant-numeric:tabular-nums }
.lead-work>summary::-webkit-details-marker { display:none }
.lead-work>summary::after { content:""; width:5px; height:5px; border:solid currentColor; border-width:0 1px 1px 0; transform:rotate(-45deg); margin-inline-end:3px }
.lead-work[open]>summary::after { transform:rotate(45deg) }
.lead-work-body { margin:8px 0 14px; padding:2px 12px; border-left:2px solid var(--line) }
.chat-avatar.agent-portrait { position:relative; border-radius:50% }
.chat-avatar.agent-portrait[data-portrait]::after { inset:0 }
#agent-feed .chat-avatar.agent-portrait { background:transparent; border-radius:0 }
${portraitCrops}
.turn-event-time { margin-inline-start:auto; font-size:11px; color:var(--muted); font-variant-numeric:tabular-nums }
.turn-commentary .turn-event-time { display:block }
.turn-filter-row { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:8px; color:var(--muted) }
.turn-filter-row .activity-icon { width:14px;height:14px }
.turn-filter-row small { margin-inline-start:auto }
.turn-filter-row { justify-content:flex-start;gap:5px }
.turn-filter-row select { appearance:auto; width:auto; background:var(--surface); color:var(--muted); border:0; border-radius:4px; font:inherit; font-size:12px; padding:4px; cursor:pointer }
.turn-filter-row small,.lead-work>summary small { font-size:11px; font-weight:400; color:var(--muted) }
.turn-filter-row select:focus-visible { outline:2px solid var(--accent); outline-offset:2px }
.turn-steps { list-style:none; margin:0; padding:0; display:grid; gap:9px }
.turn-tool { display:flex; flex-wrap:wrap; align-items:center; gap:3px 8px; font-size:13px; line-height:20px; padding:1px 0 }
.activity-icon { display:inline-flex; flex:none; width:16px; height:16px; color:var(--muted) }
.activity-icon svg { width:100%; height:100% }
.activity-failure summary { cursor:pointer; display:flex; align-items:center; gap:8px; list-style:none }
.activity-failure summary::after { content:"›"; color:var(--muted); margin-inline-start:4px }
.activity-failure[open] summary::after { transform:rotate(90deg) }
.activity-failure p { margin:4px 0 0 24px; color:var(--muted); font-size:12px }
.turn-tool > details { width:100%; min-width:0 }
.activity-tool-details { margin:5px 0 8px 24px; border:1px solid var(--line); border-radius:7px; overflow:hidden; background:var(--surface-muted) }
.activity-command,.activity-output { margin:0; padding:8px 10px; overflow:auto; max-height:280px; white-space:pre; font-size:12px }
.activity-output { border-top:1px solid var(--line) }
.activity-patch { overflow:auto; max-height:320px; padding:5px 0; font:12px/1.6 ui-monospace,monospace }
.patch-line { display:flex; gap:8px; min-width:max-content; padding-inline:8px; white-space:pre }
.patch-gutter { color:var(--muted); opacity:.68; user-select:none }
.patch-add { background:light-dark(#e6f6ea,#183023) }
.patch-remove { background:light-dark(#ffebea,#3d2329) }
.turn-tool-label { overflow-wrap:anywhere }
.turn-tool small { font-size:11px; padding:1px 6px; border-radius:4px; background:var(--surface-muted) }
.activity-group summary {display:flex;align-items:center;gap:7px;cursor:pointer;color:var(--muted);font-size:13px;list-style:none}
.activity-group summary::-webkit-details-marker {display:none}
.activity-group>summary::after {content:"";width:5px;height:5px;border:solid currentColor;border-width:0 1px 1px 0;transform:rotate(-45deg)}
.activity-group[open]>summary::after {transform:rotate(45deg)}
.activity-group>ol {list-style:none; padding-left:18px;margin:5px 0 0}
.lead-work[data-live=true] .turn-commentary {font-size:14px;line-height:1.5}
.lead-thread-message .lead-work[data-live=true] .lead-work-body {border:0; padding:0}
.lead-thread-message .lead-work[data-live=true] .turn-steps>li {border:0}
.lead-work[data-live=true] .turn-commentary .turn-event-time {position:absolute;clip-path:inset(50%)}
.lead-work[data-live=true] .turn-filter-row {display:none}
.lead-work .activity-errors {color:var(--warning);margin-left:6px}
.turn-commentary { color:var(--ink); font-size:13px }
.lead-thread-message.agent .chat-body { flex:1 }
.lead-thread-message.agent .chat-body header > strong { font-weight:500 }
.lead-thread-message :is(.lead-message-text,.ticket-report) strong { font-weight:600 }
.lead-thread-message .lead-work { margin:7px 0; font-size:13px; font-variant-numeric:tabular-nums }
.lead-thread-message .lead-work>summary { margin:0; color:var(--muted); font-weight:400 }
.lead-thread-message .lead-work>summary:is(:hover,:focus-visible) { color:var(--ink) }
.work-status,.working-dots { display:inline-flex; align-items:center; gap:6px }
.working-dots { gap:3px }
.working-dots span { width:3px; height:3px; border-radius:50%; background:currentColor }
@media (prefers-reduced-motion:no-preference) {
  .working-dots span { animation:work-pulse 1.2s ease-in-out infinite }
  .working-dots span:nth-child(2) { animation-delay:.15s }
  .working-dots span:nth-child(3) { animation-delay:.3s }
}
@keyframes work-pulse { 0%,65%,100% { opacity:.35 } 30% { opacity:1; transform:translateY(-1px) } }
.lead-thread-message .turn-steps { gap:0 }
.lead-thread-message .turn-steps li { padding-block:6px }
.lead-thread-message .turn-steps li+li { border-top:1px solid var(--line) }
.turn-empty { margin:12px 0 6px; font-size:12px }
.worker-assigned {display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:18px 0 10px;color:var(--muted);font-size:12px}
.worker-work-title { color:var(--ink); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0 }
.worker-work-title::before { content:"·"; color:var(--muted); margin-inline-end:7px }
.worker-work>summary { max-width:100% }
.worker-work>summary>span:first-child { flex:none }
.worker-work-ticket { margin-bottom:10px }
.worker-work-result { color:var(--ink); white-space:pre-wrap; overflow-wrap:anywhere; max-block-size:18lh; overflow:auto; margin:12px 0 0 }
.lead-message-text { white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.55; margin:4px 0 }
.lead-message-text code { font-size:.91em; background:var(--surface-muted); padding:1px 3px; border-radius:3px }
.lead-message-text pre { white-space:pre-wrap; background:var(--accent-hover); padding:10px }
/* The Lead activity feed uses the geometry and type scale of the approved mock. */
.lead-activity {
 --usage-0:light-dark(#f1f1f1,#292929);
 --usage-1:light-dark(#d8d8d8,#494949);
 --usage-2:light-dark(#adadad,#767676);
 --usage-3:light-dark(#797979,#a3a3a3);
 --usage-4:light-dark(#363636,#ddd);
 max-width:680px; color:var(--ink);
 line-height:1.45;
}
.lead-usage { padding-bottom:15px; border-bottom:1px solid var(--line); }
.lead-usage-heading,.lead-activity-day { display:flex; justify-content:space-between; align-items:center; gap:8px 14px; flex-wrap:wrap; }
.lead-usage-heading h3,.lead-activity-day h3 { margin:0; color:var(--ink); font-size:13px; font-weight:600; }
.lead-usage-heading select { max-width:100%; background:var(--surface); color:inherit; border:1px solid var(--line); border-radius:7px; padding:5px; font:inherit; font-size:12px; }
.lead-usage-control { position:relative; display:grid; align-items:center; height:44px; margin-top:5px; }
.lead-usage-band { display:flex; align-items:center; gap:2px; pointer-events:none; }
.lead-usage-band span { flex:1 1 0; min-width:0; height:13px; border-radius:2px; background:var(--usage-0); }
.lead-usage-band [data-level="1"] { background:var(--usage-1); }
.lead-usage-band [data-level="2"] { background:var(--usage-2); }
.lead-usage-band [data-level="3"] { background:var(--usage-3); }
.lead-usage-band [data-level="4"] { background:var(--usage-4); }
.lead-usage-band .selected { outline:1px solid var(--accent); outline-offset:1px; }
.lead-usage-control input { position:absolute; inset:0; width:100%; height:100%; margin:0; opacity:0; cursor:ew-resize; }
.lead-usage-control:has(input:focus-visible) { outline:2px solid var(--accent); outline-offset:2px; border-radius:3px; }
.lead-usage-axis { display:flex; justify-content:space-between; gap:8px; color:var(--muted); font-size:11px; }
.lead-usage-readout { display:block; margin-top:6px; font-size:12px; }
.lead-activity-days { padding-top:15px; }
.lead-activity-day { margin-bottom:10px; }
.lead-activity-day:not(:first-child) { margin-top:17px; }
.lead-activity-day > span { color:var(--muted); font-size:11px; }
.lead-activity-period { border-top:1px solid var(--line); padding-block:5px; }
#agent-history .lead-activity-period > summary { display:flex; min-height:32px; justify-content:space-between; align-items:center; gap:10px; list-style:none; font-size:12px; font-weight:400; color:var(--muted); }
.lead-activity-period > summary::-webkit-details-marker { display:none; }
.lead-period-count { display:inline-flex; align-items:center; gap:10px; }
.lead-period-count::after { content:""; width:6px; height:6px; border:solid var(--muted); border-width:0 1.5px 1.5px 0; transform:rotate(45deg); margin-right:3px; }
.lead-activity-period[open] > summary .lead-period-count::after { transform:rotate(225deg); }
.lead-activity .board-activity-rail { display:grid; gap:11px; margin:3px 0 8px 5px; border-left:1px solid var(--line); padding:0 0 0 14px; }
.lead-activity .board-activity-rail > li::before {
 top:5px; left:-19px; width:9px; height:9px; border:1px solid var(--accent);
 background:var(--surface); transform:none;
}
.lead-activity .board-activity-rail > li::after { content:none; }
.lead-activity .lead-change { display:block; padding:0; min-height:0; }
.lead-activity .board-activity-title { font:inherit; font-size:var(--section-size); }
.lead-activity .board-activity-meta { display:block; margin-top:1px; }
.lead-activity .board-activity-meta,.lead-activity .board-activity-meta a { color:var(--muted); font-size:11px; }
.lead-activity .empty { color:var(--muted); }

/* The Board owns the review surface. The isolated document only fills the paper. */
dialog.av {
  --pin:light-dark(#225ac4,#7cacff);
  --pin-label:light-dark(white,#101826);
  width:100vw;height:100dvh;max-width:none;max-height:none;margin:0;padding:0;border:0;
  color:var(--ink);background:var(--surface);overflow:hidden;
}
.av[open] {display:grid;grid-template-columns:minmax(0,1fr) clamp(290px,26vw,380px);grid-template-rows:62px minmax(0,1fr)}
.av::backdrop {background:var(--surface)}
.av a {text-decoration:none;color:var(--link)}
.av a:hover {text-decoration:underline}
.av > header {grid-column:1/-1;border-bottom:1px solid var(--line);display:grid;
  grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:center;padding:0 22px;gap:14px}
.av-identity,.av-heading {display:flex;align-items:center;gap:12px;min-width:0}
.av-identity strong {font-weight:550;text-overflow:ellipsis;overflow:hidden;white-space:nowrap}
.av-identity span,.av-heading span {color:var(--muted);font-size:12px}
.av a.av-back,.av a.av-download {color:var(--text);white-space:nowrap;font-size:13px}
.av-download {justify-self:end}
.av-modes {display:flex;gap:2px;padding:3px;border-radius:10px;background:var(--surface-muted)}
.av-modes:empty {visibility:hidden}
.av button {font:inherit;font-size:13px;cursor:pointer;color:var(--ink);border:0;background:none;line-height:20px}
.av button:disabled {cursor:default;opacity:.48}
.av-modes button {border-radius:7px;padding:5px 16px;color:var(--muted);font-weight:500}
.av-modes button[aria-pressed=true] {background:var(--surface-raised);box-shadow:0 1px 4px #0002;color:var(--ink)}
.av-stage {display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr);place-items:center;padding:22px;min-width:0;min-height:0;background:var(--surface-muted);overflow:auto}
.av-paper {position:relative;width:100%;height:100%;min-height:0;min-width:0;overflow:hidden;background:white;
  border-radius:10px;box-shadow:0 0 0 1px #0001,0 4px 18px #0001; color:#202020}
.av-paper.av-fixed {height:auto;max-width:100%;align-self:start}
.av-paper iframe,.av-paper > img,.av-layer,.av button.av-target {position:absolute;inset:0;width:100%;height:100%;border:0;padding:0;display:block}
.av-paper pre {overflow:auto;max-height:100%;margin:0;padding:24px;white-space:pre-wrap;overflow-wrap:anywhere}
.av button.av-target {cursor:crosshair;background:none}
.av button.av-pin,.av-number {background:var(--pin);color:var(--pin-label);width:24px;height:24px;
  display:grid;place-content:center;border-radius:50%;font-size:12px;font-weight:600;line-height:1}
.av button.av-pin {position:absolute;transform:translate(-50%,-50%);border:2px solid white;box-shadow:0 1px 5px #0004;
  margin:0;min-width:0;padding:0}
.av button.av-pin:hover,.av button.av-pin.active {box-shadow:0 0 0 5px #468bef47,0 2px 7px #0003;z-index:1}
.av > aside {border-left:1px solid var(--line);display:flex;flex-direction:column;overflow:auto;min-height:0;color:var(--text)}
.av-heading {padding:22px 20px 10px;justify-content:space-between}
.av-heading h2 {color:var(--ink);font-size:16px;font-weight:600;margin:0;letter-spacing:-.3px}
.av-notes {padding:0 20px 18px;flex:1;overflow:auto;min-height:120px;overflow-wrap:anywhere}
.av p {white-space:pre-wrap;font-size:13px;line-height:1.55;margin:6px 0 14px}
.av-hint,.av-status {color:var(--muted)}
.av p.av-status:empty {display:none}
.av-previous {border-top:1px solid var(--line);padding:16px 0 4px;margin-top:12px;font-size:13px}
.av-previous strong {color:var(--ink);font-weight:550}
.av-previous img {display:block;width:100%;margin:10px 0 6px;border:1px solid var(--line);border-radius:6px}
.av-note {border-top:1px solid var(--line);font-size:13px}
.av-note summary {display:grid;grid-template-columns:24px minmax(0,1fr) 14px;gap:10px;align-items:center;
  list-style:none;cursor:pointer;color:var(--text);min-height:44px}
.av-note summary::-webkit-details-marker {display:none}
.av-note summary::after {content:"";width:6px;height:6px;border:solid var(--muted);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg)}
.av-note[open] summary::after {transform:rotate(45deg)}
.av-note summary:hover,.av-note[open] summary {color:var(--ink)}
.av-snippet,.av-pin-label {text-overflow:ellipsis;white-space:nowrap;overflow:hidden}
.av-pin-label {font-weight:550}
.av-note[open] .av-snippet,.av-note:not([open]) .av-pin-label {display:none}
.av-note-body {margin:0 0 12px 34px;position:relative}
.av-note-body code {display:block;font-size:11px;color:var(--muted);margin:0 0 9px;overflow-wrap:anywhere}
.av-note-body textarea {display:block}
.av-select-mode {display:flex;gap:4px;padding:2px;background:var(--surface-muted);border-radius:8px;margin-top:12px;margin-bottom:10px}
.av-select-mode button {flex:1;border-radius:6px;padding:4px}
.av-select-mode button[aria-pressed=true] {background:var(--surface-raised);box-shadow:0 1px 3px #0002;font-weight:550}
.av-outline {pointer-events:none;position:absolute;box-sizing:border-box;box-shadow:inset 0 0 0 2px var(--pin);background:#447ee921;border-radius:4px}
.av-note button {position:absolute;top:-35px;right:22px;font-size:18px;color:var(--muted);padding:2px 6px;background:var(--surface)}
.av-note[open] .av-pin-label {padding-right:24px}
.av textarea {border:1px solid var(--control-border);background:var(--surface);color:var(--ink);width:100%;min-width:0;
  font:inherit;font-size:13px;line-height:1.5;resize:vertical;padding:10px 12px;border-radius:9px;box-sizing:border-box}
.av > footer,.av aside > footer {padding:16px 20px 20px;border-top:1px solid var(--line);display:grid;gap:9px}
.av footer button {border:1px solid var(--control-border);padding:8px;border-radius:9px;font-weight:500}
.av footer button.av-primary {background:var(--primary);color:var(--on-primary);border-color:var(--primary)}
.av footer button:not(:disabled):hover {opacity:.84}
@media(max-width:720px) {
  .av[open] {grid-template-columns:minmax(0,1fr);grid-template-rows:56px minmax(0,3fr) minmax(0,2fr)}
  .av > header {padding:0 10px}.av-identity strong,.av-identity span {display:none}.av-stage {padding:8px}
  .av > aside {border-top:1px solid var(--line);border-left:0}
}
`;
