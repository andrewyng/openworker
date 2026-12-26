# Windows computer-use tool

The `openworker-computer-tools` crate registers `computer.use`. The standard
`openworker-harness` binary registers it for the engine an application starts on
the same machine (`harness-stdio`). Registration grants nothing: the tool refuses
every action until the application grants a lease after the user agreed. Server
engines, and the binary's sandbox and checkout modes, do not register it. The
engine reports `capabilities.computer_use` as `{"tool":"computer.use","platform":"windows"}`
when it holds the tool; `platform` is `null` where the tool cannot act, and the
key is absent when the tool is not registered. There is no JavaScript
REPL, Python dependency, video recorder or general shell API. GUI input can still
operate powerful applications: this is **not a sandbox**, process allowlist or
comprehensive detector of consequential actions. Use an isolated test desktop.

## App integration

Nothing is needed for an application that uses the standard binary. An
application that embeds the engine, or builds its own host, registers the tool on
the registry it passes in:

```rust,ignore
openworker_sdk::computer_use::register(&mut registry)?;
```

Add `computer.use` to the coworker's version-3 `tools.json`. Its model alias is
`computer__use`. Discovery exposes a structured action schema; no control-plane
method is advertised to the model. All actions remain External. The normal
Ask/auto-review/Bypass policy evaluates each exact call, including its arguments.
Auto-review cannot enable screen access. Bypass bypasses tool approvals, not the
app's display/input capability lease.

The user may choose **Allow for this session** on a Computer Use approval. This
persists one grant covering all actions. Subsequent calls skip repeated prompts,
but still require the separate live capability lease and all observation/input
guards. The app's Session permissions list can revoke the grant. Restart preserves
the grant but requires fresh screen-sharing/input consent.

After a real user opts in, the trusted app sends:

```json
{"jsonrpc":"2.0","id":1,"method":"tool/control","params":{"session_id":"s_...","tool":"computer.use","request":{"action":"enable","share_with_model":true,"allow_input":false}}}
```

Set `allow_input:true` only after a separate input-control opt-in. `status` and
`disable` requests use only `{"action":"status"}` or `{"action":"disable"}`.
The app must not expose arbitrary control requests to model-generated web content
or forward a model's request as evidence of human consent. Trusted stdio callers
can grant access; this is not cryptographic proof that a human clicked a button.
The registry's optional `Tool::control`, `revoke`, `turn_finished`,
`model_context`, and `images_allowed` hooks are
tools-SDK extension points, not a new stable embedded OpenWorker harness SDK.

Several conversations can have access in a runtime process (at most 32), and
one of them is on the screen at a time. A conversation takes the screen with a
`computer.use` call and keeps it while it is at work: until its turn ends, or
45 seconds pass without a call of its. A call made while another conversation
is on the screen waits in line, first come first served, for up to two minutes,
and is then refused with `screen_busy`; its access is unchanged. `status`
reports `using` and `waiting` to the app. The line is per runtime process: two
processes on one machine do not see each other. Lease: five minutes by default,
primary display only, memory-only; no automatic renewal. The app may supply an
optional integer `duration_seconds` on `enable` (60–86,400 seconds). Omission
defaults to 300 seconds; invalid values reject without replacing the active
lease. An app can offer a custom whole-minute field (1–1,440), prefilled with 5 each
time its consent dialog opens. This changes the lease deadline, not permission
scope or the separate five-minute ephemeral-image retention limit. Successful text-only
turns preserve unused consent without extending its deadline. Once a computer
action attempts to use that consent, successful turn completion revokes it.
Restart, cancellation, failure, app Stop and Ctrl+Alt+Escape also revoke it. The keyboard
shortcut revokes further capture/input; it does not cancel an already transmitted
model request. An app's Stop action should also send `turn/cancel`. A different runtime process is
a separate trust domain, not globally coordinated by this lease.

Each provider attempt gets fresh model-safe tool access facts, including whether
screen access/input is enabled and how long remains. These override stale access
errors in conversation history but do not authorize actions; normal approval and
execution-time capability checks still apply. Status also reports an off reason
(expired, task_finished, task_failed, stopped, emergency_stop, screen_locked,
computer_slept, or not_enabled). The watcher that handles the stop shortcut also
ends the lease when the Windows session is locked or when a gap of more than ten
seconds between two of its looks shows the machine slept. Only the most recent
ended lease's reason is retained in memory; each ending is also returned once
through `ended_records`, which the engine writes to that session's journal as a
`tool_control_updated` event with source `tool`. Apps should show that reason and actual structured tool errors. A generic
control-update journal event still omits arbitrary private control payloads.

## Programs, command windows and pauses

With input allowed, a click or key press is admitted by the window it would
reach, checked last, just before it is sent:

- The Start menu, search, the taskbar and the desktop are admitted.
- A window whose program runs at a higher integrity level than the engine
  ("as administrator") is refused (`administrator_window`) and never offered to
  the person. Windows drops input sent to such a window and still reports it as
  sent, so the check is made before the question, by comparing the two
  processes' integrity levels. A process whose token cannot be read is treated
  the same way.
- A terminal, the Run box and a code editor with a terminal are refused
  (`command_window`) and never offered to the person. They are recognised by
  window class (for example `ConsoleWindowClass`,
  `CASCADIA_HOSTING_WINDOW_CLASS`, `mintty`) or by program name; the Run box by
  a drop-down text box inside an Explorer dialog, which holds in every language.
