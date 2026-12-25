# Let an agent see and use the screen

With computer use, an agent takes a screenshot of the primary display and, if
you allow it, clicks and types in the window that is in front. Use it for
desktop programs that have no API and no command line.

It is off by default. Nothing happens until all three of these are true:

1. The agent definition lists the `computer.use` tool.
2. Your application grants access for one session, after a person agreed.
3. The grant is still valid: not expired, not stopped, not used up.

The model cannot grant, extend or restore access. Only your application can.

## Requirements

| Requirement | Detail |
|---|---|
| Where the engine runs | On the same machine as the screen, started by your application (the default for the TypeScript SDK, and `managed` in Rust). A remote service does not see a user's screen |
| Operating system | Windows. On other systems the engine reports that the platform is not supported |
| Model | One that accepts images. The screenshot is sent to the model provider you configured |

Check before you show the feature in your interface:

```typescript
const capability = harness.capabilities.computer_use; // { tool: 'computer.use', platform: 'windows' | null }
const usable = typeof capability?.platform === 'string';
```

## Grant, read and end access

### TypeScript

```typescript
const agent = harness.createAgent({
  name: 'desk',
  instructions: 'Use the screen only for the task the user gave.',
  tools: ['computer.use'],
});
const session = await agent.newSession();

// After the person agreed. `input: false` lets the model look only.
await session.computerUse.enable({ input: false, minutes: 5 });

const status = await session.computerUse.status();
// { enabled: true, input: false, secondsLeft: 297 }
// { enabled: false, input: false, offReason: 'task_finished' }

await session.computerUse.disable();
```

### Rust

```rust
use openworker_sdk::agents::*;
use std::time::Duration;

let screen = session.computer_use();
screen.enable(ComputerAccess::view()).await?;                      // look only, 5 minutes
screen.enable(ComputerAccess::control().duration(Duration::from_secs(600))).await?;
let status = screen.status().await?;                              // enabled, input, seconds_left, off_reason
screen.disable().await?;
```

`enable` takes a duration from one minute to one day, as a whole number of
seconds. Without one, access lasts five minutes. Calling `enable` again on the
same session replaces the grant, for example to add or remove input.

## Ask the person first

Your application decides when to call `enable`, so the question to the person
is yours to ask. Say these things in it:

- Screenshots of the whole primary display go to the model provider.
- Whether the agent may only look, or may also click and type.
- How long access lasts, and that Ctrl+Alt+Escape stops it at once.

Ask separately for looking and for input. Do not call `enable` from a tool, a
hook or anything the model can trigger.

## When access ends

| Event | `offReason` |
|---|---|
| Your application called `disable`, cancelled the turn or closed the session | `stopped` |
| The time ran out | `expired` |
| A turn that used the screen finished | `task_finished` |
| A turn failed | `task_failed` |
| The person pressed Ctrl+Alt+Escape | `emergency_stop` |
| The engine stopped or restarted | `not_enabled` |

A turn that only answers in text does not use up the grant. A turn that took a
screenshot or sent input does: grant access again for the next task.

One session holds the screen at a time. A second session gets a `busy` error
until the first one ends its access.

## What the model does

The model works in a loop: take a screenshot, do one action, take a screenshot
again to see the result.

- Each click, text entry, scroll or key press needs the newest screenshot, taken
  less than 30 seconds earlier.
- Input goes only to the window that was in front when the screenshot was taken.
  If another window comes to the front, the action is refused.
- Before each action there is a three-second countdown.
- Text entry is limited to 256 characters of plain text, and key presses to
  navigation keys and a few editing shortcuts.

## Errors

Both SDKs report these as their own error type (`ComputerUseError`):

| Reason | Meaning | What to do |
|---|---|---|
| `not_available` | This engine does not hold the tool. Nothing was sent | Hide the feature |
| `unsupported_platform` | The engine cannot act on this operating system. Nothing was sent | Hide the feature |
| `busy` | Another session holds the screen | End access there, then try again |
| `tool_not_listed` | The session's agent does not list `computer.use` | Add the tool to the agent definition |

## Privacy and safety

- A screenshot shows everything on the primary display, including other
  programs, notifications and anything private that is open. Tell the person to
  close what they do not want shared.
- Screenshots are kept in memory only. They are not written to the session
  journal, traces or recordings. Only the newest one is sent to the model, and
  none is sent after access ends.
- Text on the screen can contain instructions written by someone else, for
  example on a web page. Treat what the model does after reading the screen as
  untrusted. Keep approvals on for agents that have input access, and do not give
  such an agent tools that can do damage without a person's approval.
- The tool refuses to act while a modifier key or a mouse button is held, so it
  does not interfere with a person who is typing.
- Input is sent as the user who runs the engine. Windows does not let it reach
  programs running as administrator. Do not run the engine as administrator to
  work around this.
- Sent input cannot be undone. Ending access stops further actions only.

## Limits

- Primary display only.
- No drag, right-click, double-click or key combinations outside the listed ones.
- No video and no reading of text straight from programs: the model sees pixels.
- Lock screens and protected content cannot be captured.
