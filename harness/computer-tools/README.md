# openworker-computer-tools

The `computer.use` tool for OpenWorker engines that run on the user's own machine.
It observes the primary display and sends one bounded input action at a time.
Windows only in this version; on other platforms it reports `unsupported_platform`.

Registering the tool grants nothing. An action runs only when the agent's tool
list names `computer.use`, the application has granted a time-limited lease
through `tool/control` after the user agreed, and the call passed approval.

See [the integration notes](../partner/COMPUTER-USE.md).

## Helper program

`openworker-computer-helper` is the same tool as a small program, for an app whose
engine runs on a server. The tool has to run on the machine whose screen is used,
so the app starts the helper on the user's machine and passes requests to it.
The helper holds the screen access and every guard. The server never grants
access and never touches the screen.

The helper reads one JSON object per line on standard input and answers with one
per line on standard output. It prints nothing else. When its input ends, it
stops: it does not outlive the app that started it.

| Request | Fields | Answer |
|---|---|---|
| `hello` | | `protocol`, the `tool` descriptor, `platform` (`"windows"` or `null`) |
| `control` | `session`, `request` | `response` (the same as `tool/control` in a local engine), `record` (what was granted, safe to keep for audit) and `keeps_images` (false: the engine must drop the screenshot it holds) |
| `call` | `session`, `turn`, `call`, `arguments` | `output`, and `images` beside it; `progress` lines while it runs |
| `cancel` | `target` (the `id` of a call) | `{}` |
| `turn_finished` | `session`, `completed` | `{}` |
| `revoke` | `session` | `{}` |
| `state` | `session` | `status` for the model, `images_allowed`, `consent_covers_calls`, and `ended`: each ending since the last `state`, once |

Every request carries an `id`, and the answer repeats it:

```
{"id":"1","method":"control","session":"s1","request":{"action":"enable","share_with_model":true,"allow_input":false}}
{"id":"1","result":{"record":{"action":"enable","input":false,"duration_seconds":300,"scope":"turn","enabled":true},"response":{"enabled":true,"control":false,"consent":"turn","remaining_seconds":299,"scope":"primary_display","stop_shortcut":"Ctrl+Alt+Escape"}}}
{"id":"2","method":"call","session":"s1","turn":"t1","call":"c1","arguments":{"action":"observe"}}
{"id":"2","progress":{"message":"Switch to the target app. Computer action in 3 seconds.","data":{"countdown_seconds":3}}}
{"id":"2","result":{"output":{...},"images":[{"mime_type":"image/jpeg","base64":"..."}]}}
{"id":"3","error":{"code":"computer_access_disabled","message":"..."}}
```

Rules for the app:

- Send `control` only after the person agreed, on their own machine. A `call` is
  what the model asked for and can never grant access.
- Send `turn_finished` when a turn ends and `revoke` when a turn is cancelled or
  the conversation closes.
- Keep `images` out of anything you store. `output` and `record` hold no pixels.

`openworker-computer-helper --version` prints the version and the protocol number.