- Any other program is identified by the lower-case full path of its file. A
  Store app is the program that owns the window inside its
  `ApplicationFrameHost.exe` frame. Inside `%ProgramFiles%\WindowsApps`, which
  only Windows and administrators can write, the package folder
  `name_version_architecture_resource_publisher` is shortened to
  `name_publisher`, so the identity survives an update. A folder shaped like
  that anywhere else is left as it is. A program the lease does not hold opens a
  question: the call waits up to two minutes for the answer, `status` reports
  `app_request {app, name}`, and one `tool_progress` event carries the same.
  When the person allows the program the call returns `app_allowed` with
  `input_dispatched:false`: nothing was typed, and the model observes again.

Control requests added for this:

| Request | Effect |
|---|---|
| `{"action":"enable", ..., "apps":[paths]}` | Up to 256 lower-case full paths the person allowed earlier. Stored by the app, never by the engine |
| `{"action":"answer_app","app":path,"allow":bool}` | The person's answer to the open question. Refused when no such question is open |
| `{"action":"hold"}` / `{"action":"release"}` | The app is asking the person something. While any hold is open, no session's input is sent and observing is allowed. An input call made meanwhile waits up to two minutes for the last hold to go, then returns `input_dispatched:false`; after two minutes it is refused (`waiting_for_person`). A hold belongs to the session that sent it and is dropped when that session is revoked |

`status` also returns `paused` and `apps`. The model's own access facts carry
file names only (`allowed_apps`, `waiting_for_app`), never paths. The journal
records `answer_app` with the file name and the answer, `enable` with the
number of apps passed, and each `hold` and `release`. `hold`, `release` and
`answer_app` leave the lease as it was, so they do not drop a screenshot the
model has not been sent yet (`Tool::control_keeps_images`).

A call that waits for the person ends at once when the lease ends (stop key,
`disable`, deadline, lock) or the turn is cancelled. The lease's time keeps
running while it waits. The engine ends other native tool calls after 75
seconds; a tool states a longer limit with `Tool::call_time_limit`, at most one
hour, and `computer.use` does so to cover this wait.

While the agent is at work the tool draws a mark on the primary display for the
person: a thin frame and a small pill of text at the top centre, blue while it
may click and type, amber while it is paused for the person (a hold or an open
program question, which the pill names), grey for view-only access. It fades in
and out. At work means a `computer.use` call is running or one
ended less than 45 seconds ago in a turn that has not finished. A lease that is
given and not in use shows no mark, so an app still has to say that access is
on. An open program question shows the amber mark until it is answered. Windows leaves the mark out of every capture
(`WDA_EXCLUDEFROMCAPTURE`), so the model does not see it; where Windows refuses
that setting the mark is not shown. Clicks pass through it and it never takes
the keyboard. An app does not have to do anything for it.

A turn-scoped lease is kept past a completed turn while a program question is
open. The engine does not pause input for its own approval requests: an app
that shows them must send `hold` and `release` around each one.

## Observe → act → verify

```json
{"action":"observe"}
{"action":"click","observation_id":"obs_...","x":120,"y":150}
{"action":"observe"}
{"action":"type","observation_id":"obs_...","text":"Hello"}
{"action":"observe"}
{"action":"keypress","observation_id":"obs_...","keys":["CTRL","A"]}
{"action":"observe"}
{"action":"scroll","observation_id":"obs_...","direction":"down","amount":2}
```

Each approved call provides a cancellable three-second countdown. After approving
in the host app, switch back to the intended app. Observation uses a primary-screen GDI
snapshot, JPEG-encoded with a maximum dimension of 1280 pixels. Coordinates refer
to that returned image, not physical display pixels. A screenshot includes all
visible windows on that display; this version does not crop to a selected app.

Inputs require a latest, unconsumed observation no older than 30 seconds and the
same foreground window/display geometry. Clicks must hit that foreground window;
scrolling requires the pointer over it. No automatic focus stealing. A changed
screen within the same window is still possible—these guards reduce stale-input
risk, not eliminate it. Held modifier keys/mouse buttons block injection. Typing
is bounded to 256 UTF-16 units, with no control characters. Key combinations are
allowlisted; no Win shortcuts, drags, arbitrary scripts or held-key API.

An input receipt confirms Windows accepted input events, **not** that the app
completed the intended action. Partial input errors are uncertain effects and
must not be retried automatically. Observe to verify. Windows UIPI prevents input
into higher-integrity applications; never elevate to work around a failure.
Secure desktops, protected content and noninteractive/headless Windows services
are unsupported. Images may omit protected content. Accessibility trees and
multi-monitor/window selection are follow-up work.

## Image transport and retention

Native tools may return `ToolOutput.images` alongside JSON `data`. This slice
accepts exactly one bounded JPEG/PNG (at most 768,000 base64 bytes). The harness
keeps only the latest native image per session, at most four image-bearing
sessions. The image owner can revoke forwarding with `images_allowed`; it is
checked before **each provider attempt**, including retries.

The journal, replay, UI snapshots and compaction see only image metadata. At
request time, the current image is substituted into the function output as
`input_text` + `input_image` blocks, and each provider API converts that to its
own form. Old/missing/restarted images become explicit
unavailable-image notices. Images are no longer eligible after five minutes;
cache cleanup occurs on access, app disable, cancel or terminal cleanup. Memory
is not securely zeroized and OS paging/crash dumps are outside this retention
claim. No screenshot file or image bytes are deliberately persisted by the harness.
Model-generated descriptions and typed text **are** normal durable conversation
data. Provider-side retention is separate; requests use the existing `store:false`.

The same ephemeral image path carries one image from an application callback
tool (see [tools](../../docs/harness/guides/tools.md)). User image attachments
are a separate, durable feature. This implementation does not add generic MCP
image conversion, video analysis or a durable artifact download API. Do not send image data through `ToolOutput::json`, progress messages
or logs; those are durable paths. Native partner code shares process trust.

Sources: [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling),
[Windows SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput).
